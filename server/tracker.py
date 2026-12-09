# SPDX-License-Identifier: AGPL-3.0-only

"""Client move tracker: records when wifi clients move between APs (or bands)
and whether usteer asked them to, stored on disk so the history survives the
browser and server restarts.

Each AP's hostapd log is followed live over SSH (`logread -f`); when the
connection (re)starts, the log already on the AP is read too, so nothing is
missed while the server was down (as long as the AP kept it). Duplicates are
dropped by the database.

What the hostapd log says:
    AP-STA-CONNECTED <mac> auth_alg=ft      joined with 802.11r fast transition
    AP-STA-CONNECTED <mac> auth_alg=open    full (re)association
    AP-STA-DISCONNECTED <mac>
    BSS-TM-RESP <mac> status_code=0 target_bssid=..   answer to a BSS
        transition request; on these APs only usteer sends those requests
"""
import calendar
import json
import re
import socket
import sqlite3
import threading
import time

import paths
from data_format import HISTORY
from runner import load_network
from status import offline_reason
from ssh_manager import SSHSessionManager
from uci_util import run

DB_PATH = paths.DATA_DIR / "history.db"
KEEP_DAYS = 90
ROAM_GAP = 10          # s: disconnect -> connect elsewhere within this is a move
USTEER_WINDOW = 15     # s: a usteer request this long before a move caused it

LINE = re.compile(r"^(\w{3} \w{3}\s+\d+ \d\d:\d\d:\d\d \d{4}) \S+ hostapd: (\S+): "
                  r"(AP-STA-CONNECTED|AP-STA-DISCONNECTED|BSS-TM-RESP) ([0-9a-f:]{17})(.*)$")
KV = re.compile(r"(\w+)=(\S+)")

IFACES_SCRIPT = r"""
for o in $(ubus list 'hostapd.*' 2>/dev/null); do
    i=${o#hostapd.}
    echo "$i $(cat /sys/class/net/$i/address 2>/dev/null) $(ubus call $o get_status 2>/dev/null | jsonfilter -e @.freq)"
done
"""

STATUS_TEXT = {"0": "accepted", "1": "rejected", "6": "rejected (no better AP)",
               "7": "rejected (no candidate)"}
# the same as codes, for the page ("result_code"; another status: "rejected_other")
STATUS_CODE = {"0": "accepted", "1": "rejected", "6": "rejected_no_better_ap", "7": "rejected_no_candidate"}


def band_of(freq):
    try:
        freq = int(freq)
    except (TypeError, ValueError):
        return "?"
    return "2.4 GHz" if freq < 2500 else "5 GHz" if freq < 5925 else "6 GHz"


def utc_offset(text):
    """`date +%z` output ("+0400") -> seconds, or None."""
    m = re.fullmatch(r"([+-])(\d\d)(\d\d)", text.strip())
    if not m:
        return None
    s = int(m.group(2)) * 3600 + int(m.group(3)) * 60
    return -s if m.group(1) == "-" else s


def parse_line(line, offset=None):
    """hostapd log line -> (ts, iface, event, mac, info) or None.
    The log has the AP's local time: offset is the AP's UTC offset in seconds
    (None: assume the server's time zone)."""
    m = LINE.match(line.strip())
    if not m:
        return None
    stamp, iface, event, mac, rest = m.groups()
    try:
        t = time.strptime(" ".join(stamp.split()), "%a %b %d %H:%M:%S %Y")
        ts = calendar.timegm(t) - offset if offset is not None else time.mktime(t)
    except (ValueError, OverflowError):
        return None
    return ts, iface, event, mac.lower(), dict(KV.findall(rest))


class History:
    """The SQLite store."""

    def __init__(self, path=DB_PATH):
        path.parent.mkdir(parents=True, exist_ok=True)
        self.db = sqlite3.connect(str(path), check_same_thread=False)
        self.lock = threading.Lock()
        HISTORY.check_open(self.db, path)      # a new database gets the version, an old one must have it
        self.db.commit()
        with self.lock, self.db:
            self.db.executescript("""
                CREATE TABLE IF NOT EXISTS events (
                    id INTEGER PRIMARY KEY, ts REAL, host TEXT, iface TEXT,
                    event TEXT, mac TEXT, info TEXT, line TEXT,
                    UNIQUE (host, ts, line));
                CREATE INDEX IF NOT EXISTS events_ts ON events (ts);
                CREATE TABLE IF NOT EXISTS ifaces (
                    host TEXT, iface TEXT, bssid TEXT, band TEXT,
                    PRIMARY KEY (host, iface));
            """)

    def add_lines(self, host, lines, offset=None):
        rows = []
        for line in lines:
            p = parse_line(line, offset)
            if p:
                ts, iface, event, mac, info = p
                rows.append((ts, host, iface, event, mac, json.dumps(info), line.strip()))
        if rows:
            with self.lock, self.db:
                self.db.executemany("INSERT OR IGNORE INTO events (ts, host, iface, event, mac, info, line) "
                                    "VALUES (?, ?, ?, ?, ?, ?, ?)", rows)
        return len(rows)

    def set_ifaces(self, host, ifaces):
        with self.lock, self.db:
            self.db.executemany("INSERT OR REPLACE INTO ifaces VALUES (?, ?, ?, ?)",
                                [(host, i, b, band) for i, b, band in ifaces])

    def cleanup(self):
        with self.lock, self.db:
            self.db.execute("DELETE FROM events WHERE ts < ?", (time.time() - KEEP_DAYS * 86400,))

    def events(self, since):
        with self.lock:
            return self.db.execute("SELECT ts, host, iface, event, mac, info FROM events "
                                   "WHERE ts >= ? ORDER BY ts, id", (since,)).fetchall()

    def ifaces(self):
        with self.lock:
            rows = self.db.execute("SELECT host, iface, bssid, band FROM ifaces").fetchall()
        return {(h, i): {"bssid": b, "band": band} for h, i, b, band in rows}


def compute_moves(events, ifaces, since):
    """Turn raw events into moves and usteer requests (newest first)."""
    by_bssid = {v["bssid"]: k for k, v in ifaces.items() if v.get("bssid")}
    cur = {}       # mac -> {"loc", "ts", "up", "down_ts"}
    requests = {}  # mac -> list of usteer requests not used yet
    out = []

    def place(host, iface):
        return {"host": host, "iface": iface, "band": ifaces.get((host, iface), {}).get("band", "?")}

    for ts, host, iface, event, mac, info in events:
        info = json.loads(info or "{}")
        loc = (host, iface)
        if event == "BSS-TM-RESP":
            status = info.get("status_code", "?")
            req = {"ts": ts, "host": host, "iface": iface, "status": status,
                   "target": by_bssid.get(info.get("target_bssid")), "used": False}
            requests.setdefault(mac, []).append(req)
            if status != "0" and ts >= since:
                out.append({"ts": ts, "mac": mac, "type": "request", "from": place(host, iface),
                            "to": place(*req["target"]) if req["target"] else None,
                            "trigger": "usteer", "result": STATUS_TEXT.get(status, f"rejected ({status})"),
                            "result_code": STATUS_CODE.get(status, "rejected_other"), "result_params": {"status": status}})
                req["used"] = True
        elif event == "AP-STA-CONNECTED":
            prev = cur.get(mac)
            moved = (prev and prev["loc"] != loc
                     and (prev["up"] or ts - prev["down_ts"] <= ROAM_GAP))
            if moved and ts >= since:
                req = next((r for r in reversed(requests.get(mac, []))
                            if not r["used"] and r["status"] == "0" and r["host"] == prev["loc"][0]
                            and 0 <= ts - r["ts"] <= USTEER_WINDOW), None)
                if req:
                    req["used"] = True
                kind = ("ap" if prev["loc"][0] != host
                        else "band" if place(*prev["loc"])["band"] != place(host, iface)["band"] else "ssid")
                out.append({
                    "ts": ts, "mac": mac, "type": "move", "kind": kind,
                    "from": place(*prev["loc"]), "to": place(host, iface),
                    "trigger": "usteer" if req else "client",
                    "followed": (req["target"] == loc) if req and req["target"] else None,
                    "method": "ft" if info.get("auth_alg") == "ft" else "full",
                    "auth_alg": info.get("auth_alg", "?"),
                    "gap": 0 if prev["up"] else round(ts - prev["down_ts"]),
                })
            cur[mac] = {"loc": loc, "ts": ts, "up": True, "down_ts": None}
        elif event == "AP-STA-DISCONNECTED":
            prev = cur.get(mac)
            if prev and prev["loc"] == loc and prev["up"]:
                prev["up"], prev["down_ts"] = False, ts

    # accepted usteer requests the client didn't act on
    for mac, reqs in requests.items():
        for r in reqs:
            if not r["used"] and r["status"] == "0" and r["ts"] >= since \
                    and time.time() - r["ts"] > USTEER_WINDOW:
                out.append({"ts": r["ts"], "mac": mac, "type": "request", "from": place(r["host"], r["iface"]),
                            "to": place(*r["target"]) if r["target"] else None,
                            "trigger": "usteer", "result": "accepted but stayed",
                            "result_code": "accepted_stayed", "result_params": {}})
    for m in out:
        # stable id, so a page that updates bit by bit can tell what it has
        m["key"] = f"{m['type']}|{m['mac']}|{m['ts']:.0f}|{m['from']['host']}|{m['from']['iface']}"
    out.sort(key=lambda m: m["ts"], reverse=True)
    return out


class Tracker:
    """Follows the hostapd log of every AP in network.json."""

    RETRY = 15

    def __init__(self, history=None):
        self.history = history or History()
        self.manager = SSHSessionManager(timeout=5)
        self.state = {}   # host -> {"connected", "since", "error"}
        self._threads = {}

    def _follow(self, host):
        ssh = self.manager.get_session(host)
        ifaces = []
        for line in run(ssh, IFACES_SCRIPT).splitlines():
            parts = line.split()
            if len(parts) >= 2:
                ifaces.append((parts[0], parts[1].lower(), band_of(parts[2] if len(parts) > 2 else None)))
        self.history.set_ifaces(host, ifaces)
        offset = utc_offset(run(ssh, "date +%z", timeout=20))   # the AP's time zone
        # the log the AP already has, then follow new lines
        self.history.add_lines(host, run(ssh, "logread -e hostapd").splitlines(), offset)
        ch = ssh.get_transport().open_session()
        ch.settimeout(60)
        ch.exec_command("logread -f -e hostapd")
        self.state[host] = {"connected": True, "since": time.time(), "error": None}
        buf = b""
        while True:
            try:
                data = ch.recv(65536)
            except socket.timeout:
                run(ssh, "true", timeout=20)  # quiet log: make sure the AP is still there
                continue
            if not data:
                raise ConnectionError("log stream closed")
            buf += data
            *lines, buf = buf.split(b"\n")
            self.history.add_lines(host, [l.decode(errors="replace") for l in lines], offset)

    def _loop(self, host):
        while host in self._wanted():
            try:
                self._follow(host)
            except Exception as e:
                self.manager.close_session(host)
                why, _, code = offline_reason(e)
                self.state[host] = {"connected": False, "since": time.time(), "error": str(e) or type(e).__name__,
                                    "error_code": code, "error_params": {"detail": why} if code == "offline_other" else {}}
            time.sleep(self.RETRY)
        self._threads.pop(host, None)

    def _wanted(self):
        try:
            return {d["host"] for d in load_network()["access-points"]}
        except Exception:
            return set(self._threads)

    def _supervise(self):
        last_cleanup = 0
        while True:
            for host in self._wanted():
                if host not in self._threads:
                    t = threading.Thread(target=self._loop, args=(host,), daemon=True)
                    self._threads[host] = t
                    t.start()
            if time.time() - last_cleanup > 86400:
                self.history.cleanup()
                last_cleanup = time.time()
            time.sleep(30)

    def start(self):
        threading.Thread(target=self._supervise, daemon=True).start()

    def moves(self, hours=24, mac=None, since=None):
        """Moves of the last `hours`, or (since=time) only the ones from then on."""
        since = since if since is not None else time.time() - hours * 3600
        # start an hour earlier so we know where clients were at `since`
        moves = compute_moves(self.history.events(since - 3600), self.history.ifaces(), since)
        if mac:
            # ignore separators: "a4c3", "a4:c3" and "A4-C3" all match
            q = re.sub(r"[^0-9a-f]", "", mac.lower())
            moves = [m for m in moves if q in m["mac"].replace(":", "")]
        return moves
