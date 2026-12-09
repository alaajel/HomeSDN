# SPDX-License-Identifier: AGPL-3.0-only

"""usteer: band steering / roaming settings from network.json.

    python3 usteer.py [device names...] [--skip-unreachable]

The settings come from the "usteer" section (the same on every AP). The SSIDs
that are steered are the wifi networks with "usteer": true; networks without
it, or with false, are left alone. When no network has it, usteer is stopped,
because an empty ssid_list would make usteer steer every SSID.
"""
import re

from uci_util import q, run, run_script, snapshot, commit_if_changed
from problem import Problem

# usteer's starting values (a new network.json, and the Roaming page's
# "Default" column / "Reset to defaults"). "network" is the control-plane VLAN:
# defaults(network) fills it in.
DEFAULTS = {
    "network": "vlan1",
    "syslog": "1",
    "local_mode": "0",
    "ipv6": "0",
    "roam_scan_snr": "-65",
    "roam_trigger_snr": "-70",
    "roam_trigger_interval": "10000",
    "signal_diff_threshold": "8",
    "band_steering_interval": "15000",
    "band_steering_min_snr": "-60",
    "link_measurement_interval": "10000",
}


def defaults(network=None):
    """The default usteer settings, talking on this network's control-plane VLAN."""
    out = dict(DEFAULTS)
    if network:
        out["network"] = f"vlan{network.get('control-vlan', '1')}"
    return out


def usteer_ssids(network):
    """SSIDs of the wifi networks with "usteer": true, in order, no repeats."""
    ssids = []
    for w in network["wifi-networks"]:
        if w.get("usteer") is True and w["ssid"] not in ssids:
            ssids.append(w["ssid"])
    return ssids


def set_service(device, ssh, running):
    """Start + enable, or stop + disable, the usteer service (only if needed)."""
    is_running = run(ssh, "/etc/init.d/usteer running && echo yes").strip() == "yes"
    if running == is_running:
        return
    if running:
        run(ssh, "/etc/init.d/usteer enable; /etc/init.d/usteer start")
        print(f"[{device['name']}]: usteer started")
    else:
        run(ssh, "/etc/init.d/usteer stop; /etc/init.d/usteer disable")
        print(f"[{device['name']}]: no wifi network has usteer on, usteer stopped")


def update_usteer(device, usteer, ssh, ssids):
    print(f"[{device['name']}]: updating usteer.....")
    before = snapshot(ssh, "usteer")
    cmds = [
        "uci -q delete usteer.@usteer[0]",
        "uci add usteer usteer",
    ]

    settings = {k: v for k, v in usteer.items() if k != "ssid_list"}
    settings["ssid_list"] = ssids
    for k, v in settings.items():
        # the name goes into the command as it is (a hand-edited network.json isn't checked like a saved one)
        if not re.fullmatch(r"[a-z][a-z0-9_]{0,63}", str(k)):
            raise Problem("usteer_option_invalid", f"usteer option {k!r}: lower case letters, digits and _ only", option=k)
        if isinstance(v, list):
            for i in v:
                cmds.append(f"uci add_list usteer.@usteer[0].{k}={q(i)}")
        elif isinstance(v, bool):
            cmds.append(f"uci set usteer.@usteer[0].{k}={q('1' if v else '0')}")
        elif v is not None:
            cmds.append(f"uci set usteer.@usteer[0].{k}={q(v)}")

    run_script(ssh, cmds)
    return commit_if_changed(device, ssh, "usteer", before, "/etc/init.d/usteer reload")


def apply(device, ssh, network, info=None):
    ssids = usteer_ssids(network)
    if ssids:
        update_usteer(device, network["usteer"], ssh, ssids)
    set_service(device, ssh, bool(ssids))


if __name__ == "__main__":
    import sys
    from runner import run_steps
    sys.exit(run_steps([apply], description=__doc__))
