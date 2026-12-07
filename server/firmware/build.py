#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only

"""Build AP images on OpenWrt's build server (the one the Firmware Selector
uses), with our packages and first-boot script, into data/images/.

    python3 server/firmware/build.py                       every device type in network.json
    python3 server/firmware/build.py ap-office ap-hall     the types of these APs
    python3 server/firmware/build.py tplink_archer-c6-v2   an OpenWrt profile id
    python3 server/firmware/build.py --search archer c6    find profile ids
    python3 server/firmware/build.py -o logging -v 25.12.6
    python3 server/firmware/build.py -n                    dry run: show what would be built
    python3 server/firmware/build.py -l                    list the package groups

The device type of an AP is its "type" in network.json: the OpenWrt
profile id (e.g. tplink_archer-c6-v2). Package groups are in
data/build-packages-AP.json when they were edited in the GUI, otherwise
server/config/os-packages/build-packages-AP.json: groups with "required": true are
always included, -o picks the optional ones.
"""
import argparse
import sys

import fw_paths  # noqa: F401  (paths, and network/ on sys.path)
import image_packages
import images
import openwrt_api
from runner import load_network


def targets(network, names):
    """Profile ids to build: AP names -> their type, or profile ids as they are."""
    aps = {a["name"]: a for a in network["access-points"]}
    if not names:
        names = list(aps)
    out = []
    for n in names:
        if n in aps:
            t = aps[n].get("type")
            if not t:
                raise ValueError(f"{n} has no \"type\" in network.json (its OpenWrt profile id)")
        else:
            t = n
        if t not in out:
            out.append(t)
    return out


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("devices", nargs="*", help="AP names or OpenWrt profile ids (default: all APs)")
    parser.add_argument("-v", "--version", help="OpenWrt version (default: current stable)")
    parser.add_argument("-o", "--groups", default="none",
                        help='optional package groups, comma separated, "all" or "none" (default)')
    parser.add_argument("-n", "--dry-run", action="store_true", help="show what would be built, don't build")
    parser.add_argument("-l", "--list-groups", action="store_true", help="list the package groups")
    parser.add_argument("--search", nargs="+", metavar="WORD", help="find devices (profile ids) by name")
    args = parser.parse_args(argv)

    try:
        image_packages.read_info()          # a broken package list fails here, before anything else
        if args.list_groups:
            for g, info in image_packages.read_info().items():
                print(f"{g:<10} {'(required) ' if info['required'] else ''}{info['description']}")
                print(f"{'':<10} {' '.join(info['packages'])}")
            return 0
        stable, _ = openwrt_api.versions()
        version = args.version or stable
        if args.search:
            found = openwrt_api.search(version, " ".join(args.search))
            for p in found:
                print(f"{p['id']:<40} {p['title']}")
            print(f"{len(found)} device(s) in OpenWrt {version}")
            return 0
        chosen = ([] if args.groups == "none" else image_packages.optional_groups() if args.groups == "all"
                  else [g.strip() for g in args.groups.split(",") if g.strip()])
        for profile in targets(load_network(), args.devices):
            print(f"===== {profile}")
            path = images.build_image(version, profile, chosen, dry_run=args.dry_run)
            if path:
                print(f"sysupgrade image: {path}")
    except (ValueError, openwrt_api.OpenWrtError, OSError) as e:
        print(f"Error: {e}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
