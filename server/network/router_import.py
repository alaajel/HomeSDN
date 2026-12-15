# SPDX-License-Identifier: AGPL-3.0-only

"""Network import from the router: reads an OpenWrt router's settings (read
only: uci show network / firewall / dhcp over SSH) and works out the VLANs,
firewall zones and forwardings of the network from them, for network.json.

    found = parse(read(ssh))                   # what the router has
    suggested, changes = merge(network, found) # network.json with it put in

What it takes from the router:
  - a VLAN for every interface the router has an address on (proto static),
    on a VLAN it can tell: a device "<something>.<id>" (br-lan.10, eth0.10,
    lan1.20; on a swconfig switch the switch_vlan's vid), an 802.1q device's
    vid, or a bridge without VLANs (the plain LAN: VLAN 1). Its name is the
    interface's (lan, guest, iot), its network the router's prefix there and
    its gateway the router's address; whether the router serves DHCP there
    is shown. Interfaces the router gets its address on (wan: dhcp, pppoe, ...)
    and loopback aren't VLANs of the network;
  - the firewall zones (their input / output / forward) and which VLAN is in
    which, and the forwardings between them (network.json keeps them as the
    router's: the APs bridge, they don't route).

merge() puts that onto a network.json: a VLAN the router has gets its name,
network, gateway and zone from it (its APs' settings stay: mode, tagging,
their addresses); a new one is added for the APs to only bridge, tagged.
VLANs the router doesn't have, and zones it doesn't have, are kept. The
forwardings become the router's. Nothing is changed on the router.
"""
import copy
import ipaddress
import re
import shlex

from problem import Problem, coded

READ_SCRIPT = ("command -v uci >/dev/null || { echo '@@NOUCI'; exit 0; }; "
               "echo '@@NETWORK'; uci show network 2>/dev/null; "
               "echo '@@FIREWALL'; uci show firewall 2>/dev/null; "
               "echo '@@DHCP'; uci show dhcp 2>/dev/null")
POLICIES = ("ACCEPT", "REJECT", "DROP")
ZONE_NAME = re.compile(r"[A-Za-z][A-Za-z0-9_]{0,10}")
ADDRESS_RE = re.compile(r"[A-Za-z0-9.:-]{1,253}")
USER_RE = re.compile(r"[a-z_][a-z0-9_-]{0,31}")
SHOW_LINE = re.compile(r"^(\w+)\.([^.=]+)(?:\.([^=]+))?=(.*)$")


# ---------- reading ----------

def connect(address, port=22, username="root", password=None, timeout=8):
    """An SSH connection to the router: the server's own key (and this PC's
    keys when settings ssh.use_system_keys), or the password if given (used
    for this connection only, never stored). Its host key is checked like an
    AP's (data/ssh/known_hosts: recorded the first time). Raises Problem."""
    import paramiko
    import known_hosts
    import ssh_identity

    address, username = str(address or "").strip(), str(username or "root").strip()
    if not ADDRESS_RE.fullmatch(address):
        raise Problem("router_address_invalid", f"{address!r} is not an address or a host name", address=address)
    if not USER_RE.fullmatch(username):
        raise Problem("router_user_invalid", f"{username!r} is not a user name", user=username)
    try:
        port = int(port or 22)
    except (TypeError, ValueError):
        port = 0
    if not 1 <= port <= 65535:
        raise Problem("router_port_invalid", "the SSH port must be a number from 1 to 65535")
    client = paramiko.SSHClient()
    known_hosts.add_known(client)
    client.set_missing_host_key_policy(known_hosts.TrustOnFirstUse())
    system = ssh_identity.use_system_keys()
    try:
        client.connect(address, port=port, username=username, password=password or None,
                       pkey=ssh_identity.private_key(), timeout=timeout, banner_timeout=timeout,
                       auth_timeout=timeout, allow_agent=system, look_for_keys=system)
    except paramiko.BadHostKeyException:
        client.close()
        raise Problem("router_host_key_changed", f"the SSH host key of {address} changed: if the router was reset, "
                      f"forget the old key (python3 server/network/known_hosts.py forget {address}); otherwise "
                      "something may be pretending to be it", address=address) from None
    except paramiko.AuthenticationException:
        client.close()
        raise Problem("router_login_refused", f"{address} refused the login as {username}: give its password, or put "
                      "the server's SSH key on it (Settings > Server)", address=address, user=username) from None
    except Exception as e:                      # not answering, no route, ...
        client.close()
        raise Problem("router_unreachable", f"can't reach {address} over SSH: {e or type(e).__name__}",
                      address=address, detail=str(e) or type(e).__name__) from None
    return client


def read(ssh):
    """{"network", "firewall", "dhcp"}: uci show of each (read only)."""
    from uci_util import run
    out = run(ssh, READ_SCRIPT, timeout=30)
    if "@@NOUCI" in out:
        raise Problem("router_not_openwrt", "the router has no uci: it isn't OpenWrt (only an OpenWrt router can be read)")
    parts, key = {"network": [], "firewall": [], "dhcp": []}, None
    for line in out.splitlines():
        if line.startswith("@@"):
            key = line[2:].strip().lower()
        elif key in parts:
            parts[key].append(line)
    return {k: "\n".join(v) for k, v in parts.items()}


def parse_show(text):
    """uci show output -> {section: {"_type": type, option: value or [values]}}
    (lists and quoted values as uci writes them)."""
    out = {}
    for line in (text or "").splitlines():
        m = SHOW_LINE.match(line.strip())
        if not m:
            continue
        _, section, option, raw = m.groups()
        try:
            words = shlex.split(raw)
        except ValueError:
            words = [raw.strip("'")]
        if option is None:
            out.setdefault(section, {})["_type"] = words[0] if words else ""
        else:
            out.setdefault(section, {})[option] = words if len(words) > 1 else (words[0] if words else "")
    return out


def _list(value):
    if value is None or value == "":
        return []
    return value if isinstance(value, list) else [value]


# ---------- working out the network ----------

def _vlan_of(device, network):
    """The VLAN id an interface's device is on, or None when it can't be told."""
    sections = list(network.values())
    devices = {s.get("name"): s for s in sections if s.get("_type") == "device" and s.get("name")}
    d = devices.get(device)
    if d and d.get("type") == "8021q" and str(d.get("vid", "")).isdigit():
        return int(d["vid"])
    m = re.fullmatch(r"(.+)\.(\d{1,4})", device or "")
    if m:
        n = int(m.group(2))
        # swconfig: eth0.<n> is the switch_vlan "vlan" n, which may tag with another vid
        sw = next((s for s in sections if s.get("_type") == "switch_vlan" and str(s.get("vlan")) == str(n)), None)
        if sw and str(sw.get("vid", "")).isdigit():
            return int(sw["vid"])
        return n
    # a bridge without VLANs (no bridge-vlan on it): the plain LAN, VLAN 1
    if d and d.get("type") == "bridge":
        if not any(s.get("_type") == "bridge-vlan" and s.get("device") == device for s in sections):
            return 1
    return None


def _prefix(ipaddr, netmask):
    """(network "192.168.1.0/24", the router's address) from uci's ipaddr
    (an address, or address/len; maybe a list: the first) and netmask."""
    for a in _list(ipaddr):
        try:
            iface = ipaddress.IPv4Interface(a if "/" in a else f"{a}/{netmask or '255.255.255.0'}")
        except ValueError:
            continue
        return str(iface.network), str(iface.ip)
    return None, None


def parse(config):
    """What the router has, from read()'s output: {"vlans": {id: {"name",
    "network", "gateway", "dhcp", "zone"}}, "zones": {name: {input, output,
    forward}}, "forwardings": [{"src", "dest"}], "skipped": [{"text", "code",
    "params"}]}."""
    network = parse_show(config.get("network"))
    firewall = parse_show(config.get("firewall"))
    dhcp = parse_show(config.get("dhcp"))
    skipped = []

    def skip(text, code, **params):
        skipped.append({"text": text, **coded(code, **params)})

    # firewall zones, and which zone each interface is in
    zones, zone_of = {}, {}
    for s in firewall.values():
        if s.get("_type") != "zone":
            continue
        name = str(s.get("name") or "")
        if not ZONE_NAME.fullmatch(name):
            skip(f"firewall zone {name!r}: not a name HomeSDN can use (a letter, then letters, digits or _, up to 11)",
                 "import_zone_name", zone=name)
            continue
        zones[name] = {p: (str(s.get(p) or "REJECT").upper() if str(s.get(p) or "").upper() in POLICIES else "REJECT")
                       for p in ("input", "output", "forward")}
        for iface in _list(s.get("network")):
            zone_of.setdefault(iface, name)
    forwardings, seen = [], set()
    for s in firewall.values():
        if s.get("_type") != "forwarding" or str(s.get("enabled", "1")) == "0":
            continue
        src, dest = str(s.get("src") or ""), str(s.get("dest") or "")
        if src in zones and dest in zones and src != dest and (src, dest) not in seen:
            seen.add((src, dest))
            forwardings.append({"src": src, "dest": dest})

    # the DHCP server: on which interfaces
    serves = {str(s.get("interface")) for s in dhcp.values()
              if s.get("_type") == "dhcp" and s.get("interface") and str(s.get("ignore", "0")) != "1"
              and str(s.get("dhcpv4", "server")) != "disabled"}

    vlans = {}
    for name, s in network.items():
        if s.get("_type") != "interface" or name == "loopback":
            continue
        proto = str(s.get("proto") or "")
        if proto != "static":
            if proto not in ("", "none"):
                skip(f"{name}: the router gets its address there ({proto}): not a network of yours",
                     "import_iface_client", iface=name, proto=proto)
            continue
        device = str(s.get("device") or s.get("ifname") or "")
        device = device.split()[0] if device else ""
        vid = _vlan_of(device, network)
        if vid is None or not 1 <= vid <= 4094:
            skip(f"{name}: can't tell its VLAN (device {device or 'none'})", "import_iface_no_vlan",
                 iface=name, device=device or "none")
            continue
        net, gateway = _prefix(s.get("ipaddr"), s.get("netmask"))
        if not net:
            skip(f"{name}: no IPv4 address", "import_iface_no_address", iface=name)
            continue
        if str(vid) in vlans:
            skip(f"{name}: VLAN {vid} is {vlans[str(vid)]['name']} already", "import_iface_same_vlan",
                 iface=name, vlan=vid, other=vlans[str(vid)]["name"])
            continue
        vlans[str(vid)] = {"name": name, "network": net, "gateway": gateway, "dhcp": name in serves,
                           "zone": zone_of.get(name, "")}
    return {"vlans": dict(sorted(vlans.items(), key=lambda x: int(x[0]))), "zones": zones,
            "forwardings": forwardings, "skipped": skipped}


# ---------- putting it into network.json ----------

def merge(network, found):
    """(network.json with what the router has put in, [changes]): each
    change {"part": "vlan" / "zone" / "forwardings", "key", "kind": "added" /
    "changed", "fields": {field: [old, new]}}."""
    out = copy.deepcopy(network)
    vlans = out.setdefault("vlans", {})
    zones = out.setdefault("firewall-zones", {})
    changes = []

    for name, policies in found["zones"].items():
        old = zones.get(name)
        if old != policies:
            changes.append({"part": "zone", "key": name, "kind": "changed" if old else "added",
                            "fields": {p: [(old or {}).get(p), v] for p, v in policies.items()
                                       if (old or {}).get(p) != v}})
            zones[name] = dict(policies)

    for vid, r in found["vlans"].items():
        v = vlans.get(vid)
        want = {"description": r["name"], "network": r["network"], "gateway": r["gateway"]}
        if r["zone"]:
            want["firewall"] = r["zone"]            # (none named on the router: the VLAN keeps its zone)
        if v is None:
            vlans[vid] = {**want, "firewall": r["zone"], "proto": "none", "lan-untagged": False, "wan-is-tagged": True}
            changes.append({"part": "vlan", "key": vid, "kind": "added", "fields": {k: [None, x] for k, x in want.items()}})
            continue
        fields = {k: [v.get(k), x] for k, x in want.items() if v.get(k) != x}
        if fields:
            v.update(want)
            changes.append({"part": "vlan", "key": vid, "kind": "changed", "fields": fields})

    forwardings = [f for f in found["forwardings"] if f["src"] in zones and f["dest"] in zones]
    if forwardings != (network.get("firewall-forwardings") or []):
        changes.append({"part": "forwardings", "key": "", "kind": "changed",
                        "fields": {"firewall-forwardings": [network.get("firewall-forwardings") or [], forwardings]}})
        out["firewall-forwardings"] = forwardings
    return out, changes
