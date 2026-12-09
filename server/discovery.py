# SPDX-License-Identifier: AGPL-3.0-only

"""Finds HomeSDN APs on the network by multicast (mDNS), for adopting them,
and follows adopted ones whose control-plane address comes from DHCP.

Images built here announce the AP with OpenWrt's umdns
(server/config/uci-defaults/discovery.sh): a "_homesdn._tcp" service on the
control plane. This listens on the mDNS group (224.0.0.251:5353) for those
announcements and asks for them now and then (settings discovery.*). The
server and the APs must share the control-plane network (multicast doesn't
cross a router).

Only this server's APs: an image announces the id of the server that built it
(server_id.get(): a UUID in settings.json). APs announcing another
server's id (another HomeSDN on the same network) are ignored: never checked,
listed or adopted.

An announcement is never trusted by itself (anything on the network can send
one). Every AP heard is checked over SSH with this server's own key only (an
image built by another HomeSDN doesn't let it in); its SSH host key is noted
at the same time:
- an AP that isn't in network.json yet is listed (state(): "pending") until
  someone adopts it (adopt(): added to network.json, then set up by
  server/auto_setup.py like a flashed AP) or ignores it;
- an adopted AP heard at another address: when its host key is the one
  recorded for it (data/ssh/known_hosts), it is the same AP. If it gets its
  control-plane address by DHCP (Devices: its mode there), its address in
  network.json is updated by itself; a static one is only reported.
  Right after a flash (a new host key is expected) its MAC tells instead.
"""
import collections
import socket
import struct
import threading
import time

import paramiko

import changes
import known_hosts
import server_id
import settings
import ssh_identity
from network_config import read_config, write_config
from uci_util import run
from vlans import ap_mode, control_vlan
from problem import Busy, Problem, coded

MDNS_GROUP = "224.0.0.251"
MDNS_PORT = 5353
SERVICE = "_homesdn._tcp.local"
SEEN_FOR = 300            # s: an AP not heard for this long leaves the list (when searching fails)
ANSWER_WAIT = 5           # s: an AP answers a search within this, or it missed it
MISSED_MAX = 2            # searches in a row without an answer: the AP is gone (switched off, unplugged)
RECHECK = 120             # s: an AP heard again is checked over SSH again at most this often
CHECK_EVERY = 5           # s: how often what was heard is looked at

PROBE_SCRIPT = r"""
echo "@@HOSTNAME"; cat /proc/sys/kernel/hostname
echo "@@MODEL"; cat /tmp/sysinfo/model 2>/dev/null
echo "@@BOARD"; cat /tmp/sysinfo/board_name 2>/dev/null
echo "@@RELEASE"; (. /etc/openwrt_release 2>/dev/null; echo "$DISTRIB_DESCRIPTION")
echo "@@UPTIME"; cut -d' ' -f1 /proc/uptime
echo "@@SETUP"; cat /etc/ap-setup 2>/dev/null
echo "@@MAC"
m=$(jsonfilter -i /etc/board.json -e '@.system.label_macaddr' 2>/dev/null)
[ -n "$m" ] || m=$(cat /sys/class/net/eth0/address 2>/dev/null)
echo "$m"
"""


# ---------- mDNS packets ----------

def _encode_name(name):
    return b"".join(bytes([len(p)]) + p.encode() for p in name.split(".")) + b"\0"


def query_packet():
    """An mDNS question: who has the PTR records of our service?"""
    return struct.pack("!6H", 0, 0, 1, 0, 0, 0) + _encode_name(SERVICE) + struct.pack("!HH", 12, 1)


def _read_name(data, off):
    """(name, offset after it) of a DNS name, compression followed."""
    labels, end = [], None
    for _ in range(128):                       # a loop of pointers can't hang us
        n = data[off]
        if n == 0:
            off += 1
            break
        if n & 0xC0 == 0xC0:
            if end is None:
                end = off + 2
            off = ((n & 0x3F) << 8) | data[off + 1]
            continue
        labels.append(data[off + 1:off + 1 + n].decode(errors="replace"))
        off += 1 + n
    return ".".join(labels).lower(), (end if end is not None else off)


def _txt(data, off, length):
    """A TXT record's strings as {key: value}."""
    out, end = {}, off + length
    while off < end:
        n = data[off]
        item = data[off + 1:off + 1 + n].decode(errors="replace")
        off += 1 + n
        key, _, value = item.partition("=")
        if key:
            out[key.lower()] = value
    return out


def announces(data):
    """None unless an mDNS answer packet has a live record of our service;
    else its TXT values ({"server": id, ...}; {} when the packet has none)."""
    try:
        _, flags, qd, an, ns, ar = struct.unpack("!6H", data[:12])
        if not flags & 0x8000:                 # a question, not an answer
            return None
        off = 12
        for _ in range(qd):
            off = _read_name(data, off)[1] + 4
        found, txt = False, {}
        ours = lambda n: n == SERVICE or n.endswith("." + SERVICE)   # noqa: E731
        for _ in range(an + ns + ar):
            name, off = _read_name(data, off)
            rtype, _, ttl, rdlen = struct.unpack("!HHIH", data[off:off + 10])
            names = [name] + ([_read_name(data, off + 10)[0]] if rtype == 12 else [])   # PTR: its target
            if ttl and any(ours(n) for n in names):
                found = True
                if rtype == 16:                                        # TXT of our service instance
                    txt.update(_txt(data, off + 10, rdlen))
            off += 10 + rdlen
        return txt if found else None
    except (IndexError, struct.error):
        return None


# ---------- checking an AP over SSH ----------

class _KeepKey(paramiko.MissingHostKeyPolicy):
    """Accept any host key and keep it (nothing is recorded: the caller decides)."""
    key = None

    def missing_host_key(self, client, hostname, key):
        self.key = key


def _sections(text):
    out, cur = {}, None
    for line in text.splitlines():
        if line.startswith("@@"):
            cur = line[2:].strip()
            out[cur] = []
        elif cur:
            out[cur].append(line.strip())
    return {k: "\n".join(v).strip() for k, v in out.items()}


def probe(host, timeout=5):
    """(host key, info) of a HomeSDN AP at host: logs in with the server's own
    key only. Raises when it can't (not one of ours, or not reachable)."""
    key = ssh_identity.private_key()
    if key is None:
        raise Problem("server_key_missing", "the server has no SSH key")
    client = paramiko.SSHClient()
    policy = _KeepKey()
    client.set_missing_host_key_policy(policy)
    try:
        client.connect(host, 22, "root", pkey=key, timeout=timeout, banner_timeout=timeout,
                       auth_timeout=timeout, allow_agent=False, look_for_keys=False)
        s = _sections(run(client, PROBE_SCRIPT, timeout=15))
    finally:
        client.close()
    setup = dict(line.split("=", 1) for line in s.get("SETUP", "").splitlines() if "=" in line)
    try:
        uptime = float(s.get("UPTIME") or 0)
    except ValueError:
        uptime = 0
    board = s.get("BOARD", "")
    return policy.key, {
        "hostname": s.get("HOSTNAME", ""), "model": s.get("MODEL") or board, "board": board,
        "type": board.replace(",", "_"),           # its OpenWrt profile id (as firmware detect)
        "release": s.get("RELEASE", ""), "uptime": uptime, "mac": s.get("MAC", "").lower(),
        "build_id": setup.get("build", ""), "setup_id": setup.get("setup", ""),
    }


def _same_key(a, b):
    return a is not None and b is not None and a.get_name() == b.get_name() and a.asbytes() == b.asbytes()


# ---------- the service ----------

class Discovery(threading.Thread):
    def __init__(self, monitor):
        super().__init__(daemon=True)
        self.monitor = monitor
        self._lock = threading.Lock()
        self._wake = threading.Event()
        self.heard = {}        # address -> last time an announcement came from it
        self.servers = {}      # address -> the server id it announced (its image's HomeSDN; "" none)
        self.foreign = {}      # address -> last time an AP of another HomeSDN was heard there
        self.checked = {}      # address -> last time it was checked over SSH
        self.pending = {}      # address -> found AP (not in network.json): info + "key"
        self.ignored = set()   # host key fingerprints hidden from the list (until a restart)
        self.moved = {}        # AP name -> {"to": address, "from": {old addresses}}: see keep_moves()
        self.events = collections.deque(maxlen=30)
        self.listening = None  # None: not started; "" fine; else why not (fully)
        self.sock = None
        self._last_query = 0
        self._queries = collections.deque(maxlen=MISSED_MAX)   # times of the last searches

    @staticmethod
    def enabled():
        return settings.get("discovery", "enabled")

    def _event(self, text, code=None, **params):
        """Something discovery did, for the page: its text, and a code and
        values to say it in the user's language."""
        self.events.appendleft({"time": time.time(), "text": text, **coded(code, **params)})
        print(f"discovery: {text}", flush=True)

    # ----- the socket -----

    def _open(self):
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDP)
        s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        if hasattr(socket, "SO_REUSEPORT"):
            try:
                s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEPORT, 1)   # e.g. next to avahi
            except OSError:
                pass
        try:
            s.bind(("", MDNS_PORT))
            self.listening = ""
        except OSError as e:
            # only the answers sent straight back to a question (not every responder does)
            s.bind(("", 0))
            self.listening = f"port {MDNS_PORT} is in use ({e.strerror}): only APs answering a search directly are found"
            print(f"discovery: {self.listening}", flush=True)
        s.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_TTL, 255)
        s.settimeout(1.0)
        self.sock = s

    @staticmethod
    def _ifaces():
        try:
            return [i for i, name in socket.if_nameindex() if name != "lo"]
        except OSError:
            return []

    def _join(self):
        """Join the mDNS group on every interface (new ones too: called before each search)."""
        group, anyaddr = socket.inet_aton(MDNS_GROUP), socket.inet_aton("0.0.0.0")
        for idx in self._ifaces():
            try:
                self.sock.setsockopt(socket.IPPROTO_IP, socket.IP_ADD_MEMBERSHIP,
                                     struct.pack("=4s4si", group, anyaddr, idx))   # struct ip_mreqn (Linux)
            except OSError:
                pass                                                                # joined already, no IPv4 ...
        try:
            self.sock.setsockopt(socket.IPPROTO_IP, socket.IP_ADD_MEMBERSHIP, group + anyaddr)
        except OSError:
            pass

    def _query(self):
        """Ask on every interface: the APs answer (umdns), we hear them in _listen."""
        packet, anyaddr = query_packet(), socket.inet_aton("0.0.0.0")
        for idx in self._ifaces():
            try:
                self.sock.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_IF, struct.pack("=4s4si", anyaddr, anyaddr, idx))
                self.sock.sendto(packet, (MDNS_GROUP, MDNS_PORT))
            except OSError:
                pass
        self._last_query = time.time()
        with self._lock:
            self._queries.append(self._last_query)

    def _listen(self):
        while True:
            try:
                data, (addr, _) = self.sock.recvfrom(9000)
            except socket.timeout:
                continue
            except OSError:
                time.sleep(1)
                continue
            txt = announces(data)
            if txt is None:
                continue
            server = txt.get("server", "")
            with self._lock:
                if server and not server_id.is_this_server(server):
                    # built by another HomeSDN: not ours to adopt or follow, never checked over SSH
                    new = addr not in self.foreign
                    self.foreign[addr] = time.time()
                    self.heard.pop(addr, None)
                    self.pending.pop(addr, None)
                    if new:
                        print(f"discovery: {addr} is an AP of another HomeSDN (server {server}): ignored", flush=True)
                    continue
                self.foreign.pop(addr, None)
                new = addr not in self.heard
                self.heard[addr] = time.time()
                if server or addr not in self.servers:      # a packet without TXT keeps what was said before
                    self.servers[addr] = server
            if new:
                self._wake.set()

    # ----- the loop -----

    def run(self):
        self._open()
        threading.Thread(target=self._listen, daemon=True).start()
        while True:
            try:
                if self.enabled():
                    if time.time() - self._last_query >= settings.get("discovery", "query_interval_s"):
                        self._join()
                        self._query()
                    self._check_all()
            except Exception as e:      # never stop the thread
                print(f"discovery: {e}", flush=True)
            self._wake.wait(CHECK_EVERY)
            self._wake.clear()

    def scan(self):
        """Search now (the page's "Search" button)."""
        if self.sock is None:
            raise Busy("discovery_starting", "discovery hasn't started")
        self._join()
        self._query()
        with self._lock:
            self.checked.clear()          # check again what answers
        self._wake.set()

    def _check_all(self):
        network = read_config()
        hosts = {d["host"] for d in network["access-points"]}
        now = time.time()
        with self._lock:
            # searches whose answers are all in (each AP answers within ANSWER_WAIT)
            asked = [q for q in self._queries if now - q > ANSWER_WAIT]
            last = asked[-1] if asked else None
            # gone: not heard for long, or no answer to the last MISSED_MAX searches
            gone = [a for a, t in self.heard.items()
                    if now - t > SEEN_FOR or (len(asked) == MISSED_MAX and t < asked[0])]
            for addr in gone:
                del self.heard[addr]
                self.checked.pop(addr, None)
                self.servers.pop(addr, None)
                if self.pending.pop(addr, None):
                    self._event(f"{addr} doesn't answer any more (switched off or unplugged): off the list",
                                "found_gone", address=addr)
            for addr in [a for a, t in self.foreign.items()
                         if now - t > SEEN_FOR or (len(asked) == MISSED_MAX and t < asked[0])]:
                del self.foreign[addr]
            todo = []
            for addr, heard in self.heard.items():
                if addr in hosts:                       # managed, at that address
                    self.pending.pop(addr, None)
                    continue
                # a listed AP that missed the last search: check it now (off the list if it's down)
                missed = addr in self.pending and last is not None and heard < last and self.checked.get(addr, 0) < last
                if missed or now - self.checked.get(addr, 0) >= RECHECK:
                    self.checked[addr] = now
                    todo.append(addr)
        for addr in todo:
            self._check(addr, network)

    def _check(self, addr, network):
        try:
            key, info = probe(addr)
        except Exception as e:
            with self._lock:
                had = self.pending.pop(addr, None)
            if had is not None:
                self._event(f"{addr} can't be reached any more (switched off or unplugged): off the list",
                            "found_unreachable", address=addr)
            else:
                print(f"discovery: {addr} announces itself, but can't be checked ({e or type(e).__name__}): "
                      "not an AP built here, or not reachable", flush=True)
            return
        fp = known_hosts.fingerprint(key)
        aps = network["access-points"]
        # an adopted AP at another address: the host key recorded for it
        for ap in aps:
            if any(_same_key(k, key) for k in known_hosts.keys_of(ap["host"])):
                return self._moved(ap, addr, key, info, network, "same SSH host key")
        # flashed (its new key is expected) and back somewhere else: its MAC
        for ap in aps:
            if info["mac"] and ap.get("mac") == info["mac"] and known_hosts.expecting_new_key(ap["host"]):
                return self._moved(ap, addr, key, info, network, "same MAC, just flashed")
        entry = {**info, "address": addr, "key": fp, "_key": key, "known": None,
                 "name": self._suggest_name(info, addr, network)}
        with self._lock:
            if fp in self.ignored:
                self.pending.pop(addr, None)
                return
            new = addr not in self.pending
            entry["found"] = self.pending.get(addr, {}).get("found") or time.time()
            self.pending[addr] = entry
        if new:
            self._event(f"found {info['model'] or 'an AP'} at {addr} ({info['mac'] or 'no MAC'}): waiting to be adopted",
                        "found_new", model=info["model"] or "", address=addr, mac=info["mac"] or "")

    @staticmethod
    def _suggest_name(info, addr, network):
        taken = {d["name"] for d in network["access-points"]}
        mac = info["mac"].replace(":", "")
        base = f"ap-{mac[-6:]}" if len(mac) == 12 else f"ap-{addr.split('.')[-1]}"
        name, n = base, 2
        while name in taken:
            name, n = f"{base}-{n}", n + 1
        return name

    def _moved(self, ap, addr, key, info, network, how):
        control = control_vlan(network)
        name, old = ap["name"], ap["host"]
        if ap_mode(network, ap, control) != "dhcp":
            # a fixed address: the AP is set up wrong, or it is that one being reset; tell, change nothing
            with self._lock:
                new = self.pending.get(addr, {}).get("known") != name
                self.pending[addr] = {**info, "address": addr, "key": known_hosts.fingerprint(key), "_key": key,
                                      "known": name, "name": name,
                                      "found": self.pending.get(addr, {}).get("found") or time.time()}
            if new:
                self._event(f"{name} answers at {addr}, but its address is static ({old}): not changed",
                            "found_static", name=name, address=addr, old=old)
            return
        self._set_address(name, old, addr, key, how)

    def _set_address(self, name, old, addr, key, how):
        """An adopted AP (DHCP on the control plane) is now at addr: network.json follows it."""
        network = read_config()
        control = control_vlan(network)
        ap = next((d for d in network["access-points"] if d["name"] == name and d["host"] == old), None)
        if ap is None:
            return                                   # changed meanwhile: next time
        other = next((d["name"] for d in network["access-points"] if d["host"] == addr), None)
        if other:
            self._event(f"{name} answers at {addr}, which is {other}'s address: not changed",
                        "found_taken", name=name, address=addr, other=other)
            return
        applied = changes.load_applied().get(name, {})
        clean = "_flashed" not in applied and name not in changes.detect(network, ["vlans"])
        ap["addresses"] = {**ap["addresses"], control: addr}
        known_hosts.forget(addr)                       # (a key another device left there)
        known_hosts.remember(addr, 22, key)            # first: the status monitor connects there next
        write_config(network)
        known_hosts.forget(old)
        known_hosts.take_expected(old)
        if clean:
            # the address is from DHCP (nothing on the AP changes): what was applied still is
            changes.record(read_config(), [name], ["vlans"])
        with self._lock:
            m = self.moved.setdefault(name, {"to": addr, "from": set()})
            m["from"] |= {old}
            m["from"].discard(addr)
            m["to"] = addr
            self.pending.pop(addr, None)
        self.monitor.manager.close_session(old)
        self.monitor._failed.pop(old, None)
        self.monitor.poke()
        self._event(f"{name} moved from {old} to {addr} ({how}): its address is updated",
                    "found_moved_key" if how == "same SSH host key" else "found_moved_mac",
                    name=name, old=old, address=addr)

    # ----- for the server (service.py) -----

    def keep_moves(self, new, old):
        """A network.json being saved from a page loaded before an AP moved
        still has its old address: keep the new one (when the page didn't
        change that address on purpose)."""
        control = str(new.get("control-vlan", "1"))
        saved = {d.get("name"): d for d in old.get("access-points", [])}
        with self._lock:
            moved = {n: (m["to"], set(m["from"])) for n, m in self.moved.items()}
        for d in new.get("access-points") or []:
            if not isinstance(d, dict) or d.get("name") not in moved or not isinstance(d.get("addresses"), dict):
                continue
            to, before = moved[d["name"]]
            now = (saved.get(d["name"]) or {}).get("addresses", {}).get(control)
            if d["addresses"].get(control) in before and now == to:
                d["addresses"][control] = to

    def state(self):
        with self._lock:
            pending = sorted(({k: v for k, v in e.items() if k != "_key"} | {"seen": self.heard.get(a)}
                              for a, e in self.pending.items()), key=lambda e: e["found"])
            return {"enabled": self.enabled(), "listening": self.listening, "pending": pending,
                    "events": list(self.events), "ignored": len(self.ignored), "foreign": len(self.foreign),
                    "server_id": server_id.get()}

    def ignore(self, addr):
        with self._lock:
            e = self.pending.pop(addr, None)
            if e:
                self.ignored.add(e["key"])
        if not e:
            raise KeyError(addr)
        self._event(f"{addr} ignored (until the server restarts)", "found_ignored", address=addr)

    def unignore_all(self):
        with self._lock:
            self.ignored.clear()
            self.checked.clear()
        self._wake.set()

    def adopt(self, addr, name=None, who="local user"):
        """Add a found AP to network.json: on the control plane by DHCP at the
        address it has now (reserve it in the router), its type as detected;
        then it is set up like a flashed AP (auto_setup). Returns its entry."""
        with self._lock:
            e = self.pending.get(addr)
            foreign = addr in self.foreign
        if foreign:
            raise Problem("adopt_other_server", f"the AP at {addr} was built by another HomeSDN: only APs flashed with firmware built here can be adopted", address=addr)
        if not e or e.get("known"):
            raise KeyError(addr)
        # checked again now: the AP there must still be the one that was found
        key, info = probe(addr)
        if not _same_key(key, e["_key"]):
            with self._lock:
                self.pending.pop(addr, None)
                self.checked.pop(addr, None)
            raise Problem("adopt_other_key", f"the AP at {addr} isn't the one found there (another SSH host key): search again", address=addr)
        network = read_config()
        control = control_vlan(network)
        if any(d["host"] == addr for d in network["access-points"]):
            raise Problem("adopt_already_managed", f"an AP with the address {addr} is managed already", address=addr)
        name = (name or e["name"]).strip()
        ap = {"name": name, "addresses": {control: addr}, "type": info["type"]}
        if info["mac"]:
            ap["mac"] = info["mac"]
        if network["vlans"][control].get("proto") != "dhcp":
            ap["proto"] = {control: "dhcp"}            # its address from the router (the VLAN's default is static)
        network["access-points"].append(ap)
        known_hosts.forget(addr)
        known_hosts.remember(addr, 22, key)            # first: the status monitor connects there next
        write_config(network)                          # checks the name and address (ValueError)
        changes.mark_adopted(name)
        with self._lock:
            self.pending.pop(addr, None)
        self.monitor.poke()
        self._event(f"{name} ({info['model'] or addr}) adopted at {addr} by {who}: it is set up by itself "
                    f"when automatic setup is on; reserve {addr} for it in the router",
                    "found_adopted", name=name, model=info["model"] or addr, address=addr, who=who)
        return {k: v for k, v in ap.items()}
