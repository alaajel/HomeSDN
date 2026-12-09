# SPDX-License-Identifier: AGPL-3.0-only

"""The first-boot script that goes into the image (/etc/uci-defaults).

Joined from the parts in server/config/uci-defaults/ (they run on the router, so
they stay shell): port layout and radios are detected on the router itself,
so the same script works for every model. The SSH public keys come from
data/ssh/public-keys/*.pub; the control-plane VLAN (its id, tagging and
firewall zone) from network.json, so a new AP comes up reachable on it. The parts' license lines are kept once, at the top.
"""
import hashlib
import json
import re

PLACEHOLDER = re.compile(r"@[A-Z_]+@")

import fw_paths
import server_id
import ssh_identity
import ssh_keys as keys_mod
from runner import load_network
from vlans import control_vlan

PARTS = ["common.sh", "network-auto.sh", "ssh.sh", "wifi-setup.sh", "discovery.sh", "save.sh"]
HEADER_LINE = re.compile(r"^# (SPDX-License-Identifier:|Copyright \(C\) )")


class FirstBootError(ValueError):
    pass


def ssh_keys():
    files = sorted(fw_paths.SSH_KEYS_DIR.glob("*.pub")) if fw_paths.SSH_KEYS_DIR.is_dir() else []
    keys = []
    for f in files:
        for line in f.read_text().splitlines():
            if line.strip() and not line.lstrip().startswith("#"):
                try:
                    keys.append(keys_mod.parse(line)["line"])
                except ValueError:
                    pass   # not a key: left out (the GUI shows it as broken)
    # the server's own key (made on the first start), so HomeSDN can manage the AP:
    # always in. Yours are only so you can log in to the APs yourself too.
    server = ssh_identity.public_line()
    if server and server not in keys:
        keys.append(server)
    if not keys:
        # password login is disabled on the APs: no key at all = nobody could log in
        raise FirstBootError(f"no SSH key: the server's own ({ssh_identity.PUB_PATH}) is missing "
                             "(it's made when the server starts)")
    return files, keys


def control_plane(network=None):
    """{placeholder: value} for network-auto.sh, from the control-plane VLAN."""
    network = network or load_network()
    vid = control_vlan(network)
    v = network["vlans"][vid]
    zone = str(v["firewall"])                  # validate_vlans: set, in firewall-zones
    policies = network["firewall-zones"][zone]
    return {
        "@CONTROL_VLAN@": vid,
        "@WAN_TAGGED@": "1" if v.get("wan-is-tagged") else "0",
        "@LAN_TAGGED@": "0" if v.get("lan-untagged") else "1",
        "@CONTROL_ZONE@": zone,
        "@ZONE_INPUT@": policies["input"],
        "@ZONE_OUTPUT@": policies["output"],
        "@ZONE_FORWARD@": policies["forward"],
    }


def reachable(plane):
    """A new AP must be reachable on the control plane from its first boot:
    its zone accepts input (the server's SSH) and output (discovery: umdns
    announces it). Nothing rolls a first boot back (an apply that locks the
    server out is rolled back, network/rollback.py; an image isn't), so such
    an image isn't built."""
    blocked = [f"{what} {plane[key]}" for what, key in (("input", "@ZONE_INPUT@"), ("output", "@ZONE_OUTPUT@"))
               if plane[key] != "ACCEPT"]
    if blocked:
        raise FirstBootError(
            f"the control plane's firewall zone {plane['@CONTROL_ZONE@']} has {' and '.join(blocked)}: "
            f"a new AP would be unreachable on VLAN {plane['@CONTROL_VLAN@']} (no SSH, not found by discovery) "
            "and nothing undoes it. Set the zone's input and output to ACCEPT (Network > VLANs > firewall zones), then build")


# what may go into the script inside '...': no quote, nothing the shell reads
COUNTRY_RE = re.compile(r"[A-Z]{2}")
TIMEZONE_RE = re.compile(r"[A-Za-z0-9<>+\-:,./_]{1,64}")


def local_settings(network):
    """{placeholder: value} for common.sh / wifi-setup.sh: the wireless country
    ("wireless-country") and the time zone (wifi-defaults "time-zone", a POSIX
    TZ string); "" when not set (the AP keeps OpenWrt's default)."""
    country = str(network.get("wireless-country") or "")
    zone = str((network.get("wifi-defaults") or {}).get("time-zone") or "")
    if country and not COUNTRY_RE.fullmatch(country):
        raise FirstBootError(f"wireless-country {country!r} is not a 2 letter country code")
    if zone and not TIMEZONE_RE.fullmatch(zone):
        raise FirstBootError(f"time zone {zone!r} is not a POSIX TZ string, e.g. <+04>-4 or UTC0")
    return {"@COUNTRY@": country, "@TIMEZONE@": zone}


def setup_id(text):
    """The setup fingerprint the AP's /etc/ap-setup gets: sha256 of the script
    with "@SETUP_ID@" / "@BUILD_ID@" still in it (a script can't hold its own
    final hash). The same for every device type built with these settings."""
    return hashlib.sha256(text.encode()).hexdigest()


def build_id(version, profile, packages, setup):
    """Our id of an image: version, device type, packages and setup. Known
    before the build is sent (the build server's own id is a hash of the
    whole request, this script included, so it can't be in the image)."""
    data = json.dumps({"version": version, "profile": profile, "packages": list(packages), "setup": setup},
                      sort_keys=True)
    return hashlib.sha256(data.encode()).hexdigest()


def generate(log=None, network=None, image=None):
    """The whole first-boot script as text. image = {"version", "profile",
    "packages"} for a build: its build id goes in the marker. Without it the
    build id is left as @BUILD_ID@ (to compare setups, or to look at it)."""
    files, keys = ssh_keys()
    network = network or load_network()
    plane = control_plane(network)
    if image:
        reachable(plane)
    local = local_settings(network)
    if log:
        server = ssh_identity.public_line()
        has_server = bool(server) and server in keys
        log(f"first-boot script: {len(keys)} SSH key(s): {', '.join(f.name for f in files)}"
            + (f" + the server's key ({ssh_identity.fingerprint()})" if has_server else ""))
        log(f"first-boot script: control plane VLAN {plane['@CONTROL_VLAN@']} (DHCP), "
            f"uplink {'tagged' if plane['@WAN_TAGGED@'] == '1' else 'untagged'}, "
            f"lan ports {'tagged' if plane['@LAN_TAGGED@'] == '1' else 'untagged'}, "
            f"firewall zone {plane['@CONTROL_ZONE@']}")
    out = []
    for i, part in enumerate(PARTS):
        text = (fw_paths.UCI_DEFAULTS_DIR / part).read_text()
        lines = text.splitlines()
        if i:   # only the first part keeps the license header
            lines = [l for l in lines if not HEADER_LINE.match(l)]
            if lines and not lines[0].strip():
                lines.pop(0)          # the blank line after the header
        if part == "ssh.sh":
            lines = [k for l in lines for k in (keys if l.strip() == "@SSH_KEYS@" else [l])]
        if part == "network-auto.sh":
            for key, value in plane.items():
                lines = [l.replace(key, value) for l in lines]
        if part in ("common.sh", "wifi-setup.sh"):
            for key, value in local.items():
                lines = [l.replace(key, value) for l in lines]
        if part == "discovery.sh":
            # which server built it: discovery of another HomeSDN ignores the AP
            try:
                sid = server_id.get()
            except ValueError as e:
                raise FirstBootError(str(e)) from None
            lines = [l.replace("@SERVER_ID@", sid) for l in lines]
        out.extend(lines)
    text = "\n".join(out) + "\n"
    # the marker (save.sh): the script's own fingerprint, taken before it's filled in
    setup = setup_id(text)
    text = text.replace("@SETUP_ID@", setup)
    if image:
        text = text.replace("@BUILD_ID@", build_id(image["version"], image["profile"], image["packages"], setup))
    # e.g. a part on disk newer than this running code: never build a half-filled script
    left = sorted(set(PLACEHOLDER.findall(text)) - (set() if image else {"@BUILD_ID@"}))
    if left:
        raise FirstBootError(f"first-boot script has unfilled values: {', '.join(left)} "
                             "(restart the server after updating it)")
    return text


if __name__ == "__main__":
    import sys
    sys.stdout.write(generate(log=lambda m: print(m, file=sys.stderr)))
