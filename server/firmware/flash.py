#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only

"""Flash an AP with our image and wipe its settings (sysupgrade -n).

    python3 server/firmware/flash.py ap-office        newest image for its type built with the same
                                                    packages and SSH keys (built first if none)
    python3 server/firmware/flash.py ap-office -b     always build a fresh image first
    python3 server/firmware/flash.py ap-office -b -o logging -v 25.12.6
    python3 server/firmware/flash.py 192.168.0.2 -i data/images/.../...-sysupgrade.bin
    python3 server/firmware/flash.py ap-office -y     don't ask before flashing

The AP's model is read from the AP itself and must match the image. When it's
back, a running HomeSDN sets it up again by itself (setting firmware.auto_apply);
otherwise apply the settings to it (python3 server/network/apply.py ap-office,
or "Apply changes" in the GUI).
"""
import argparse
import sys

import fw_paths  # noqa: F401  (paths, and network/ on sys.path)
import flasher
import images
import openwrt_api
from runner import load_network
from ssh_manager import SSHSessionManager


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("ap", help="AP name (from network.json) or IP address")
    parser.add_argument("-b", "--build", action="store_true", help="build a fresh image first")
    parser.add_argument("-o", "--groups", default="none", help="package groups for the build (default: none)")
    parser.add_argument("-v", "--version", help="OpenWrt version for the build (default: current stable)")
    parser.add_argument("-i", "--image", help="flash this sysupgrade image")
    parser.add_argument("-y", "--yes", action="store_true", help="don't ask before flashing")
    args = parser.parse_args(argv)

    ap = next((a for a in load_network()["access-points"] if args.ap in (a["name"], a["host"])), None)
    host = ap["host"] if ap else args.ap
    manager = SSHSessionManager(timeout=10)
    try:
        ssh = manager.get_session(host)
        profile, model = flasher.board_profile(ssh)
        if ap and ap.get("type") and ap["type"] != profile:
            print(f"note: network.json says {ap['name']} is a {ap['type']}, the AP says {profile}")
        image = args.image
        if not image:
            version = args.version or openwrt_api.versions()[0]
            groups = [] if args.groups == "none" else [g.strip() for g in args.groups.split(",") if g.strip()]
            if not args.build:
                image = images.matching_sysupgrade(profile, version, groups)
            if not image:
                print(f"no image of {profile} (OpenWrt {version}) with these packages and SSH keys yet: building one...")
                image = images.build_image(version, profile, groups)
            images.verify(image, images.wanted(groups))     # right file, current settings
        if not args.yes:
            a = input(f"Flash {host} ({model}) with {image} and WIPE all its settings? [y/N] ")
            if not a.lower().startswith("y"):
                print("Cancelled.")
                return 0
        flasher.flash(ssh, host, image, expect_profile=None if args.image else profile,
                      ap_name=ap["name"] if ap else None)
    except (flasher.FlashError, openwrt_api.OpenWrtError, ValueError, OSError) as e:
        print(f"Error: {e}", file=sys.stderr)
        return 1
    except EOFError:
        print("Cancelled.")
        return 0
    finally:
        manager.close_all()
    return 0


if __name__ == "__main__":
    sys.exit(main())
