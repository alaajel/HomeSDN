# SPDX-License-Identifier: AGPL-3.0-only

"""The OpenWrt versions HomeSDN works with.

MIN_VERSION: the oldest OpenWrt the APs may run, and that images are built
for (older ones are refused: service._version; flagged on the Firmware
page). It's what the newest feature HomeSDN uses needs; what sets it:

    OWE transition mode (owe_transition)  25.12
    wpad-mbedtls (the images' packages)   23.05   (22.03: wpad-*-wolfssl)
    fw4 (nftables) firewall               22.03
    DSA bridge VLANs, the radios' "band"  21.02

A new feature that needs a newer OpenWrt raises MIN_VERSION (and MIN_WHY).
SNAPSHOT counts as newer than every release.
"""
import re

MIN_VERSION = "25.12"
MIN_WHY = "OWE transition mode uses OpenWrt's owe_transition option, from 25.12 on"


def parse(version):
    """(major, minor, patch) from "25.12.6", "OpenWrt 24.10.0 r28427-...",
    "23.05.5-rc1"; "snapshot" for SNAPSHOT; None when it isn't a version."""
    text = str(version or "")
    if "snapshot" in text.lower():
        return "snapshot"
    m = re.search(r"(\d+)\.(\d+)(?:\.(\d+))?", text)
    return (int(m.group(1)), int(m.group(2)), int(m.group(3) or 0)) if m else None


def at_least(version, minimum):
    """True / False; None when the version isn't known."""
    v = parse(version)
    if v is None:
        return None
    if v == "snapshot":
        return True
    return v >= parse(minimum)


def supported(version):
    return at_least(version, MIN_VERSION)


def info():
    """For the Firmware page: the minimum, and why."""
    return {"min_version": MIN_VERSION, "min_why": MIN_WHY}
