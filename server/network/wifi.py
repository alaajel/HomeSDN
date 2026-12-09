# SPDX-License-Identifier: AGPL-3.0-only

"""Wifi: create / update / delete wifi networks from network.json.

    python3 wifi.py [device names...] [--skip-unreachable]

A device can give a network a fixed BSSID (MAC address), for radios where
OpenWrt's automatic one collides with another (e.g. the Archer C50: its
2.4 GHz driver only allows addresses that differ in the last bits, and the
next one is the 5 GHz radio's address):
    {"name": "ap-bedroom", ..., "macaddr": {"home_iot": "02:00:00:00:00:01"}}
Networks without an entry use OpenWrt's automatic address (an old fixed one
is removed).

A network has a list of "bands". On the AP each band is its own wifi-iface
section: the network's name for its first band, the name plus "_2ghz",
"_5ghz" or "_6ghz" for the others (wifi_sections). A "macaddr" entry and a
cron job name these sections.
"""
import re

from device_info import get_device_info
from uci_util import q, run, run_script, snapshot, commit_if_changed
from problem import Problem

BAND_RADIOS = {"2_4G": "RADIO_2_4G", "5G": "RADIO_5G", "6G": "RADIO_6G"}
BAND_SUFFIX = {"2_4G": "_2ghz", "5G": "_5ghz", "6G": "_6ghz"}
MAC_RE = re.compile(r"[0-9a-f]{2}(:[0-9a-f]{2}){5}")


def wifi_sections(w):
    """[(section name, band)] of one network: its name on its first band,
    name + suffix on the others. A network without a list of bands is an
    error (rather than none: apply would delete it from the APs)."""
    bands = w.get("bands")
    if not isinstance(bands, list) or not bands:
        raise Problem("wifi_bands_invalid", f"wifi {w.get('name')}: \"bands\" must be a list of 2_4G, 5G and / or 6G", wifi=w.get('name'))
    return [(w["name"] if i == 0 else w["name"] + BAND_SUFFIX.get(b, "_" + str(b)), b)
            for i, b in enumerate(bands)]


def band_entries(networks):
    """One entry per section (the network's settings with "name" and "band"
    of that section, without "bands"); the cron jobs only on the first."""
    out = []
    for w in networks:
        for i, (name, band) in enumerate(wifi_sections(w)):
            e = {k: v for k, v in w.items() if k != "bands"}
            e.update(name=name, band=band)
            if band == "6G":
                e.pop("owe-transition", None)       # 6 GHz allows no open network: plain OWE there
            if i:
                e.pop("crontab", None)
            out.append(e)
    return out


def validate_macaddr(device, network):
    """Raise ValueError when the device's "macaddr" section is wrong."""
    fixed = device.get("macaddr", {})
    if not isinstance(fixed, dict):
        raise Problem("macaddr_not_object", f"{device['name']}: macaddr must be an object (wifi name -> MAC)", ap=device['name'])
    names = {name for w in network.get("wifi-networks", []) for name, _ in wifi_sections(w)}
    for wifi, mac in fixed.items():
        if wifi not in names:
            raise Problem("macaddr_wifi_unknown", f"{device['name']}: macaddr for unknown wifi network {wifi} (a network, or one band of it: name_5ghz, ...)", ap=device['name'], wifi=wifi)
        mac = str(mac).lower()
        if not MAC_RE.fullmatch(mac):
            raise Problem("macaddr_invalid", f"{device['name']}: macaddr {mac} is not a MAC address (aa:bb:cc:dd:ee:ff)", ap=device['name'], mac=mac)
        if int(mac[:2], 16) & 1:
            raise Problem("macaddr_multicast", f"{device['name']}: macaddr {mac} is a multicast address, the first byte must be even", ap=device['name'], mac=mac)


def networks_for_device(device, network):
    """Wifi networks meant for this device (empty "devices" = all)."""
    return [w for w in network["wifi-networks"]
            if not w["devices"] or device["name"] in w["devices"]]


def list_wifi_ifaces(ssh):
    output = run(ssh, "uci show wireless | grep '=wifi-iface' | cut -d. -f2 | cut -d= -f1").strip()
    return output.splitlines() if output else []


def wireless_exists(name, ssh):
    return run(ssh, f"uci -q get wireless.{name} >/dev/null && echo exists").strip() == "exists"


def delete_not_configured_wifi(device, ssh, keep):
    for iface in list_wifi_ifaces(ssh):
        if iface not in keep:
            print(f"[{device['name']}]: deleting not configured wifi: {iface}")
            run(ssh, f"uci delete wireless.{iface}")


def create_wifi(device, info, wifi_config, ssh):
    """Create or update one band of a wifi network (an entry of band_entries:
    its section's "name" and "band"), not committed."""
    device_name = device["name"]
    name = wifi_config["name"]
    band = wifi_config["band"]
    if band not in BAND_RADIOS:
        print(f"[{device_name}]: wifi {name}: invalid band {band}")
        return
    radio = info.get(BAND_RADIOS[band])
    if not radio:
        # it may still be on the AP from before, on another band: it goes, or
        # it would keep running there with its old settings
        if wireless_exists(name, ssh):
            print(f"[{device_name}]: no {band} radio: deleting wifi {name} (it was on another band)")
            run(ssh, f"uci delete wireless.{name}")
        else:
            print(f"[{device_name}]: no {band} radio, skipping wifi {name}")
        return

    create = [
        "uci add wireless wifi-iface",
        f"uci rename wireless.@wifi-iface[-1]={q(name)}",
    ]
    def opt(option, value):
        # an option that isn't in network.json is removed (not set to "None")
        if value is None:
            return f"uci -q delete wireless.{name}.{option} || true"
        if isinstance(value, bool):
            value = "1" if value else "0"
        return f"uci set wireless.{name}.{option}={q(value)}"

    change = [
        opt("device", radio),
        opt("mode", wifi_config.get("mode")),
        opt("ssid", wifi_config.get("ssid")),
        opt("encryption", wifi_config.get("encryption")),
        opt("key", wifi_config.get("key")),
        opt("ieee80211r", wifi_config.get("ieee80211r")),
        opt("ft_over_ds", wifi_config.get("ft-over-ds")),
        opt("ft_psk_generate_local", wifi_config.get("ft-psk-generate-local")),
        opt("ieee80211k", wifi_config.get("ieee80211k")),
        opt("time_advertisement", wifi_config.get("time-advertisement")),
        opt("time_zone", wifi_config.get("time-zone")),
        opt("bss_transition", wifi_config.get("bss-transition")),
        opt("network", f"vlan{wifi_config['vlan']}"),
        opt("disabled", wifi_config.get("disabled")),
        # AP isolation: clients of this network can't talk to each other through the AP
        opt("isolate", wifi_config.get("isolate")),
        # OWE transition mode: OpenWrt (25.12 on) adds the open network for devices without OWE
        # itself (the SSID, open) and makes this one hidden ("<SSID>OWE"), linked to each other
        opt("owe_transition", "1" if wifi_config.get("owe-transition") is True
            and str(wifi_config.get("encryption") or "").partition("+")[0] == "owe" else None),
    ]
    mac = (device.get("macaddr") or {}).get(name)
    change.append(f"uci set wireless.{name}.macaddr={q(str(mac).lower())}" if mac
                  else f"uci -q delete wireless.{name}.macaddr || true")

    if wireless_exists(name, ssh):
        print(f"[{device_name}]: wifi {name} exists updating...")
        run_script(ssh, change)
    else:
        print(f"[{device_name}]: wifi {name} doesnt exists creating...")
        run_script(ssh, create + change)


def apply(device, ssh, network, info=None):
    validate_macaddr(device, network)
    info = info or get_device_info(device, ssh)
    before = snapshot(ssh, "wireless")

    wanted = networks_for_device(device, network)
    for wifi_config in network["wifi-networks"]:
        if wifi_config not in wanted:
            print(f"[{device['name']}]: skipping {wifi_config['ssid']}: not meant for this AP")

    entries = band_entries(wanted)
    for wifi_config in entries:
        create_wifi(device, info, wifi_config, ssh)
    delete_not_configured_wifi(device, ssh, [e["name"] for e in entries])
    commit_if_changed(device, ssh, "wireless", before, "/sbin/wifi reload")


if __name__ == "__main__":
    import sys
    from runner import run_steps
    sys.exit(run_steps([apply], description=__doc__))
