# SPDX-License-Identifier: AGPL-3.0-only

"""Firmware for the server: uses the firmware/ modules (the same code as
server/firmware/build.py and server/firmware/flash.py)."""
import os
import threading
import time

import paths  # noqa: F401  (firmware/ and network/ on sys.path)
import flasher
import image_packages
import images
import openwrt_api
import progress
import ssh_identity
import ssh_keys


def _mismatch(img, want):
    """Why an image is outdated: "mismatch" (in words) and "mismatch_codes"."""
    reasons = images.mismatch_coded(img, want) if want else []
    return {"mismatch": [t for t, _ in reasons], "mismatch_codes": [c for _, c in reasons]}


def info(access_points, groups=()):
    """Versions, package groups, built images (and whether each matches what
    would be built now with these groups), and each AP's type."""
    server = ssh_identity.public_line()
    out = {"groups": image_packages.read_info(), "keep_days": settings_keep_days(), "groups_custom": image_packages.is_custom(),
           "error": None, "ssh_keys": ssh_keys.list_keys(),
           "server_key": {"type": server.split()[0], "comment": server.split()[2] if len(server.split()) > 2 else "",
                          "fingerprint": ssh_identity.fingerprint()} if server else None}
    try:
        out["stable"], out["versions"] = openwrt_api.versions()
    except openwrt_api.OpenWrtError as e:
        out["stable"], out["versions"], out["error"] = None, [], str(e)
        out["error_code"], out["error_params"] = e.code or "openwrt_unreachable", {"detail": str(e), **e.params}
    try:
        want = images.wanted(groups)
    except Exception as e:          # e.g. no SSH keys, unknown group
        want, out["want_error"] = None, str(e)
        out["want_error_code"], out["want_error_params"] = getattr(e, "code", None), getattr(e, "params", {})
    imgs = images.list_images()
    out["images"] = [{"id": i["id"], "version": i["version"], "profile": i["profile"], "built": i["built"],
                      "groups": i["groups"], "file": os.path.basename(i["sysupgrade"]) if i["sysupgrade"] else None,
                      "files": [{"name": f, "size": i["sizes"][f], "flash": f == os.path.basename(i["sysupgrade"] or ""),
                                 **i["types"].get(f, {})} for f in i["files"]],
                      "matches": bool(want) and images.matches(i, want),
                      "setup_id": i["setup_id"],
                      **_mismatch(i, want)}
                     for i in imgs]
    current = images.current_builds(imgs)
    for img, i in zip(out["images"], imgs):
        img["kept"] = i["dir"] in current       # never expires (until replaced or outdated)
    known = set()
    if out["stable"]:
        try:
            known = {p["id"] for p in openwrt_api.profiles(out["stable"])}
        except openwrt_api.OpenWrtError as e:
            out["error"] = str(e)
            out["error_code"], out["error_params"] = e.code or "openwrt_unreachable", {"detail": str(e), **e.params}
    done = flasher.flashed()
    out["access_points"] = [{"name": a["name"], "host": a["host"], "type": a.get("type") or "",
                             "type_ok": (a.get("type") in known) if known and a.get("type") else None,
                             "flashed": done.get(a["name"])}       # the last flash from here, if any
                            for a in access_points]
    return out


class ImageCleaner(threading.Thread):
    """Deletes built images older than settings firmware.keep_days (except
    the current build of each device and package groups), checked
    every 10 minutes; skipped while a job runs (it may be using an image)."""

    def __init__(self, jobs, keep_days):
        super().__init__(daemon=True)
        self.jobs, self.keep_days = jobs, keep_days

    def run(self):
        while True:
            job = self.jobs.current
            if not (job and job.status == "running"):
                try:
                    images.delete_old(self.keep_days() * 86400, log=lambda m: print(m, flush=True))
                except OSError as e:
                    print(f"cleaning old images: {e}", flush=True)
            time.sleep(600)


def settings_keep_days():
    import settings
    return settings.get("firmware", "keep_days")


def profiles(version):
    return openwrt_api.profiles(version)


def detect(ssh):
    profile, model = flasher.board_profile(ssh)
    return {"type": profile, "model": model}


def build_task(version, profile_ids, groups):
    """A job: build these device types."""
    def run():
        ok = True
        for n, p in enumerate(profile_ids):
            print(f"===== {p}")
            try:
                with progress.part(n / len(profile_ids), (n + 1) / len(profile_ids)):
                    path = images.build_image(version, p, groups)
                print(f"sysupgrade image: {path}")
            except (openwrt_api.OpenWrtError, ValueError, OSError) as e:
                print(f"Error: {e}")
                ok = False
        return ok
    return run


def flash_task(manager, ap, version, groups, build):
    """A job: (build and) flash one AP, wiping it."""
    def run():
        try:
            progress.report(f"{ap['name']}: connecting", code="progress_connecting", ap=ap["name"])
            ssh = manager.get_session(ap["host"])
            profile, _ = flasher.board_profile(ssh)
            if ap.get("type") and ap["type"] != profile:
                print(f"note: network.json says {ap['name']} is a {ap['type']}, the AP says {profile}")
            image = None if build else images.matching_sysupgrade(profile, version, groups)
            flash_part = (0, 1)
            if not image:
                print(f"no image of {profile} (OpenWrt {version}) with these packages and SSH keys yet: building one...")
                with progress.part(0, 0.6):              # build first: most of the time
                    image = images.build_image(version, profile, groups)
                flash_part = (0.6, 1)
            images.verify(image, images.wanted(groups))     # the last check: right file, current settings
            with progress.part(*flash_part):
                flasher.flash(ssh, ap["host"], image, expect_profile=profile, ap_name=ap["name"])
            return True
        except (flasher.FlashError, openwrt_api.OpenWrtError, ValueError, OSError) as e:
            print(f"Error: {e}")
            return False
        finally:
            manager.close_session(ap["host"])   # the AP is going away
    return run


def flash_all_task(manager, aps, version, groups):
    """A job: flash every AP, one after the other. Missing images are built
    first, once per device type."""
    def run():
        ok = True
        todo = [a for a in aps if a.get("type")]
        for a in aps:
            if not a.get("type"):
                print(f"skipping {a['name']}: no device type set (detect it first)")
                ok = False
        to_build = [p for p in dict.fromkeys(a["type"] for a in todo)
                     if not images.matching_sysupgrade(p, version, groups)]
        # the bar: a build counts like 3 flashes (it takes about that long)
        weights = [3] * len(to_build) + [1] * len(todo)
        total, done = sum(weights) or 1, 0
        for profile in to_build:
            try:
                print(f"===== building {profile} (OpenWrt {version})")
                with progress.part(done / total, (done + 3) / total):
                    images.build_image(version, profile, groups)
                done += 3
            except (openwrt_api.OpenWrtError, ValueError, OSError) as e:
                print(f"Error building {profile}: {e}")
                return False
        for n, a in enumerate(todo, 1):
            print(f"\n===== {n}/{len(todo)}: flashing {a['name']} ({a['host']})")
            with progress.part(done / total, (done + 1) / total):
                if not flash_task(manager, a, version, groups, build=False)():
                    ok = False
            done += 1
        print("\nall done: when the APs are back, use Apply changes to set them up" if ok
              else "\nfinished with errors (see above)")
        return ok
    return run
