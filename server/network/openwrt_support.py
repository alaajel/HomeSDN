# SPDX-License-Identifier: AGPL-3.0-only

"""The OpenWrt versions HomeSDN works with.

The minimum is in server/project.toml (openwrt_min, openwrt_min_why: read
each time, an edit counts without a restart); MIN_VERSION / MIN_WHY here are
only used when it isn't there. It's the oldest OpenWrt the APs may run, and
that images are built for (older ones are refused: service._version; flagged
on the Firmware page): what the newest feature HomeSDN uses needs:

    OWE transition mode (owe_transition)  25.12
    wpad-mbedtls (the images' packages)   23.05   (22.03: wpad-*-wolfssl)
    fw4 (nftables) firewall               22.03
    DSA bridge VLANs, the radios' "band"  21.02

A new feature that needs a newer OpenWrt raises openwrt_min in project.toml.
SNAPSHOT (OpenWrt's development builds) isn't supported: it changes every
day, so what's in it isn't certain; only releases are.
"""
import re
import tomllib
from pathlib import Path

PROJECT_FILE = Path(__file__).resolve().parents[1] / "project.toml"
MIN_VERSION = "25.12"
MIN_WHY = "OWE transition mode uses OpenWrt's owe_transition option, from 25.12 on"


def minimum():
    """(version, why) from project.toml; MIN_VERSION / MIN_WHY when it has none
    (or a version that isn't one)."""
    try:
        with open(PROJECT_FILE, "rb") as f:
            data = tomllib.load(f)
    except (OSError, tomllib.TOMLDecodeError):
        data = {}
    version = str(data.get("openwrt_min") or "")
    if not re.fullmatch(r"\d+\.\d+(\.\d+)?", version):
        return MIN_VERSION, MIN_WHY
    return version, str(data.get("openwrt_min_why") or "")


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


SNAPSHOT_WHY = "it changes every day; HomeSDN only works with stable releases"


def is_snapshot(version):
    return parse(version) == "snapshot"


def supported(version):
    """True / False (too old, or a snapshot); None when not known."""
    if is_snapshot(version):
        return False
    return at_least(version, minimum()[0])


def info():
    """For the Firmware page: the minimum, and why."""
    version, why = minimum()
    return {"min_version": version, "min_why": why, "snapshot_why": SNAPSHOT_WHY}
