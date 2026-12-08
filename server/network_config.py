# SPDX-License-Identifier: AGPL-3.0-only

"""network.json for the server: read, check, save, and who may change what.

Used by the web interface (web-ui/web.py) when the page loads or saves the
config, and by the server's other parts.
"""
import json
import re
import shutil

import firmware_api
import paths
from data_format import NETWORK, refuse_key
from radios import validate_country, validate_radios
from runner import ensure_config, select_devices
from vlans import fill_hosts, validate_vlans
from wifi import band_entries, validate_macaddr, wifi_sections

# securities with a WPA passphrase: 8 to 63 characters, or 64 hex digits (the key itself)
PSK_SECURITY = ("psk", "psk2", "psk-mixed", "sae-mixed")
BAND_NAMES = {"2_4G": "2.4 GHz", "5G": "5 GHz", "6G": "6 GHz"}
REQUIRED_KEYS = ("access-points", "vlans", "wifi-networks", "usteer")
USTEER_OPTION = re.compile(r"[a-z][a-z0-9_]{0,63}")
# wifi options that can come from the global "wifi-defaults" section.
# The network/ scripts only read the values inside each wifi network, so the
# defaults are copied into every network that has "use-defaults": true on save.
WIFI_OPTION_KEYS = ("mode", "ieee80211r", "ft-over-ds", "ft-psk-generate-local", "ieee80211k",
                    "bss-transition", "time-advertisement", "time-zone")


def same_ssid_same_band(wifis):
    """Two enabled networks with the same SSID on the same band of the same AP."""
    out = []
    on = [w for w in band_entries(wifis) if str(w.get("disabled", "0")) != "1"]
    for i, a in enumerate(on):
        for b in on[i + 1:]:
            if a.get("ssid") != b.get("ssid") or a.get("band") != b.get("band"):
                continue
            da, db = set(a.get("devices") or []), set(b.get("devices") or [])
            if da and db and not da & db:
                continue          # never on the same AP
            band = BAND_NAMES.get(a.get("band"), a.get("band"))
            out.append(f"wifi {a['name']} and {b['name']} are both SSID '{a['ssid']}' on {band} "
                       f"on the same AP: take that band off one of them")
    return out


def apply_wifi_defaults(network):
    defaults = network.get("wifi-defaults")
    if not isinstance(defaults, dict):
        return
    for w in network.get("wifi-networks", []):
        if w.get("use-defaults"):
            w.update({k: defaults[k] for k in WIFI_OPTION_KEYS if k in defaults})


def read_config():
    return fill_hosts(NETWORK.read(ensure_config(paths.CONFIG_PATH)))   # each AP's "host": its control-plane address


def validate_config(network):
    if not isinstance(network, dict):
        raise ValueError("config must be a JSON object")
    refuse_key(network, "network.json")       # the file's format version: never sent to be saved
    fill_hosts(network)          # "host" always follows "addresses" (it isn't saved)
    missing = [k for k in REQUIRED_KEYS if k not in network]
    if missing:
        raise ValueError(f"missing keys: {', '.join(missing)}")
    names = [d.get("name") for d in network["access-points"]]
    if any(not n for n in names) or any(not d.get("host") for d in network["access-points"]):
        raise ValueError("every AP needs a name and an address on the control-plane VLAN")
    for d in network["access-points"]:
        # the name becomes the AP's hostname, and shows up in logs and commands
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,62}", str(d["name"])):
            raise ValueError(f"AP name {d['name']!r}: letters, digits, - and _ only (up to 63, no spaces)")
        if not re.fullmatch(r"[A-Za-z0-9.:-]{1,253}", str(d["host"])):
            raise ValueError(f"{d['name']}: host {d['host']!r} is not an IP address or host name")
    hosts = [str(d["host"]) for d in network["access-points"]]
    same_host = {h for h in hosts if hosts.count(h) > 1}
    if same_host:
        raise ValueError(f"more than one AP has the host {', '.join(sorted(same_host))}")
    dupes = {n for n in names if names.count(n) > 1}
    if dupes:
        raise ValueError(f"duplicate device names: {', '.join(sorted(dupes))}")
    validate_country(network)
    for d in network["access-points"]:
        if not re.fullmatch(r"[A-Za-z0-9_.,-]*", str(d.get("type", ""))):
            raise ValueError(f"{d['name']}: type must be an OpenWrt profile id, like tplink_archer-c6-v2")
        validate_radios(d)
        validate_macaddr(d, network)
        # its own MAC (set when it's adopted): tells it apart after a flash
        if "mac" in d and not re.fullmatch(r"[0-9a-f]{2}(:[0-9a-f]{2}){5}", str(d["mac"])):
            raise ValueError(f"{d['name']}: mac {d['mac']!r} is not a MAC address (aa:bb:cc:dd:ee:ff, lower case)")
    if not isinstance(network.get("wifi-defaults", {}), dict):
        raise ValueError("wifi-defaults must be an object")
    # it also goes into the firmware's first-boot script (the APs' time zone): a POSIX TZ string
    zone = str(network.get("wifi-defaults", {}).get("time-zone") or "")
    if zone and not re.fullmatch(r"[A-Za-z0-9<>+\-:,./_]{1,64}", zone):
        raise ValueError(f"wifi-defaults time-zone {zone!r} is not a POSIX TZ string, e.g. <+04>-4 or UTC0")
    validate_vlans(network)
    vlan_ids = {str(v) for v in network["vlans"]}
    for w in network["wifi-networks"]:
        if not isinstance(w, dict):
            raise ValueError("every wifi network must be an object")
    wifi_names = [w.get("name") for w in network["wifi-networks"]]
    for w in network["wifi-networks"]:
        if not w.get("name") or not w.get("ssid"):
            raise ValueError("every wifi network needs a name and an ssid")
        if not re.fullmatch(r"[A-Za-z0-9_]+", w["name"]):
            raise ValueError(f"wifi name '{w['name']}' may only contain letters, digits and _")
        if str(w.get("vlan")) not in vlan_ids:
            raise ValueError(f"wifi {w['name']}: VLAN {w.get('vlan')} does not exist")
        if str(w.get("isolate", "0")) not in ("0", "1"):
            raise ValueError(f"wifi {w['name']}: isolate must be 0 or 1")
        if not isinstance(w.get("usteer", False), bool):
            raise ValueError(f"wifi {w['name']}: usteer must be true or false")
        bands = w.get("bands")
        if not isinstance(bands, list) or not bands or any(b not in ("2_4G", "5G", "6G") for b in bands):
            raise ValueError(f"wifi {w['name']}: bands must be a list of 2_4G, 5G and / or 6G")
        if len(set(bands)) != len(bands):
            raise ValueError(f"wifi {w['name']}: a band is listed twice")
        # "psk2+tkip+ccmp": the security, then OpenWrt's cipher suffix (if any)
        security, _, cipher = str(w.get("encryption") or "").partition("+")
        if "6G" in bands and security not in ("sae", "owe"):
            raise ValueError(f"wifi {w['name']}: 6 GHz only allows WPA3 (sae) or OWE")
        if "tkip" in cipher.split("+") and security in ("sae", "sae-mixed", "owe"):
            raise ValueError(f"wifi {w['name']}: TKIP can't be used with WPA3 or OWE")
        # what hostapd accepts: otherwise the AP doesn't start that network at all
        if len(str(w["ssid"]).encode()) > 32:
            raise ValueError(f"wifi {w['name']}: the SSID is longer than 32 bytes (a letter like é takes two)")
        key = str(w.get("key") or "")
        if security in PSK_SECURITY and not (8 <= len(key) <= 63 or re.fullmatch(r"[0-9a-fA-F]{64}", key)):
            raise ValueError(f"wifi {w['name']}: the password needs 8 to 63 characters (or 64 hex digits)")
        if security == "sae" and not key:
            raise ValueError(f"wifi {w['name']}: the password is empty")
        unknown = [d for d in w.get("devices", []) if d not in names]
        if unknown:
            raise ValueError(f"wifi {w['name']}: unknown devices {', '.join(unknown)}")
    dupes = {n for n in wifi_names if wifi_names.count(n) > 1}
    if dupes:
        raise ValueError(f"duplicate wifi names: {', '.join(sorted(dupes))}")
    # each band is a section on the APs: home's 5 GHz band is "home_5ghz", which can't also be a network's name
    owner = {}
    for w in network["wifi-networks"]:
        for name, band in wifi_sections(w):
            if name in owner:
                raise ValueError(f"wifi {w['name']}: its {BAND_NAMES.get(band, band)} band is saved on the APs as {name}, "
                                 f"which {owner[name]} also uses: rename one of them")
            owner[name] = w["name"] if name == w["name"] else f"{w['name']}'s {BAND_NAMES.get(band, band)} band"
    for w in network["wifi-networks"]:
        # cron lines run as root on the APs: one line each (a newline would add another job)
        cron = w.get("crontab", [])
        if not isinstance(cron, list) or any(not isinstance(c, str) or "\n" in c or "\r" in c for c in cron):
            raise ValueError(f"wifi {w['name']}: crontab must be a list of single lines")
    validate_usteer(network.get("usteer"))
    steer_net = (network.get("usteer") or {}).get("network")
    if steer_net:
        vid = str(steer_net)[4:] if str(steer_net).startswith("vlan") else None
        vlan = network["vlans"].get(vid) if vid else None
        if not vlan:
            raise ValueError(f"usteer network {steer_net!r} is not a VLAN (vlan<id>)")
        if vlan.get("proto") == "none":
            raise ValueError(f"usteer talks on VLAN {vid}, which has no address (mode none): pick another VLAN or give it static / dhcp")
    clash = same_ssid_same_band(network["wifi-networks"])
    if clash:
        raise ValueError("; ".join(clash))
    select_devices(network)


def validate_usteer(steer):
    """usteer's options: the names go into uci commands on the APs as they are
    (only the values are quoted), so they're plain option names."""
    if not isinstance(steer, dict):
        raise ValueError("usteer must be an object (option -> value)")
    for key, value in steer.items():
        if not USTEER_OPTION.fullmatch(str(key)):
            raise ValueError(f"usteer option {key!r}: lower case letters, digits and _ only")
        for v in value if isinstance(value, list) else [value]:
            if v is not None and (not isinstance(v, (str, int, float, bool)) or "\n" in str(v)):
                raise ValueError(f"usteer option {key}: values must be text, numbers or true / false (one line)")


def write_config(network):
    validate_config(network)
    apply_wifi_defaults(network)
    # "host" is worked out from "addresses" (the control-plane VLAN's) when read
    network = {**network, "access-points": [{k: v for k, v in d.items() if k != "host"}
                                            for d in network["access-points"]]}
    shutil.copy2(paths.CONFIG_PATH, paths.CONFIG_PATH.with_suffix(".json.bak"))
    NETWORK.write(network, paths.CONFIG_PATH)


# ---------- permissions for saving network.json ----------

REDACTED = "********"   # wifi passwords, for users without the "wifi" permission

AP_KEYS_CHANNELS = ("radios",)


def redact(network):
    """A copy of network.json without the wifi passwords."""
    out = json.loads(json.dumps(network))
    for w in out.get("wifi-networks", []):
        if w.get("key"):
            w["key"] = REDACTED
    return out


def unredact(new, old):
    """Put back the passwords a user without "wifi" couldn't see."""
    old_keys = {w.get("name"): w.get("key") for w in old.get("wifi-networks", [])}
    for w in new.get("wifi-networks", []) if isinstance(new, dict) else []:
        if w.get("key") == REDACTED:
            if w.get("name") not in old_keys:
                raise ValueError(f"wifi {w.get('name')}: set a password")
            w["key"] = old_keys[w["name"]]


def required_permissions(old, new):
    """Which permissions a change from old to new network.json needs."""
    need = set()
    same = lambda a, b: json.dumps(a, sort_keys=True) == json.dumps(b, sort_keys=True)  # noqa: E731
    known = {"access-points", "wifi-networks", "wifi-defaults", "usteer",
             "wireless-country", "vlans", "control-vlan", "firewall-zones"}
    for key in set(old) | set(new):
        if key not in known and not same(old.get(key), new.get(key)):
            need.add("admin")
    if not all(same(old.get(k), new.get(k)) for k in ("vlans", "control-vlan", "firewall-zones")):
        need.add("vlans")
    if not same(old.get("wireless-country"), new.get("wireless-country")):
        need.add("channels")
    if not same(old.get("usteer"), new.get("usteer")):
        need.add("roaming")

    old_aps, new_aps = old.get("access-points", []), new.get("access-points", [])
    strip = lambda ap: {k: v for k, v in ap.items() if k not in AP_KEYS_CHANNELS}  # noqa: E731
    if not same([strip(a) for a in old_aps], [strip(a) for a in new_aps]):
        need.add("access-points")
    old_radios = {a.get("host"): a.get("radios") for a in old_aps}
    for a in new_aps:
        if not same(old_radios.get(a.get("host")), a.get("radios")) and (a.get("host") in old_radios or a.get("radios")):
            need.add("channels")

    # a renamed / removed AP is also renamed / removed in the wifi networks'
    # AP lists: that alone isn't a wifi change
    by_host = {a.get("host"): a.get("name") for a in new_aps}
    rename = {a.get("name"): by_host[a.get("host")] for a in old_aps if a.get("host") in by_host}
    removed = {a.get("name") for a in old_aps if a.get("host") not in by_host}
    old_nets = json.loads(json.dumps(old.get("wifi-networks", [])))
    for w in old_nets:
        w["devices"] = [rename.get(n, n) for n in w.get("devices", []) if n not in removed]
    if not (same(old_nets, new.get("wifi-networks", [])) and same(old.get("wifi-defaults"), new.get("wifi-defaults"))):
        need.add("wifi")
    # cron jobs run as root on every AP that has the network: more than editing wifi
    old_cron = {w.get("name"): w.get("crontab") or [] for w in old.get("wifi-networks", []) if isinstance(w, dict)}
    for w in new.get("wifi-networks", []):
        if isinstance(w, dict) and (w.get("crontab") or []) and not same(w.get("crontab") or [], old_cron.get(w.get("name"), [])):
            need.add("admin")
    return need


def check_ap_types(new, old):
    """A changed AP type must be a device in OpenWrt's list (current stable).
    Not checked when OpenWrt's servers can't be reached."""
    before = {a.get("name"): a.get("type") for a in old.get("access-points", [])}
    changed = [a for a in (new.get("access-points") or []) if isinstance(a, dict)
               and a.get("type") and a.get("type") != before.get(a.get("name"))]
    if not changed:
        return
    try:
        stable = firmware_api.openwrt_api.versions()[0]
        known = {p["id"] for p in firmware_api.profiles(stable)}
    except firmware_api.openwrt_api.OpenWrtError:
        return
    bad = [f"{a['name']}: {a['type']}" for a in changed if a["type"] not in known]
    if bad:
        raise ValueError(f"not an OpenWrt {stable} device: {', '.join(bad)} (use Detect, or pick one from the list)")


def match_by(move, by):
    """History "started by" filter: usteer / client / ignored (usteer
    requests the client didn't follow) / anything else = all."""
    if by == "usteer":
        return move["type"] == "move" and move["trigger"] == "usteer"
    if by == "client":
        return move["type"] == "move" and move["trigger"] == "client"
    if by == "ignored":
        return move["type"] == "request"
    return True
