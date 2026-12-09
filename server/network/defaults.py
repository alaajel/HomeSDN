# SPDX-License-Identifier: AGPL-3.0-only

"""The starting network.json.

When data/network.json doesn't exist, runner.ensure_config() writes this to
it: no APs and no wifi networks yet (add them in the web UI), and the
defaults for VLAN 1 (the control plane, by DHCP: the APs get their address
from the router), the firewall zone, the global wifi settings and usteer. No wireless
country: set yours on the Channels page (it's the law where you are).
"""
import usteer

DEFAULT_NETWORK = {
    "access-points": [],
    "control-vlan": "1",
    "vlans": {
        "1": {
            "description": "main-vlan",
            "wan-is-tagged": False,
            "lan-untagged": True,
            "firewall": "lan",
            "proto": "dhcp"
        }
    },
    "firewall-zones": {
        # OpenWrt's own (/etc/config/firewall): lan open, wan closed, lan may go out to wan
        "lan": {"input": "ACCEPT", "output": "ACCEPT", "forward": "ACCEPT"},
        "wan": {"input": "REJECT", "output": "ACCEPT", "forward": "REJECT"}
    },
    "firewall-forwardings": [{"src": "lan", "dest": "wan"}],
    "wifi-networks": [],
    "usteer": usteer.defaults(),
    "wifi-defaults": {
        "mode": "ap",
        "ieee80211r": "1",
        "ft-over-ds": "0",
        "ft-psk-generate-local": "1",
        "ieee80211k": "1",
        "bss-transition": "1",
        "time-advertisement": "2",
        "time-zone": "UTC0"
    }
}
