# SPDX-License-Identifier: AGPL-3.0-only

"""Live AP status: reachability, model, uptime and wifi clients per radio.

Read-only. Uses hostapd's ubus objects (part of full wpad), one SSH command
per AP, all APs in parallel.
"""
import json
import re
import threading
import time
from concurrent.futures import ThreadPoolExecutor

import socket

import paramiko

import paths  # noqa: F401  (sets up imports from network/; must come first)
import known_hosts
import ssh_identity
from runner import load_network
from ssh_manager import SSHSessionManager
from uci_util import run
from vlans import ensure_discovery_tag

STATUS_SCRIPT = r"""
echo "@@MODEL"; cat /tmp/sysinfo/model 2>/dev/null
echo "@@UPTIME"; cut -d' ' -f1 /proc/uptime
echo "@@HOSTNAME"; cat /proc/sys/kernel/hostname
echo "@@RELEASE"; (. /etc/openwrt_release 2>/dev/null; echo "$DISTRIB_DESCRIPTION")
echo "@@SETUP"; cat /etc/ap-setup 2>/dev/null
echo "@@STORAGE"; t=$(awk '$2=="/overlay"{print $3}' /proc/mounts | tail -1); echo "${t:-ram}"
for obj in $(ubus list 'hostapd.*' 2>/dev/null); do
    echo "@@IFACE ${obj#hostapd.}"
    ubus call "$obj" get_status 2>/dev/null
    echo "@@RADIOINFO"
    iwinfo "${obj#hostapd.}" info 2>/dev/null
    # the AP's own clock (uptime) right when the byte counters are read: speeds are
    # worked out with it, not with the time the answer reached the server
    echo "@@CLIENTS $(cut -d' ' -f1 /proc/uptime)"
    ubus call "$obj" get_clients 2>/dev/null
    echo "@@STATIONS"
    iw dev "${obj#hostapd.}" station dump 2>/dev/null
done
echo "@@USTEERSTATE"
if [ -x /etc/init.d/usteer ]; then
    echo installed
    /etc/init.d/usteer enabled && echo enabled
    pidof usteerd >/dev/null && echo running
    echo "exit $(ubus call service list '{"name":"usteer"}' 2>/dev/null | jsonfilter -e '@.usteer.instances.*.exit_code' 2>/dev/null)"
fi
echo "@@USTEER"; ubus call usteer connected_clients 2>/dev/null
"""
MEASUREMENT_MAX_AGE = 120000   # ms: older client reports are not shown

STA_HEAD = re.compile(r"^Station ([0-9a-f:]{17})", re.M)
BITRATE = re.compile(r"([\d.]+) MBit/s(.*)")


def _bitrate(text):
    """'702.0 MBit/s VHT-MCS 8 80MHz VHT-NSS 2' -> details."""
    m = BITRATE.match(text.strip())
    if not m:
        return None
    rest = m.group(2)
    mcs = re.search(r"(?:EHT-|HE-|VHT-)?MCS (\d+)", rest)
    nss = re.search(r"(?:EHT-|HE-|VHT-)NSS (\d+)", rest)
    width = re.search(r"(\d+)MHz", rest)
    kind = re.search(r"\b(EHT|HE|VHT)-MCS", rest)
    return {
        "mbit": float(m.group(1)),
        "mcs": int(mcs.group(1)) if mcs else None,
        "nss": int(nss.group(1)) if nss else (1 if mcs else None),
        "width": int(width.group(1)) if width else 20 if mcs else None,
        "mode": kind.group(1) if kind else ("HT" if mcs else "legacy"),
        "short_gi": "short GI" in rest,
    }


def parse_stations(text):
    """`iw dev X station dump` -> {mac: {...}}."""
    out = {}
    parts = STA_HEAD.split(text)
    for mac, body in zip(parts[1::2], parts[2::2]):
        f = {}
        for line in body.splitlines():
            key, sep, value = line.strip().partition(":")
            if sep:
                f[key.strip()] = value.strip()
        num = lambda k: int(re.match(r"-?\d+", f[k]).group()) if k in f and re.match(r"-?\d+", f[k]) else None  # noqa: E731
        exp = re.match(r"([\d.]+)", f.get("expected throughput", ""))
        out[mac] = {
            "inactive_ms": num("inactive time"),
            "connected_s": num("connected time"),
            "rx_packets": num("rx packets"), "tx_packets": num("tx packets"),
            "tx_retries": num("tx retries"), "tx_failed": num("tx failed"),
            "signal_avg": num("signal avg"),
            "tx_bitrate": _bitrate(f.get("tx bitrate", "")),
            "rx_bitrate": _bitrate(f.get("rx bitrate", "")),
            "expected_mbit": float(exp.group(1)) if exp else None,
        }
    return out


def band_of(freq):
    if not freq:
        return "unknown"
    if freq < 2500:
        return "2.4 GHz"
    if freq < 5925:
        return "5 GHz"
    return "6 GHz"


def _json(text):
    try:
        return json.loads(text) if text.strip() else {}
    except ValueError:
        return {}


def _client(mac, c):
    nums = lambda d, k: (d or {}).get(k) if isinstance(d, dict) else None  # noqa: E731
    return {
        "mac": mac,
        "signal": c.get("signal"),
        "rx_bytes": nums(c.get("bytes"), "rx"),
        "tx_bytes": nums(c.get("bytes"), "tx"),
        # from the AP's view: tx = to the client (download), rx = upload.
        # hostapd reports rates in units of 10 bit/s
        "rx_rate": nums(c.get("rate"), "rx"),
        "tx_rate": nums(c.get("rate"), "tx"),
        "authorized": c.get("authorized"),
        # what the client supports
        "wifi": "7" if c.get("eht") else "6" if c.get("he") else "5" if c.get("vht")
                else "4" if c.get("ht") else "legacy",
        "k": any(c.get("rrm") or []),                       # 802.11k (radio measurements)
        "rrm0": (c.get("rrm") or [0])[0],                    # which 802.11k measurements it supports
        "v": _bit(c.get("extended_capabilities"), 19),       # 802.11v BSS transition
        "mfp": c.get("mfp"),
    }


def _bit(octets, n):
    """Bit n of a capability list of bytes (as hostapd gives them)."""
    try:
        return bool(octets[n // 8] & (1 << (n % 8)))
    except (TypeError, IndexError):
        return False


def parse_status(text):
    """Parse the output of STATUS_SCRIPT."""
    blocks = []
    for line in text.splitlines():
        if line.startswith("@@"):
            marker, _, arg = line[2:].partition(" ")
            blocks.append([marker, arg, []])
        elif blocks:
            blocks[-1][2].append(line)

    result = {"model": "", "uptime": None, "radios": [], "usteer": None}
    radio = None
    usteer = {}
    for marker, arg, lines in blocks:
        body = "\n".join(lines).strip()
        if marker == "MODEL":
            result["model"] = body
        elif marker == "UPTIME":
            try:
                result["uptime"] = float(body)
            except ValueError:
                pass
        elif marker == "IFACE":
            st = _json(body)
            radio = {
                "iface": arg,
                "ssid": st.get("ssid", ""),
                "freq": st.get("freq"),
                "channel": st.get("channel"),
                "state": st.get("status", ""),
                "clients": [],
            }
            result["radios"].append(radio)
        elif marker == "HOSTNAME":
            result["hostname"] = body.strip()
        elif marker == "RELEASE":
            result["release"] = body
        elif marker == "SETUP":
            # the first-boot marker: "build=<id>" and "setup=<id>" ("" = flashed some
            # other way)
            m = re.search(r"setup=([0-9a-f]{64})", body)
            result["setup_id"] = m.group(1) if m else ""
            m = re.search(r"build=([0-9a-f]{64})", body)
            result["build_id"] = m.group(1) if m else ""
        elif marker == "STORAGE":
            # where settings are saved: a flash filesystem, or "ram" (lost on reboot)
            result["storage"] = body.strip() or None
        elif marker == "USTEER":
            usteer = _json(body)
        elif marker == "USTEERSTATE":
            words = body.split()
            code = re.search(r"exit (\d+)", body)
            result["usteer"] = {"installed": "installed" in words, "enabled": "enabled" in words,
                                "running": "running" in words,
                                "exit_code": int(code.group(1)) if code else None}
        elif marker == "RADIOINFO" and radio is not None:
            # noise floor and channel width of the radio (for signal-to-noise)
            noise = re.search(r"Noise: (-?\d+) dBm", body)
            width = re.search(r"HT Mode: \D*(\d+)", body)
            radio["noise"] = int(noise.group(1)) if noise and int(noise.group(1)) < 0 else None
            radio["width"] = int(width.group(1)) if width else None
        elif marker == "CLIENTS" and radio is not None:
            try:
                radio["sampled"] = float(arg)
            except ValueError:
                radio["sampled"] = None
            cl = _json(body)
            radio["freq"] = radio["freq"] or cl.get("freq")
            radio["clients"] = [_client(mac, c) for mac, c in (cl.get("clients") or {}).items()]
        elif marker == "STATIONS" and radio is not None:
            sta = parse_stations(body)
            for c in radio["clients"]:
                c.update(sta.get(c["mac"], {}))
                c["noise"] = radio.get("noise")
                # the width this client really uses (it may be less than the radio's)
                link = c.get("tx_bitrate") or {}
                c["width"] = link.get("width") or radio.get("width")

    for r in result["radios"]:
        r["band"] = band_of(r["freq"])
        for c in r["clients"]:
            _client_report(c, f"hostapd.{r['iface']}", usteer)
    return result


def _client_report(c, node, usteer):
    """What the client itself reports hearing (802.11k link / beacon
    measurements, which usteer asks for): c["reported"] for this AP and
    c["hears"] for other APs. Not every client supports it."""
    info = (usteer.get(node) or {}).get(c["mac"]) or {}
    c["reported"] = None
    c["hears"] = []
    c["k_link"] = info.get("link-measurement")
    for m in info.get("measurements") or []:
        age = m.get("age")
        if age is None or age > MEASUREMENT_MAX_AGE:
            continue
        rssi = m.get("rssi")
        rcpi = m.get("rcpi")
        if rssi is None and isinstance(rcpi, int) and rcpi <= 220:
            rssi = rcpi / 2 - 110            # RCPI = (dBm + 110) x 2
        if rssi is None or not -110 <= rssi < 0:
            continue
        rsni = m.get("rsni")
        # RSNI = (SNR + 10) x 2; 0 and 255 mean "not measured"
        snr = rsni / 2 - 10 if isinstance(rsni, int) and 0 < rsni < 255 else None
        entry = {"node": m.get("node", ""), "signal": round(rssi), "snr": snr, "age_ms": age}
        if entry["node"] == node:
            c["reported"] = entry
        else:
            c["hears"].append(entry)
    c["hears"].sort(key=lambda e: -e["signal"])


def offline_reason(e):
    """(short reason in plain words, full error, code) for an AP that can't be
    reached; the code lets the page say the reason in the user's language
    (an unknown one: "offline_other", with the error as its "detail")."""
    full = str(e) or type(e).__name__
    text = full.lower()
    if isinstance(e, known_hosts.HostKeyChanged):
        return "SSH host key changed", full, "offline_host_key"
    if isinstance(e, paramiko.AuthenticationException):
        return "login refused: the server's SSH key isn't on this AP", full, "offline_login_refused"
    if isinstance(e, paramiko.ssh_exception.NoValidConnectionsError) or "connection refused" in text:
        return "SSH not answering (booting?)", full, "offline_ssh_refused"
    if isinstance(e, (socket.timeout, TimeoutError)) or "timed out" in text:
        return "no answer (timed out)", full, "offline_timeout"
    if "no route to host" in text or "network is unreachable" in text:
        return "unreachable (no route)", full, "offline_no_route"
    return full[:80], full, "offline_other"


class StatusMonitor:
    """Polls every AP in network.json in the background and caches the result."""

    def __init__(self, interval=1):
        self.interval = interval
        self.manager = SSHSessionManager(timeout=4, handshake_timeout=8)
        self._lock = threading.Lock()
        self._refresh_lock = threading.Lock()
        self._data = {"devices": [], "updated": None}
        # each AP is read on its own: a slow one (busy restarting its wifi during
        # an apply) keeps its last reading and doesn't hold up the others
        self._entries = {}   # host -> the last reading
        self._busy = {}      # host -> when its reading started (one at a time per AP)
        self._devices = []   # network.json's APs, in order
        self._started = time.time()
        self._wake = threading.Event()
        self._failed = {}  # host -> (time, offline entry)
        self._bytes = {}   # (host, iface, mac) -> (AP time, tx bytes, rx bytes): for "speed now"
        self._key_checked = set()   # hosts whose server key was checked since the server started

    # an offline AP takes a few seconds to time out; retry it only this often
    # so it doesn't slow down the updates of the others
    OFFLINE_RETRY = 15

    def _one(self, device, force=False):
        host = device["host"]
        failed = self._failed.get(host)
        if failed and not force and time.time() - failed[0] < self.OFFLINE_RETRY:
            return {**failed[1], "name": device["name"], "reflashing": known_hosts.expecting_new_key(host)}

        entry = {"name": device["name"], "host": host, "online": False,
                 "error": None, "model": "", "uptime": None, "radios": []}
        try:
            ssh = self.manager.get_session(host)
            entry.update(parse_status(run(ssh, STATUS_SCRIPT, timeout=max(15, self.interval * 5))))
            entry["online"] = True
            self._speeds(host, entry)
            self._ensure_server_key(device, ssh)
            self._failed.pop(host, None)
        except Exception as e:  # unreachable, auth failure, ...
            self.manager.close_session(host)
            entry["error"], entry["error_detail"], entry["error_code"] = offline_reason(e)
            entry["error_params"] = {"detail": entry["error"]} if entry["error_code"] == "offline_other" else {}
            entry["host_key_changed"] = isinstance(e, known_hosts.HostKeyChanged)
            # flashed and not back yet: a new SSH key is expected (and will be accepted)
            entry["reflashing"] = known_hosts.expecting_new_key(host)
            self._failed[host] = (time.time(), entry)
        return entry

    def _ensure_server_key(self, device, ssh):
        """The server's own SSH key must be on every AP: add it when it's
        missing. Checked once per AP after the server starts (retried only
        until that check works)."""
        if device["host"] in self._key_checked:
            return
        try:
            if ssh_identity.install_on(ssh):
                print(f"[{device['name']}]: the server's SSH key was missing, added it", flush=True)
            # its discovery announcement names this server (after a new server key: the new id)
            if ensure_discovery_tag(ssh):
                print(f"[{device['name']}]: discovery now announces this server's id", flush=True)
            self._key_checked.add(device["host"])
        except Exception as e:
            print(f"[{device['name']}]: could not add the server's SSH key: {e}", flush=True)

    def _speeds(self, host, entry):
        """Actual traffic (bit/s) from the byte counters since the last reading.
        Timed with the AP's clock when the counters were read (the time an answer
        takes to arrive varies a lot, which made the speeds jump around)."""
        seen = set()
        for r in entry["radios"]:
            now = r.get("sampled") or time.time()
            for c in r["clients"]:
                key = (host, r["iface"], c["mac"])     # a device can be on two radios of one AP
                seen.add(key)
                prev = self._bytes.get(key)
                tx, rx = c.get("tx_bytes"), c.get("rx_bytes")
                c["tx_bps"] = c["rx_bps"] = None
                # (an AP that rebooted has a smaller uptime: no speed then)
                if prev and tx is not None and rx is not None and 0.2 < now - prev[0] < 600:
                    dt = now - prev[0]
                    # counters restart when the client reconnects: no speed then
                    if tx >= prev[1] and rx >= prev[2]:
                        c["tx_bps"] = (tx - prev[1]) * 8 / dt
                        c["rx_bps"] = (rx - prev[2]) * 8 / dt
                if tx is not None and rx is not None:
                    self._bytes[key] = (now, tx, rx)
        for key in [k for k in self._bytes if k[0] == host and k not in seen]:
            del self._bytes[key]

    # an AP read for longer than this is shown with its last reading, marked "slow"
    SLOW_AFTER = 3

    def refresh(self, force=False):
        """Read every AP now and wait for all of them (the page's Refresh);
        force=True also retries offline APs right away."""
        with self._refresh_lock:
            devices = load_network()["access-points"]
            with ThreadPoolExecutor(max_workers=max(1, min(16, len(devices)))) as pool:
                result = list(pool.map(lambda d: self._one(d, force), devices))
            with self._lock:
                self._devices = devices
                for e in result:
                    self._entries[e["host"]] = {**e, "read": time.time()}
            return self._publish()

    def poll(self):
        """Start reading each AP that isn't being read already, each in its
        own thread; every reading is shown as soon as it's there."""
        devices = load_network()["access-points"]
        with self._lock:
            self._devices = devices
            todo = [d for d in devices if d["host"] not in self._busy]
            for d in todo:
                self._busy[d["host"]] = time.time()
        for d in todo:
            threading.Thread(target=self._poll_one, args=(d,), daemon=True).start()
        self._publish()

    def _poll_one(self, device):
        try:
            entry = self._one(device)
        except Exception as e:                 # (_one catches what the AP does; this is a bug)
            entry = {"name": device["name"], "host": device["host"], "online": False, "radios": [],
                     "error": str(e), "error_code": "offline_other", "error_params": {"detail": str(e)}}
        with self._lock:
            self._entries[device["host"]] = {**entry, "read": time.time()}
            self._busy.pop(device["host"], None)
        self._publish()

    def _publish(self):
        """The readings in network.json's order. An AP being read for more than
        SLOW_AFTER s keeps its last reading with "slow": seconds since it began.
        Nothing new until every AP has a first reading (or 5 s went by: then an
        AP without one shows as not read yet)."""
        now = time.time()
        with self._lock:
            devices, entries, busy = list(self._devices), dict(self._entries), dict(self._busy)
            if any(d["host"] not in entries for d in devices) and now - self._started < 5:
                return self._data
            out = []
            for d in devices:
                e = entries.get(d["host"])
                if e is None:
                    e = {"name": d["name"], "host": d["host"], "online": False, "radios": [], "model": "",
                         "uptime": None, "error": "not read yet", "error_code": "status_not_read", "error_params": {}}
                e = {**e, "name": d["name"]}       # renamed meanwhile
                started = busy.get(d["host"])
                if started and now - started > self.SLOW_AFTER:
                    e["slow"] = int(now - started)
                out.append(e)
            self._data = {"devices": out, "updated": now}
            return self._data

    def get(self):
        with self._lock:
            return self._data

    def poke(self):
        self._wake.set()

    def loop(self):
        while True:
            try:
                self.poll()
            except Exception as e:
                print(f"status refresh failed: {e}")
            self._wake.wait(self.interval)
            self._wake.clear()

    def start(self):
        threading.Thread(target=self.loop, daemon=True).start()
