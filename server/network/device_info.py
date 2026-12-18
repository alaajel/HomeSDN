# SPDX-License-Identifier: AGPL-3.0-only

"""Reads the port layout and radios straight from the AP, so no
per-model config files are needed. Returns the same keys the old
per-model config files had."""
import json

from uci_util import run


def get_device_info(device, ssh):
    board = json.loads(run(ssh, "cat /etc/board.json"))
    info = {}
    info.update(detect_ports(board))
    info.update(detect_radios(ssh))

    print(f"[{device['name']}]: detected {info.get('SWITCH_TYPE')} "
          f"wan={info.get('WAN_PORT')} lan={info.get('LAN_PORTS')} "
          f"cpu={info.get('CPU_PORT')}/{info.get('CPU_PORT_DEV')} "
          f"2.4G={info.get('RADIO_2_4G')} 5G={info.get('RADIO_5G')} 6G={info.get('RADIO_6G')}")
    return info


def detect_ports(board):
    switches = board.get("switch", {})

    if switches:
        # swconfig: use the first switch and its first CPU port
        switch_dev, switch = next(iter(switches.items()))
        cpu_port = cpu_dev = None
        wan_ports = []
        lan_ports = []

        for port in switch.get("ports", []):
            num = str(port["num"])
            if "device" in port:
                if cpu_port is None:
                    cpu_port, cpu_dev = num, port["device"]
            elif port.get("role") == "wan":
                wan_ports.append(num)
            else:
                lan_ports.append(num)

        if cpu_port is None:
            raise ValueError(f"no CPU port found on {switch_dev} in /etc/board.json")

        return {
            "SWITCH_TYPE": "SWCONFIG",
            "SWITCH_DEV": switch_dev,
            "CPU_PORT": cpu_port,
            "CPU_PORT_DEV": cpu_dev,
            "WAN_PORT": " ".join(wan_ports),
            "LAN_PORTS": " ".join(lan_ports),
        }

    # DSA (lan has a list of switch ports) or plain NICs (eth0 / eth1):
    # port names instead of numbers
    network = board.get("network", {})
    lan = network.get("lan", {})
    wan = network.get("wan", {})
    lan_ports = lan.get("ports") or ([lan["device"]] if "device" in lan else [])
    wan_ports = wan.get("ports") or ([wan["device"]] if "device" in wan else [])

    return {
        "SWITCH_TYPE": "DSA" if lan.get("ports") else "NIC",
        "WAN_PORT": " ".join(wan_ports),
        "LAN_PORTS": " ".join(lan_ports),
    }


def port_layout(board):
    """The AP's ports as a page shows them, from /etc/board.json:
    {"switch": "swconfig", "dsa" or "nic", "device": the swconfig switch
    (switch0) or "", "ports": [{"name", "role": "wan" or "lan"}]}, wan first.
    A swconfig port is its number; its CPU port isn't listed (it always
    carries every VLAN, tagged)."""
    info = detect_ports(board)
    return {"switch": info["SWITCH_TYPE"].lower(), "device": info.get("SWITCH_DEV", ""),
            "ports": [{"name": p, "role": "wan"} for p in info["WAN_PORT"].split()] +
                     [{"name": p, "role": "lan"} for p in info["LAN_PORTS"].split()]}


def port_links(ssh, layout):
    """Each port's link now, into layout["ports"]: "link" True / False (None:
    not known) and "speed" in Mbit/s (None: not known)."""
    names = [p["name"] for p in layout["ports"]]
    if not names:
        return layout
    if layout["switch"] == "swconfig":
        # "port:1 link:up speed:1000baseT full-duplex auto"
        script = "; ".join(f"echo \"{n} $(swconfig dev {layout['device']} port {n} get link 2>/dev/null)\"" for n in names)
    else:
        script = "; ".join(f"echo \"{n} $(cat /sys/class/net/{n}/carrier 2>/dev/null) $(cat /sys/class/net/{n}/speed 2>/dev/null)\""
                           for n in names)
    found = {}
    for line in run(ssh, script).splitlines():
        name, _, rest = line.partition(" ")
        found[name] = rest.split()
    for p in layout["ports"]:
        words = found.get(p["name"], [])
        link = speed = None
        if layout["switch"] == "swconfig":
            for w in words:
                if w.startswith("link:"):
                    link = w == "link:up"
                elif w.startswith("speed:") and w[6:].split("base")[0].isdigit():
                    speed = int(w[6:].split("base")[0])
        elif words:
            link = words[0] == "1"
            if link and len(words) > 1 and words[1].isdigit() and int(words[1]) > 0:
                speed = int(words[1])
        p["link"], p["speed"] = link, (speed if link else None)
    return layout


def detect_radios(ssh):
    # wireless.radio0=wifi-device / wireless.radio0.band='5g'
    radios = {}
    for line in run(ssh, "uci show wireless").splitlines():
        key, _, value = line.partition("=")
        parts = key.split(".")
        value = value.strip("'")
        if len(parts) == 2 and value == "wifi-device":
            radios.setdefault(parts[1], None)
        elif len(parts) == 3 and parts[2] == "band":
            radios[parts[1]] = value
        elif len(parts) == 3 and parts[2] == "hwmode" and radios.get(parts[1]) is None:
            # older OpenWrt: 11a = 5 GHz, 11g/11b = 2.4 GHz
            radios[parts[1]] = "5g" if value == "11a" else "2g"

    keys = {"2g": "RADIO_2_4G", "5g": "RADIO_5G", "6g": "RADIO_6G"}
    info = {}
    for radio, band in sorted(radios.items()):
        if band in keys and keys[band] not in info:
            info[keys[band]] = radio
    return info


def apply(device, ssh, network=None, info=None):
    """Step version: only shows what was detected (the runner already printed it)."""
    return info or get_device_info(device, ssh)


if __name__ == "__main__":
    # python3 device_info.py [device names...]  -> show detected ports and radios
    import sys
    from runner import run_steps
    sys.exit(run_steps([apply], description="Show detected ports and radios"))
