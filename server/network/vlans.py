# SPDX-License-Identifier: AGPL-3.0-only

"""VLANs from network.json, for swconfig switches, DSA switches and plain NICs.

    python3 vlans.py [device names...] [--skip-unreachable]
"""
from device_info import get_device_info
import ipaddress
import re

from uci_util import commit_if_changed, q, run, run_script, parse_uci_show, snapshot
from problem import Problem

VALID_PROTOS = {"static", "none", "dhcp"}

# DSA / NIC: all ports in one VLAN-aware bridge
BRIDGE_SECTION = "vlanbr"
BRIDGE_NAME = "br-lan"


def control_vlan(network):
    """The control-plane VLAN id ("control-vlan" in network.json, 1 when not
    set): the APs' own addresses are on it and the server manages them over it."""
    return str(network.get("control-vlan", "1"))


def ap_address(network, device, vlan_id):
    """The AP's address on a VLAN, from its "addresses" ({"1": "192.168.0.2",
    "3": "10.0.3.5"}); None when it has none there (the AP only bridges it)."""
    own = (device.get("addresses") or {}).get(str(vlan_id))
    return str(own) if own else None


AP_PROTOS = ("static", "dhcp")     # what an AP can pick for itself on a VLAN


def ap_mode(network, device, vlan_id):
    """The mode this AP picked on a VLAN ("static" / "dhcp"): its own
    ("proto": {"3": "dhcp"}), else the VLAN's. "none" on a none VLAN (every
    AP only bridges it)."""
    base = network["vlans"][str(vlan_id)].get("proto")
    if base not in AP_PROTOS:
        return "none"
    own = device.get("proto") if isinstance(device.get("proto"), dict) else {}
    return own.get(str(vlan_id)) if own.get(str(vlan_id)) in AP_PROTOS else base


def ap_proto(network, device, vlan_id):
    """How this AP sets the VLAN up: "static" (its own address), "dhcp"
    (from the router), or "none" (only bridged: a none VLAN, or static
    without an address)."""
    mode = ap_mode(network, device, vlan_id)
    if mode == "static" and not ap_address(network, device, vlan_id):
        return "none"
    return mode


def ap_vlan_config(network, device, vlan_id):
    """The VLAN as this AP sets it up, with the AP's own mode (ap_proto)."""
    v = network["vlans"][vlan_id]
    return {**v, "proto": ap_proto(network, device, vlan_id)}


def has_prefix(vlan_config):
    """The VLAN has a network and gateway: always on static, optional on dhcp
    (needed there only for APs that pick a static address)."""
    p = vlan_config.get("proto")
    return p == "static" or (p == "dhcp" and bool(vlan_config.get("network") or vlan_config.get("gateway")))


def fill_hosts(network):
    """Every AP's "host" (the address the server connects to) is its address
    on the control-plane VLAN. It isn't saved in network.json, only set here
    when it's read. Changes the config in place."""
    control = control_vlan(network)
    for d in network.get("access-points") or []:
        if isinstance(d, dict) and isinstance(d.get("addresses"), dict):
            d["host"] = str(d["addresses"].get(control) or "")
    return network


def prefix(vlan_config):
    """The VLAN's network as IPv4Network (None when it has none or it isn't one:
    only a static VLAN's network is checked)."""
    try:
        return ipaddress.IPv4Network(str(vlan_config["network"])) if vlan_config.get("network") else None
    except ValueError:
        return None


def netmask(vlan_config):
    """255.255.255.0 for "192.168.0.0/24" ("" when there's no network)."""
    net = prefix(vlan_config)
    return str(net.netmask) if net else ""


def validate_vlans(network):
    vlans = network.get("vlans", {})

    if not isinstance(vlans, dict):
        raise Problem("vlans_not_object", "Invalid config: 'vlans' must be a dictionary")

    errors = []
    # the control-plane VLAN is the APs' own network (their address, the server reaches them on it)
    control = control_vlan(network)
    zones = network.get("firewall-zones", {})
    if not isinstance(zones, dict):
        errors.append(Problem("zones_not_object", "firewall-zones must be an object (zone name -> policies)"))
        zones = {}
    for zone, conf in zones.items():
        if not ZONE_NAME.fullmatch(str(zone)):
            errors.append(Problem("zone_name_invalid", f"firewall zone {zone!r}: a letter, then letters, digits or _ (up to 11)", zone=zone))
        if not isinstance(conf, dict) or any(conf.get(p) not in POLICIES for p in ("input", "output", "forward")):
            errors.append(Problem("zone_policy_invalid", f"firewall zone {zone}: input, output and forward must each be {', '.join(POLICIES)}", zone=zone, policies=', '.join(POLICIES)))
    errors += forwarding_problems(network.get("firewall-forwardings"), zones)
    if not re.fullmatch(r"[0-9]{1,4}", control):
        errors.append(Problem("control_vlan_invalid", f"control-vlan {control!r} must be a VLAN id", vlan=control))
    elif control not in {str(v) for v in vlans}:
        errors.append(Problem("control_vlan_removed", f"VLAN {control} cannot be removed: it is the control plane (control-vlan)", vlan=control))
    lan_untagged_true_count = 0
    wan_is_tagged_false_count = 0

    for vlan_id, settings in vlans.items():
        if not re.fullmatch(r"[0-9]{1,4}", str(vlan_id)) or not 1 <= int(vlan_id) <= 4094:
            errors.append(Problem("vlan_id_invalid", f"VLAN {vlan_id}: the id must be a number from 1 to 4094", vlan=vlan_id))
            continue
        if not isinstance(settings, dict):
            errors.append(Problem("vlan_not_object", f"VLAN {vlan_id}: must be an object", vlan=vlan_id))
            continue
        if "subnet" in settings:
            errors.append(Problem("vlan_subnet_gone", f"VLAN {vlan_id}: \"subnet\" is gone: put the prefix length in \"network\" (192.168.0.0/24)", vlan=vlan_id))
        for flag in ("lan-untagged", "wan-is-tagged"):
            if not isinstance(settings.get(flag), bool):
                errors.append(Problem("vlan_flag_invalid", f"VLAN {vlan_id}: {flag} must be true or false", vlan=vlan_id, flag=flag))
        zone = str(settings.get("firewall") or "")
        zones = network.get("firewall-zones") or {}
        if zone and zone not in zones:
            errors.append(Problem("vlan_zone_unknown", f"VLAN {vlan_id}: firewall zone {zone!r} isn't in firewall-zones", vlan=vlan_id, zone=zone))
        if str(vlan_id) == control:
            if not zone:
                # (its policies are up to you: an apply that locks the server out is rolled back, rollback.py)
                errors.append(Problem("control_vlan_no_zone", f"VLAN {vlan_id} is the control plane: it needs a firewall zone", vlan=vlan_id))
        if "\n" in str(settings.get("description", "")):
            errors.append(Problem("vlan_description_lines", f"VLAN {vlan_id}: the description must be one line", vlan=vlan_id))
        if has_prefix(settings):
            try:
                ipaddress.IPv4Address(str(settings.get("gateway", "")))
            except ValueError:
                errors.append(Problem("vlan_gateway_invalid", f"VLAN {vlan_id}: proto {settings.get('proto')} with a network needs a valid gateway (IPv4), "
                              f"not {settings.get('gateway')!r}", vlan=vlan_id, proto=settings.get('proto'), gateway=settings.get('gateway')))
        if settings.get("lan-untagged") is True:
            lan_untagged_true_count += 1
        if settings.get("wan-is-tagged") is False:
            wan_is_tagged_false_count += 1
        proto = settings.get("proto")
        if proto not in VALID_PROTOS:
            errors.append(Problem("vlan_proto_invalid", f"VLAN {vlan_id}: proto '{proto}' is not one of {sorted(VALID_PROTOS)}", vlan=vlan_id, proto=proto, protos=sorted(VALID_PROTOS)))
        if str(vlan_id) == control and proto == "none":
            errors.append(Problem("control_vlan_none", f"VLAN {vlan_id} is the control plane: it needs an address (static or dhcp), not none", vlan=vlan_id))

    if lan_untagged_true_count > 1:
        errors.append(
            Problem("lan_untagged_many", f"'lan-untagged' is True in {lan_untagged_true_count} VLANs (max allowed is 1)", count=lan_untagged_true_count)
        )
    if wan_is_tagged_false_count > 1:
        errors.append(
            Problem("wan_untagged_many", f"'wan-is-tagged' is False in {wan_is_tagged_false_count} VLANs (max allowed is 1)", count=wan_is_tagged_false_count)
        )

    if not errors:
        errors += prefix_problems(network)
        errors += port_problems(network)
    if errors:
        raise Problem.several(errors, "Invalid VLAN configuration:")


PORT_NAME = re.compile(r"[A-Za-z0-9._-]{1,15}")     # a switch port number, or a network device name
PORT_MODES = {"u": "untagged", "t": "tagged"}


def custom_ports(device):
    """The AP's custom port config ({port: {VLAN id: "u" or "t"}}), or None
    when it has none (its ports then follow the VLANs' rules: lan-untagged,
    wan-is-tagged). A VLAN missing from a port isn't on that port. The WAN
    port (the uplink) always follows the rules, every VLAN on it (see
    merged_ports): a custom config is for the LAN ports, so it can't cut the
    server off the AP through its uplink."""
    ports = device.get("ports")
    return ports if isinstance(ports, dict) else None


def own_vlans(device):
    """The VLANs only this AP has (its custom port config's "own-vlans": {id:
    {"description"}}): only bridged (no address on the AP, no firewall zone),
    tagged on the WAN port, their LAN ports as its custom config sets them."""
    own = device.get("own-vlans")
    return own if isinstance(own, dict) else {}


def ap_network(network, device):
    """The network as this AP gets it: the VLANs, and its own ones (as a VLAN
    the APs only bridge, tagged on the uplink)."""
    own = own_vlans(device)
    if not own:
        return network
    vlans = dict(network["vlans"])
    for vid, v in own.items():
        vlans[str(vid)] = {"description": str((v or {}).get("description") or ""), "proto": "none",
                           "lan-untagged": False, "wan-is-tagged": True, "firewall": ""}
    return {**network, "vlans": vlans}


def rule_mode(vlan_config, role):
    """How the VLANs' rules put a VLAN on a port of this role: "u" or "t"."""
    if role == "wan":
        return "t" if vlan_config.get("wan-is-tagged") else "u"
    return "u" if vlan_config.get("lan-untagged") else "t"


def port_problems(network):
    """An AP's custom port config: known VLANs, u or t, and at most one VLAN
    untagged on a port. (What needs the ports' roles, the control plane on
    the WAN port, is checked by Apply: merged_ports.)"""
    out = []
    shared = {str(v) for v in network.get("vlans", {})}
    for d in network.get("access-points", []):
        name = d.get("name")
        own = d.get("own-vlans")
        if own is not None:
            if not isinstance(own, dict):
                out.append(Problem("ap_own_vlans_not_object", f"AP {name}: own-vlans must be an object (VLAN id -> {{description}})", ap=name))
                own = {}
            elif custom_ports(d) is None and own:
                out.append(Problem("ap_own_vlans_no_config", f"AP {name}: its own VLANs need a custom port config", ap=name))
            for vid, v in own.items():
                if not re.fullmatch(r"[0-9]{1,4}", str(vid)) or not 1 <= int(vid) <= 4094:
                    out.append(Problem("ap_own_vlan_id_invalid", f"AP {name}: own VLAN {vid}: the id must be a number from 1 to 4094", ap=name, vlan=vid))
                elif str(vid) in shared:
                    out.append(Problem("ap_own_vlan_shared", f"AP {name}: VLAN {vid} is one of its own VLANs and a VLAN of every AP: "
                                       f"give one of them another id", ap=name, vlan=vid))
                if not isinstance(v, dict) or "\n" in str(v.get("description", "")):
                    out.append(Problem("ap_own_vlan_invalid", f"AP {name}: own VLAN {vid}: a description of one line", ap=name, vlan=vid))
        ports = custom_ports(d)
        if ports is None:
            continue
        vlans = shared | {str(v) for v in (own or {})}
        for port, modes in ports.items():
            if not PORT_NAME.fullmatch(str(port)):
                out.append(Problem("ap_port_name_invalid", f"AP {name}: {port!r} is not a port name", ap=name, port=port))
                continue
            if not isinstance(modes, dict):
                out.append(Problem("ap_port_not_object", f"AP {name}: port {port} must be an object (VLAN id -> u or t)", ap=name, port=port))
                continue
            for vid, mode in modes.items():
                if vid not in vlans:
                    out.append(Problem("ap_port_vlan_unknown", f"AP {name}: port {port} has VLAN {vid}, which doesn't exist", ap=name, port=port, vlan=vid))
                elif mode not in PORT_MODES:
                    out.append(Problem("ap_port_mode_invalid", f"AP {name}: port {port}, VLAN {vid}: {mode!r} must be u (untagged) or t (tagged)", ap=name, port=port, vlan=vid, mode=mode))
            untagged = sorted(v for v, m in modes.items() if m == "u")
            if len(untagged) > 1:
                out.append(Problem("ap_port_untagged_many", f"AP {name}: port {port} has {len(untagged)} untagged VLANs ({', '.join(untagged)}): at most one", ap=name, port=port, vlans=', '.join(untagged)))
    return out



def prefix_problems(network):
    """A static VLAN's network is its prefix (192.168.0.0/24): it must be the
    prefix's own address and the gateway inside it (a dhcp VLAN's too, when it
    has one). Every AP's address on a VLAN fits the mode it picked there:
    static inside the prefix, dhcp only on the control plane (the address
    reserved in the router, the server connects to it)."""
    out = []
    vlans = {str(k): v for k, v in network.get("vlans", {}).items()}
    nets = {}
    for vid, v in vlans.items():
        if not has_prefix(v):
            continue
        if not v.get("network") or "/" not in str(v["network"]):
            out.append(Problem("vlan_network_needed", f"VLAN {vid}: {v.get('proto')} needs its network with the prefix length, e.g. 192.168.0.0/24", vlan=vid, proto=v.get('proto')))
            continue
        try:
            net = ipaddress.IPv4Network(str(v["network"]))
        except ValueError as e:
            out.append(Problem("vlan_network_invalid", f"VLAN {vid}: {v['network']} is not a network ({e})", vlan=vid, network=v['network'], detail=e))
            continue
        nets[vid] = net
        gw = ipaddress.IPv4Address(v["gateway"])
        if gw not in net or gw in (net.network_address, net.broadcast_address):
            out.append(Problem("vlan_gateway_outside", f"VLAN {vid}: gateway {gw} is not a host address in {net}", vlan=vid, gateway=gw, network=net))
    control = control_vlan(network)
    for d in network.get("access-points", []):
        own = d.get("addresses")
        name = d.get("name")
        if "addresses" not in d and d.get("host"):
            out.append(Problem("ap_host_gone", f"AP {name}: \"host\" is gone: use \"addresses\": {{\"{control}\": \"{d['host']}\"}}", ap=name, vlan=control, host=d['host']))
            continue
        if not isinstance(own, dict):
            out.append(Problem("ap_addresses_not_object", f"AP {name}: addresses must be an object (VLAN id -> address)", ap=name))
            continue
        if not own.get(control):
            out.append(Problem("ap_control_address_missing", f"AP {name}: needs an address on VLAN {control} (the control plane: the server manages it there)", ap=name, vlan=control))
        modes = d.get("proto", {})
        if not isinstance(modes, dict):
            out.append(Problem("ap_proto_not_object", f"AP {name}: proto must be an object (VLAN id -> static or dhcp)", ap=name))
            continue
        for vid, mode in modes.items():
            if vid not in vlans:
                out.append(Problem("ap_mode_vlan_unknown", f"AP {name}: mode for VLAN {vid}, which doesn't exist", ap=name, vlan=vid))
            elif mode not in AP_PROTOS:
                out.append(Problem("ap_mode_invalid", f"AP {name}: VLAN {vid} mode {mode!r} must be one of {', '.join(AP_PROTOS)}", ap=name, vlan=vid, mode=mode, modes=', '.join(AP_PROTOS)))
            elif vlans[vid].get("proto") not in AP_PROTOS:
                out.append(Problem("ap_mode_vlan_bridged", f"AP {name}: VLAN {vid} is {vlans[vid].get('proto')} (only bridged): no {mode} on it", ap=name, vlan=vid, proto=vlans[vid].get('proto'), mode=mode))
        for vid, addr in own.items():
            if vid not in vlans:
                out.append(Problem("ap_address_vlan_unknown", f"AP {name}: address for VLAN {vid}, which doesn't exist", ap=name, vlan=vid))
                continue
            if vlans[vid].get("proto") not in AP_PROTOS:
                out.append(Problem("ap_address_vlan_bridged", f"AP {name}: VLAN {vid} is {vlans[vid].get('proto')}: the APs have no address on it "
                           f"(remove it or make the VLAN static or dhcp)", ap=name, vlan=vid, proto=vlans[vid].get('proto')))
                continue
            if ap_mode(network, d, vid) == "dhcp":
                if vid != control:
                    out.append(Problem("ap_address_dhcp", f"AP {name}: VLAN {vid} is dhcp on this AP: it gets its address from the router "
                               f"(remove the address or pick static)", ap=name, vlan=vid))
                    continue
                # the address the AP gets by DHCP (reserve it in the router): only its form is checked
                try:
                    ipaddress.IPv4Address(str(addr))
                except ValueError:
                    out.append(Problem("ap_address_invalid", f"AP {name}: {addr!r} is not an IPv4 address (VLAN {vid})", ap=name, address=addr, vlan=vid))
                continue
            net = nets.get(vid)
            if not net:
                if not has_prefix(vlans[vid]):
                    out.append(Problem("ap_static_needs_network", f"AP {name}: a static address on VLAN {vid} needs the VLAN's network and gateway "
                               f"(set them on the VLANs page)", ap=name, vlan=vid))
                continue                         # else: the VLAN's own problem is reported above
            try:
                ip = ipaddress.IPv4Address(str(addr))
            except ValueError:
                out.append(Problem("ap_address_invalid", f"AP {name}: {addr!r} is not an IPv4 address (VLAN {vid})", ap=name, address=addr, vlan=vid))
                continue
            if ip not in net or ip in (net.network_address, net.broadcast_address):
                out.append(Problem("ap_address_outside", f"AP {name}: {ip} is not a host address in VLAN {vid} ({net})", ap=name, address=ip, vlan=vid, network=net))
            elif ip == ipaddress.IPv4Address(vlans[vid]["gateway"]):
                out.append(Problem("ap_address_gateway", f"AP {name}: {ip} is VLAN {vid}'s gateway", ap=name, address=ip, vlan=vid))
    # two APs can't have the same address on a VLAN (static or reserved by DHCP)
    for vid in vlans:
        seen = {}
        for d in network.get("access-points", []):
            a = ap_address(network, d, vid) if isinstance(d.get("addresses"), dict) else None
            if a and a in seen:
                out.append(Problem("ap_address_twice", f"VLAN {vid}: {seen[a]} and {d.get('name')} both have {a}", vlan=vid, ap=seen[a], other=d.get('name'), address=a))
            seen[a] = d.get("name")
    return out


def merged_ports(network, info, custom):
    """The AP's ports as Apply sets them: its custom port config on the LAN
    ports, and the WAN port (the uplink) as the VLANs' rules put it, every
    VLAN, whatever the config says there (one untagged at most, the others
    tagged: a trunk). Raises Problem, before anything is changed, for a port
    the AP doesn't have, or the control plane on no port at all (a board
    without a WAN port)."""
    name = info.get("NAME", "")
    lan, wan = info.get("LAN_PORTS", "").split(), info.get("WAN_PORT", "").split()
    unknown = sorted(set(custom) - set(lan + wan))
    if unknown:
        raise Problem("ap_port_unknown", f"{name}: its custom port config has {', '.join(unknown)}, which it doesn't "
                      f"have (its ports: {' '.join(lan + wan) or 'none'}): read its ports again on the VLANs page",
                      ap=name, ports=', '.join(unknown), have=' '.join(lan + wan))
    control = control_vlan(network)
    out = {}
    for port in lan + wan:
        if port in wan:
            out[port] = {str(v): rule_mode(c, "wan") for v, c in network["vlans"].items()}
        else:
            out[port] = dict(custom.get(port) or {})
    if not any(control in m for m in out.values()):
        raise Problem("ap_port_control_missing", f"{name}: VLAN {control} (the control plane) is on none of its ports, "
                      f"so the server couldn't reach it", ap=name, vlan=control)
    return out


def restart_network(device, ssh):
    print(f"[{device['name']}]: Restarting network service...")
    run(ssh, "/etc/init.d/network reload")
    print(f"[{device['name']}]: Network service restarted")


def apply(device, ssh, network, info=None):
    """Make the AP's VLANs match network.json; restart network only on changes."""
    info = info or get_device_info(device, ssh)
    network = ap_network(network, device)      # with its own VLANs, if it has any
    vlans = network["vlans"]
    before = run(ssh, "uci show network")

    control = control_vlan(network)
    custom = custom_ports(device)
    if custom is not None:
        custom = merged_ports(network, {**info, "NAME": device["name"]}, custom)
        print(f"[{device['name']}]: custom port config on {', '.join(custom) or 'no ports'} "
              f"(the WAN port as the VLANs' rules set it)"
              + (f"; its own VLANs: {', '.join(sorted(own_vlans(device), key=int))}" if own_vlans(device) else ""))
    if info["SWITCH_TYPE"] == "SWCONFIG":
        for vlan_id, vlan_config in vlans.items():
            apply_swconfig_vlan(device, info, vlan_id, ap_vlan_config(network, device, vlan_id), ssh,
                                ap_address(network, device, vlan_id), custom)
        delete_removed_swconfig_vlans(device, vlans, ssh, control)
    else:
        apply_bridge_vlans(device, info, {v: ap_vlan_config(network, device, v) for v in vlans}, ssh, control,
                           {str(v): ap_address(network, device, v) for v in vlans}, custom)
    # (the firewall zones are a step of their own: firewall.py, after this one)

    # both paths commit their own changes, so compare the committed config
    if run(ssh, "uci show network") == before:
        print(f"[{device['name']}]: no network changes, not restarting network")
    else:
        restart_network(device, ssh)
    # after the network: the control plane's interface exists by then
    apply_discovery(device, ssh, network)


DISCOVERY_FILE = "/etc/umdns/homesdn.json"


def discovery_service(server_id):
    """The umdns service file (as firmware discovery.sh writes it): the AP and
    the server it belongs to."""
    return ('{ "homesdn": { "service": "_homesdn._tcp.local", "port": 22, '
            f'"txt": [ "v=1", "server={server_id}" ] }} }}')


def ensure_discovery_tag(ssh):
    """An AP with discovery (umdns) announces this server's id (server_id.py):
    one that announces another (e.g. built by a server whose backup this one
    was restored from) gets this one. Returns True when it was changed (umdns
    reloaded)."""
    import server_id
    sid = server_id.get()
    tag = 'server=' + sid + '"'                     # the whole value in the file (not a prefix of it)
    out = run(ssh, f"[ -f /etc/config/umdns ] && [ -d /etc/umdns ] || exit 0; "
                   f"grep -qF {q(tag)} {DISCOVERY_FILE} 2>/dev/null && exit 0; "
                   f"echo {q(discovery_service(sid))} > {DISCOVERY_FILE} && /etc/init.d/umdns reload && echo changed")
    return "changed" in out


def apply_discovery(device, ssh, network):
    """umdns announces the AP for the server's discovery (firmware:
    discovery.sh) on the control plane only: when the control-plane VLAN
    changes, it moves with it. APs without umdns (not flashed with an image
    built here) are left alone."""
    name = device["name"]
    if not run(ssh, "[ -f /etc/config/umdns ] && uci -q get umdns.@umdns[0] >/dev/null && echo yes").strip():
        return
    if ensure_discovery_tag(ssh):
        print(f"[{name}]: discovery now announces this server's id")
    before = snapshot(ssh, "umdns")
    run_script(ssh, ["uci -q delete umdns.@umdns[0].network",
                     f"uci add_list umdns.@umdns[0].network={q(f'vlan{control_vlan(network)}')}"])
    if commit_if_changed(device, ssh, "umdns", before, "/etc/init.d/umdns restart"):
        print(f"[{name}]: discovery (umdns) now announces on VLAN {control_vlan(network)}")


VLAN_IFACE = re.compile(r"vlan[0-9]+")
POLICIES = ("ACCEPT", "REJECT", "DROP")
ZONE_NAME = re.compile(r"[A-Za-z][A-Za-z0-9_]{0,10}")   # OpenWrt allows up to 11 characters


def forwarding_problems(forwardings, zones):
    """What's wrong with "firewall-forwardings" ([{"src", "dest"}]: traffic
    from zone src may go to zone dest). Copies of the router's
    (router_import.py): the APs don't route, Apply leaves it out."""
    if forwardings is None:
        return []
    if not isinstance(forwardings, list):
        return [Problem("forwardings_not_list", "firewall-forwardings must be a list of {src, dest}")]
    out, seen = [], set()
    for f in forwardings:
        if not isinstance(f, dict) or not isinstance(f.get("src"), str) or not isinstance(f.get("dest"), str):
            out.append(Problem("forwarding_invalid", "firewall-forwardings: each one is {\"src\": zone, \"dest\": zone}"))
            continue
        src, dest = f["src"], f["dest"]
        for z in (src, dest):
            if z not in zones:
                out.append(Problem("forwarding_zone_unknown", f"forwarding {src} -> {dest}: zone {z!r} isn't in firewall-zones",
                                   src=src, dest=dest, zone=z))
        if src == dest:
            out.append(Problem("forwarding_same_zone", f"forwarding {src} -> {dest}: a zone to itself is its forward policy",
                               src=src, dest=dest))
        elif (src, dest) in seen:
            out.append(Problem("forwarding_duplicate", f"forwarding {src} -> {dest} is there twice", src=src, dest=dest))
        seen.add((src, dest))
    return out


# ---------------------------------------------------------------------------
# swconfig
# ---------------------------------------------------------------------------

def find_switch_vlan(vlan_id, ssh):
    """uci location of the switch_vlan with this id, e.g. network.@switch_vlan[1]"""
    # the whole value: vlan='1' only (a loose match also found vlan='10'..'19', two sections at once)
    cmd = rf"uci show network | grep -E '^network\.@switch_vlan\[[0-9]+\]\.vlan=.?{int(vlan_id)}.?$' | grep -o 'network.@switch_vlan\[[0-9]*\]'"
    found = run(ssh, cmd).split()
    return found[0] if found else ""


def swconfig_ports(info, vlan_config, vlan_id=None, custom=None):
    """The switch_vlan's ports: the CPU port always tagged (the AP's own
    interfaces and wifi), the others by the VLAN's rules, or by the AP's
    custom port config (a port without this VLAN isn't in it)."""
    if custom is not None:
        mine = sorted(((p, m[str(vlan_id)]) for p, m in custom.items() if str(vlan_id) in m),
                      key=lambda x: (not x[0].isdigit(), int(x[0]) if x[0].isdigit() else 0, x[0]))
        return " ".join([f"{info['CPU_PORT']}t"] + [p if m == "u" else f"{p}t" for p, m in mine])
    wan_port = info["WAN_PORT"]
    lan_ports = info["LAN_PORTS"]
    wan_part = f"{wan_port}t" if vlan_config["wan-is-tagged"] else wan_port
    lan_part = lan_ports if vlan_config["lan-untagged"] else " ".join(f"{p}t" for p in lan_ports.split())
    return f"{info['CPU_PORT']}t {lan_part} {wan_part}"


def apply_swconfig_vlan(device, info, vlan_id, vlan_config, ssh, ipaddr=None, custom=None):
    device_name = device["name"]
    description = vlan_config.get("description", "")
    vlan_proto = vlan_config["proto"]
    static = vlan_proto == "static"
    # the address options only for a static interface (dhcp / none: removed)
    ipaddr = (ipaddr or device["host"]) if static else ""
    mask = netmask(vlan_config) if static else ""
    gateway = str(vlan_config.get("gateway", "")) if static else ""
    ports = swconfig_ports(info, vlan_config, vlan_id, custom)
    iface = f"vlan{vlan_id}"

    interface_cmds = [
        f"uci set network.{iface}='interface'",
        f"uci set network.{iface}.device={q(f'br-vlan{vlan_id}')}",
        f"uci set network.{iface}.proto={q(vlan_proto)}",
        f"uci -q delete network.{iface}.dns",
    ]
    if static:
        interface_cmds += [
            f"uci set network.{iface}.ipaddr={q(ipaddr)}",
            f"uci set network.{iface}.netmask={q(mask)}",
            f"uci set network.{iface}.gateway={q(gateway)}",
            f"uci add_list network.{iface}.dns={q(gateway)}",
        ]
    else:
        interface_cmds += [f"uci -q delete network.{iface}.{opt}" for opt in ("ipaddr", "netmask", "gateway")]

    location = find_switch_vlan(vlan_id, ssh)
    if location:
        current = {
            "vlan": run(ssh, f"uci -q get {location}.vlan").strip(),
            "description": run(ssh, f"uci -q get {location}.description").strip(),
            "ports": run(ssh, f"uci -q get {location}.ports").strip(),
            "proto": run(ssh, f"uci -q get network.{iface}.proto").strip(),
            "ipaddr": run(ssh, f"uci -q get network.{iface}.ipaddr").strip(),
            "netmask": run(ssh, f"uci -q get network.{iface}.netmask").strip(),
            "gateway": run(ssh, f"uci -q get network.{iface}.gateway").strip(),
        }
        # (a changed network or gateway used to be missed here)
        wanted = {"vlan": str(vlan_id), "description": description, "ports": ports,
                  "proto": vlan_proto, "ipaddr": ipaddr,
                  "netmask": mask, "gateway": gateway}
        if current == wanted:
            print(f"[{device_name}]: No changes found for VLAN {vlan_id}")
            return
        print(f"[{device_name}]: Updating existing VLAN {vlan_id} at {location}")
        cmds = [
            f"uci set {location}.vlan={q(vlan_id)}",
            f"uci set {location}.description={q(description)}",
            f"uci set {location}.ports={q(ports)}",
        ] + interface_cmds
    else:
        print(f"[{device_name}]: Creating new VLAN {vlan_id}")
        cmds = [
            "uci add network switch_vlan",
            f"uci set network.@switch_vlan[-1].device={q(info['SWITCH_DEV'])}",
            f"uci set network.@switch_vlan[-1].vlan={q(vlan_id)}",
            f"uci set network.@switch_vlan[-1].description={q(description)}",
            f"uci set network.@switch_vlan[-1].ports={q(ports)}",
            f"uci set network.{iface}dev='device'",
            f"uci set network.{iface}dev.type='bridge'",
            f"uci set network.{iface}dev.name={q(f'br-vlan{vlan_id}')}",
            f"uci add_list network.{iface}dev.ports={q(str(info['CPU_PORT_DEV']) + '.' + str(vlan_id))}",
        ] + interface_cmds

    run_script(ssh, cmds + ["uci commit network"])


def delete_removed_swconfig_vlans(device, vlans, ssh, control="1"):
    """Delete switch VLANs that are no longer in network.json (the control-plane VLAN is protected)."""
    device_name = device["name"]
    configured = set(str(v) for v in vlans)
    sections = run(ssh, r"uci show network | grep -o '@switch_vlan\[[0-9]*\]' | sort -u").split()

    # delete from the highest index down so the @switch_vlan[N] indexes stay valid
    for section in sorted(sections, key=lambda s: int(s.split("[")[1].rstrip("]")), reverse=True):
        ap_vlan_id = run(ssh, f"uci -q get network.{section}.vlan").strip()
        if ap_vlan_id in configured:
            continue
        if ap_vlan_id == control:
            print(f"[{device_name}]: Skipping VLAN {control} - the control plane, protected")
            continue
        print(f"[{device_name}]: Deleting VLAN {ap_vlan_id} ({section}) - not in config")
        run_script(ssh, [
            f"uci -q delete network.vlan{ap_vlan_id}dev",
            f"uci -q delete network.vlan{ap_vlan_id}",
            f"uci delete network.{section}",
            "uci commit network",
        ])


# ---------------------------------------------------------------------------
# DSA switches and plain NICs
#
# All ports go into one VLAN-aware bridge (br-lan). Every VLAN becomes a
# bridge-vlan section and an interface vlan<id> on br-lan.<id>, so wifi can
# keep using network='vlan<id>' like on swconfig.
# ---------------------------------------------------------------------------

def apply_bridge_vlans(device, info, vlans, ssh, control="1", addresses=None, custom=None):
    device_name = device["name"]
    lan_ports = info.get("LAN_PORTS", "").split()
    wan_ports = info.get("WAN_PORT", "").split()
    all_ports = lan_ports + wan_ports
    if not all_ports:
        print(f"[{device_name}]: no ports detected, skipping VLANs")
        return

    before = run(ssh, "uci show network")
    sections = parse_uci_show(before)

    # the flat bridge made by the first boot script is replaced by br-lan
    cmds = [f"uci -q delete network.{s}" for s, o in sections.items()
            if VLAN_IFACE.fullmatch(s[:-3] if s.endswith("dev") else "") and o.get("_type") == "device"]

    cmds += [
        f"uci set network.{BRIDGE_SECTION}='device'",
        f"uci set network.{BRIDGE_SECTION}.type='bridge'",
        f"uci set network.{BRIDGE_SECTION}.name={q(BRIDGE_NAME)}",
        f"uci -q delete network.{BRIDGE_SECTION}.ports",
    ]
    cmds += [f"uci add_list network.{BRIDGE_SECTION}.ports={q(p)}" for p in all_ports]

    for vlan_id, vlan_config in vlans.items():
        section = f"bv{vlan_id}"
        lan_flag = "u*" if vlan_config["lan-untagged"] else "t"
        wan_flag = "t" if vlan_config["wan-is-tagged"] else "u*"
        vlan_proto = vlan_config["proto"]
        iface = f"vlan{vlan_id}"

        cmds += [
            f"uci set network.{section}='bridge-vlan'",
            f"uci set network.{section}.device={q(BRIDGE_NAME)}",
            f"uci set network.{section}.vlan={q(vlan_id)}",
            f"uci set network.{section}.description={q(vlan_config.get('description', ''))}",
            f"uci -q delete network.{section}.ports",
        ]
        if custom is not None:
            # the AP's own: each port with this VLAN, untagged (and its PVID) or tagged
            for p in all_ports:
                mode = (custom.get(p) or {}).get(str(vlan_id))
                if mode:
                    cmds.append(f"uci add_list network.{section}.ports={q(f'{p}:' + ('u*' if mode == 'u' else 't'))}")
        else:
            cmds += [f"uci add_list network.{section}.ports={q(f'{p}:{lan_flag}')}" for p in lan_ports]
            cmds += [f"uci add_list network.{section}.ports={q(f'{p}:{wan_flag}')}" for p in wan_ports]

        cmds += [
            f"uci set network.{iface}='interface'",
            f"uci set network.{iface}.device={q(f'{BRIDGE_NAME}.{vlan_id}')}",
            f"uci set network.{iface}.proto={q(vlan_proto)}",
            f"uci -q delete network.{iface}.dns",
        ]
        if vlan_proto == "static":
            cmds += [
                f"uci set network.{iface}.ipaddr={q((addresses or {}).get(str(vlan_id)) or device['host'])}",
                f"uci set network.{iface}.netmask={q(netmask(vlan_config))}",
                f"uci set network.{iface}.gateway={q(vlan_config['gateway'])}",
                f"uci add_list network.{iface}.dns={q(vlan_config['gateway'])}",
            ]
        else:
            cmds += [f"uci -q delete network.{iface}.{opt}" for opt in ("ipaddr", "netmask", "gateway")]

    # VLANs on the AP that are no longer in network.json (the control plane is protected)
    configured = set(str(v) for v in vlans)
    for section, opts in sections.items():
        if opts.get("_type") != "bridge-vlan" or opts.get("device") != BRIDGE_NAME:
            continue
        ap_vlan_id = opts.get("vlan")
        if ap_vlan_id in configured:
            continue
        if ap_vlan_id == control:
            print(f"[{device_name}]: Skipping VLAN {control} - the control plane, protected")
            continue
        print(f"[{device_name}]: Deleting VLAN {ap_vlan_id} ({section}) - not in config")
        cmds += [f"uci -q delete network.{section}", f"uci -q delete network.vlan{ap_vlan_id}"]

    run_script(ssh, cmds)
    ports = " ".join(all_ports)
    if run(ssh, "uci show network") == before:
        run(ssh, "uci revert network")
        print(f"[{device_name}]: No VLAN changes ({info['SWITCH_TYPE']}, ports: {ports})")
    else:
        run(ssh, "uci commit network")
        print(f"[{device_name}]: VLANs updated on {BRIDGE_NAME} ({info['SWITCH_TYPE']}, ports: {ports})")


if __name__ == "__main__":
    import sys
    from runner import run_steps
    sys.exit(run_steps([apply], description=__doc__))
