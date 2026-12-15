# SPDX-License-Identifier: AGPL-3.0-only

"""Radios: country, channel, channel width and transmit power from network.json.

    python3 radios.py [device names...] [--skip-unreachable]

    "wireless-country": "AE",            top level: set on every radio of every AP
    "access-points": [{ ...,
        "radios": {
            "2_4G": {"channel": "1",   "width": "20", "txpower": "17"},
            "5G":   {"channel": "36",  "width": "80", "txpower": "23"},
            "6G":   {"channel": "37",  "width": "160", "txpower": "23"}
        }
    }]
Missing bands or options are left as they are on the router (channel_plan.py
fills them in). "channel" may be "auto"; "txpower" is in dBm, or "auto" (no
fixed power: the radio picks, OpenWrt's driver default; "" is the same, from
before "auto"), or "max" (the most allowed on the channel the radio is set to,
worked out when it's applied); "width" is in MHz (20, 40, 80, 160, 320) and is
turned into the best mode the radio supports (HT/VHT/HE/EHT), or the widest
it can do if it can't do that width.
Only reloads wifi when something changed.
"""
import re

from device_info import get_device_info
from uci_util import q, run, run_script, snapshot, commit_if_changed
from problem import Problem

BAND_RADIOS = {"2_4G": "RADIO_2_4G", "5G": "RADIO_5G", "6G": "RADIO_6G"}
WIDTHS = ("20", "40", "80", "160", "320")
TXPOWER_WORDS = ("auto", "max")     # txpower besides a number of dBm
# best first
FAMILIES = ("EHT", "HE", "VHT", "HT")

CAPS_SCRIPT = r"""
IF=$(ubus call network.wireless status | jsonfilter -e '@.{radio}.interfaces[0].ifname')
echo "@@HTMODES $(iwinfo $IF htmodelist 2>/dev/null)"
echo "@@CURRENT $(uci -q get wireless.{radio}.htmode)"
echo "@@CHANNEL $(uci -q get wireless.{radio}.channel)"
echo "@@NOWCHANNEL $(iwinfo $IF info 2>/dev/null | sed -n 's/.*Channel: \([0-9]*\).*/\1/p' | head -1)"
iwinfo $IF txpowerlist 2>/dev/null
echo "@@PHY"
iw phy $(cat /sys/class/net/$IF/phy80211/name 2>/dev/null) info 2>/dev/null | grep -E '^[[:space:]]+\* [0-9.]+ MHz \['
"""
BAND_FREQ = {"2_4G": (2400, 2500), "5G": (5150, 5925), "6G": (5925, 7200)}
PHY_LINE = re.compile(r"\* ([\d.]+) MHz \[(\d+)\] \(([\d.]+) dBm\)")


def validate_country(network):
    country = network.get("wireless-country")
    if country is not None and not re.fullmatch(r"[A-Z]{2}", str(country)):
        raise Problem("country_invalid", "wireless-country must be a 2 letter country code, like AE")


def validate_radios(device):
    """Raise ValueError when the device's "radios" section is wrong."""
    radios = device.get("radios", {})
    if not isinstance(radios, dict):
        raise Problem("radios_not_object", f"{device['name']}: radios must be an object", ap=device['name'])
    for band, cfg in radios.items():
        if band not in BAND_RADIOS:
            raise Problem("radio_band_unknown", f"{device['name']}: unknown radio band {band} (2_4G, 5G or 6G)", ap=device['name'], band=band)
        if not isinstance(cfg, dict):
            raise Problem("radio_not_object", f"{device['name']}: radios.{band} must be an object", ap=device['name'], band=band)
        ch = str(cfg.get("channel", "auto"))
        if ch != "auto" and not ch.isdigit():
            raise Problem("radio_channel_invalid", f"{device['name']}: {band} channel must be a number or auto", ap=device['name'], band=band)
        tx = str(cfg.get("txpower", ""))
        if tx and not tx.isdigit() and tx not in TXPOWER_WORDS:
            raise Problem("radio_txpower_invalid", f"{device['name']}: {band} txpower must be a number (dBm), auto or max",
                          ap=device['name'], band=band)
        if "width" in cfg and str(cfg["width"]) not in WIDTHS:
            raise Problem("radio_width_invalid", f"{device['name']}: {band} width must be one of {', '.join(WIDTHS)}", ap=device['name'], band=band, widths=', '.join(WIDTHS))


def radio_caps(ssh, radio):
    """{"htmodes": [...], "current": htmode, "now_channel": int,
    "chan_power": {(band, channel): max dBm}, "max_txpower": dBm or None}.

    The power a radio may use depends on the channel: the country's limit
    for that part of the band (e.g. AE 5 GHz: 36-48 17 dBm, 52-144 24 dBm,
    149-165 30 dBm) and the hardware's own limit, whichever is lower.
    `iw phy info` lists exactly that per channel. max_txpower is the
    limit on the channel the radio is on now (from iwinfo)."""
    out = run(ssh, CAPS_SCRIPT.replace("{radio}", radio))
    caps = {"htmodes": [], "current": "", "now_channel": None, "chan_power": {}, "max_txpower": None}
    head, _, phy = out.partition("@@PHY")
    for line in head.splitlines():
        if line.startswith("@@HTMODES"):
            caps["htmodes"] = line.split()[1:]
        elif line.startswith("@@CURRENT"):
            caps["current"] = line[len("@@CURRENT"):].strip()
        elif line.startswith("@@NOWCHANNEL"):
            v = line[len("@@NOWCHANNEL"):].strip()
            caps["now_channel"] = int(v) if v.isdigit() else None
    for freq, ch, dbm in PHY_LINE.findall(phy):
        band = next((b for b, (lo, hi) in BAND_FREQ.items() if lo <= float(freq) < hi), None)
        if band:
            caps["chan_power"][(band, int(ch))] = int(float(dbm))
    values = [int(m) for m in re.findall(r"^\s*\*?\s*(\d+) dbm", head, re.M)]
    caps["max_txpower"] = max(values) if values else None
    return caps


def channel_max_power(caps, band, channel, width=20):
    """Highest power allowed on this channel (the lowest of the channels its
    block covers), or None when unknown."""
    try:
        channel = int(channel)
    except (TypeError, ValueError):
        return None
    width = int(width or 20)
    if band == "2_4G" or width <= 20:
        block = [channel]
    else:
        n = width // 20
        if band == "6G":
            first = 1 + (channel - 1) // (4 * n) * (4 * n)
        else:
            starts = {40: [36, 44, 52, 60, 100, 108, 116, 124, 132, 140, 149, 157],
                      80: [36, 52, 100, 116, 132, 149], 160: [36, 100]}.get(width, [channel])
            first = max([s for s in starts if s <= channel] or [channel])
        block = [first + 4 * i for i in range(n)]
    limits = [caps["chan_power"][(band, c)] for c in block if (band, c) in caps["chan_power"]]
    return min(limits) if limits else None


def pick_htmode(width, htmodes):
    """Best mode for this width, or the widest the radio has below it.
    Returns (htmode, used width) or (None, None) when unknown."""
    width = int(width)
    for w in sorted({int(m) for h in htmodes for m in re.findall(r"(\d+)$", h)}, reverse=True):
        if w > width:
            continue
        for fam in FAMILIES:
            if f"{fam}{w}" in htmodes:
                return f"{fam}{w}", w
    return None, None


def set_radios(device, ssh, info, country=None):
    """Set country / channel / width / txpower (not committed)."""
    name = device["name"]
    cmds = []
    configured = device.get("radios", {})
    for band, key in BAND_RADIOS.items():
        radio = info.get(key)
        cfg = configured.get(band)
        if cfg and not radio:
            print(f"[{name}]: no {band} radio, skipping its settings")
        if not radio:
            continue
        if country:
            cmds.append(f"uci set wireless.{radio}.country={q(country)}")
        if not cfg:
            continue
        caps = radio_caps(ssh, radio) if ("width" in cfg or cfg.get("txpower") not in (None, "", "auto")) else {}
        width_used = None
        if "channel" in cfg:
            cmds.append(f"uci set wireless.{radio}.channel={q(cfg['channel'])}")
        if "width" in cfg:
            htmode, used = pick_htmode(cfg["width"], caps.get("htmodes", []))
            if not htmode:
                print(f"[{name}]: {band}: could not read the supported widths, width not changed")
            else:
                if used != int(cfg["width"]):
                    print(f"[{name}]: {band} radio can't do {cfg['width']} MHz, using {used} MHz")
                cmds.append(f"uci set wireless.{radio}.htmode={q(htmode)}")
                width_used = used
        if "txpower" in cfg:
            tx = str(cfg["txpower"])
            if tx in ("", "auto"):
                # no fixed power: the radio picks (the most the country and the channel allow)
                cmds.append(f"uci -q delete wireless.{radio}.txpower")
            else:
                # the limit of the channel it is going to be on
                ch = cfg.get("channel")
                if not str(ch or "").isdigit():
                    ch = caps.get("now_channel")
                width = width_used or re.search(r"(\d+)$", caps.get("current") or "20")
                width = width if isinstance(width, int) else int(width.group(1)) if width else 20
                top = channel_max_power(caps, band, ch, width) if caps.get("chan_power") else None
                top = top if top is not None else caps.get("max_txpower")
                if tx == "max":
                    if top is None:
                        print(f"[{name}]: {band}: could not read the most power allowed, using the radio's own (auto)")
                        cmds.append(f"uci -q delete wireless.{radio}.txpower")
                    else:
                        print(f"[{name}]: {band} txpower max: {top} dBm (channel {ch})")
                        cmds.append(f"uci set wireless.{radio}.txpower={q(top)}")
                else:
                    if top is not None and int(tx) > top:
                        print(f"[{name}]: {band} txpower {tx} is above the maximum for channel {ch} ({top} dBm), "
                              f"it will run at {top}")
                    cmds.append(f"uci set wireless.{radio}.txpower={q(tx)}")
    if cmds:
        run_script(ssh, cmds + ["true"])


def apply(device, ssh, network, info=None):
    validate_country(network)
    validate_radios(device)
    country = network.get("wireless-country")
    if not device.get("radios") and not country:
        print(f"[{device['name']}]: no radio settings, leaving the radios as they are")
        return
    info = info or get_device_info(device, ssh)
    before = snapshot(ssh, "wireless")
    set_radios(device, ssh, info, country)
    commit_if_changed(device, ssh, "wireless", before, "/sbin/wifi reload")


if __name__ == "__main__":
    import sys
    from runner import run_steps
    sys.exit(run_steps([apply], description=__doc__))
