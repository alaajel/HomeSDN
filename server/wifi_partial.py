# SPDX-License-Identifier: AGPL-3.0-only

"""A wifi step for only some wifi networks (used by "Apply changes").

server/network/wifi.py's apply() goes through every wifi network of an AP and
removes the ones that aren't configured. When only one network changed, this
step touches just that one: it creates / updates the named networks with
wifi.py's own create_wifi(), deletes the named ones that are no longer meant
for the AP, and reloads wifi only if the config really changed. The scripts
in network/ are used as they are.
"""
from device_info import get_device_info
from uci_util import run, snapshot, commit_if_changed
import wifi


def make_step(names):
    """A step function (like the modules' apply) for these wifi network names."""
    names = list(names)

    def apply(device, ssh, network, info=None):
        wifi.validate_macaddr(device, network)
        info = info or get_device_info(device, ssh)
        before = snapshot(ssh, "wireless")
        # names: sections (one band of a network each, see wifi.wifi_sections)
        wanted = {e["name"]: e for e in wifi.band_entries(wifi.networks_for_device(device, network))}
        for name in names:
            if name in wanted:
                wifi.create_wifi(device, info, wanted[name], ssh)
            elif wifi.wireless_exists(name, ssh):
                print(f"[{device['name']}]: deleting wifi {name} (no longer configured for this AP)")
                run(ssh, f"uci delete wireless.{name}")
            else:
                print(f"[{device['name']}]: wifi {name} is already gone")
        commit_if_changed(device, ssh, "wireless", before, "/sbin/wifi reload")

    apply.__name__ = f"wifi ({', '.join(names)})"
    return apply
