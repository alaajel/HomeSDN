# SPDX-License-Identifier: AGPL-3.0-only

"""Firewall: the APs' firewall zones (network.json "firewall-zones"), each
with the VLAN interfaces in it (a VLAN's "firewall"). A step of its own,
after vlans (the interfaces exist by then): a firewall change only reloads
the firewall, nothing else is touched. ("firewall-forwardings" isn't for the
APs: they bridge, they don't route.) The zones are checked with the VLANs
(vlans.validate_vlans).

    python3 firewall.py [device names...] [--skip-unreachable]
"""
import re

from uci_util import commit_if_changed, parse_uci_show, q, run_script, snapshot


def zone_section(zone):
    """The uci section the server keeps a zone in: firewall.zone_<name>."""
    return f"zone_{zone}"


def apply(device, ssh, network, info=None):
    """The AP's firewall zones become exactly network.json's "firewall-zones",
    each with the VLAN interfaces (vlan<id>) whose "firewall" names it.
    Other zones (OpenWrt's own lan / wan, removed ones) are deleted, with the
    forwardings, rules and redirects that use them. The firewall's defaults
    section is left alone. ("firewall-forwardings" isn't for the APs: they
    bridge, they don't route; it's copies of the router's, router_import.py.)"""
    name = device["name"]
    before = snapshot(ssh, "firewall")
    if not before.strip():
        print(f"[{name}]: no firewall config, skipping firewall zones")
        return
    zones = network.get("firewall-zones") or {}
    ours = {zone_section(z) for z in zones}
    gone = []
    for sec, o in parse_uci_show(before).items():
        kind = o.get("_type")
        if kind == "zone" and sec not in ours:
            print(f"[{name}]: firewall: removing zone {o.get('name', sec)} (not in network.json)")
            gone.append(sec)
        elif kind in ("forwarding", "rule", "redirect"):
            used = {o.get("src"), o.get("dest")} - {None, "", "*"}
            if used - set(zones):
                print(f"[{name}]: firewall: removing {kind} {o.get('name', sec)} (uses zone {', '.join(sorted(used - set(zones)))})")
                gone.append(sec)
    # unnamed sections (@rule[3]) from the last one down: deleting one renumbers the ones after it
    index = lambda sec: int(m.group(1)) if (m := re.fullmatch(r"@\w+\[(\d+)\]", sec)) else -1  # noqa: E731
    cmds = [f"uci -q delete firewall.{sec} || true" for sec in sorted(gone, key=index, reverse=True)]
    for zone, conf in zones.items():
        sec = zone_section(zone)
        cmds += [f"uci set firewall.{sec}=zone",
                 f"uci set firewall.{sec}.name={q(zone)}",
                 *(f"uci set firewall.{sec}.{p}={q(conf[p])}" for p in ("input", "output", "forward")),
                 f"uci -q delete firewall.{sec}.network || true"]
        cmds += [f"uci add_list firewall.{sec}.network={q(f'vlan{vid}')}"
                 for vid, v in network["vlans"].items() if str(v.get("firewall") or "") == zone]
    run_script(ssh, cmds)
    commit_if_changed(device, ssh, "firewall", before, "/etc/init.d/firewall reload")


if __name__ == "__main__":
    import sys
    from runner import run_steps
    sys.exit(run_steps([apply], description=__doc__))
