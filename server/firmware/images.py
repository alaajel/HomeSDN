# SPDX-License-Identifier: AGPL-3.0-only

"""Built images: data/images/<profile id>/<build id>/, one folder per build.

The build id is the build server's request hash (the same request gives the
same id). Each build folder also has the first-boot script (ap-setup.sh) and
build.json (when, version, package groups and packages, SSH keys, sha256 of
each file). Builds are kept until they are older than settings
firmware.keep_days, except the current one of each device and package
groups (see current_builds): it's kept until a newer build replaces it or it
no longer matches what would be built now.
"""
import difflib
import hashlib
import os
import re
import shutil
import time

import fw_paths
from data_format import BUILD, DataVersionError
import first_boot
from problem import coded
import image_packages
import openwrt_api
import progress
import ssh_identity
import ssh_keys


IMAGE_SUFFIXES = (".bin", ".img", ".itb", ".gz")


def _version_key(v):
    if v == "SNAPSHOT":
        return (1, ())
    return (0, tuple(int(x) if x.isdigit() else -1 for x in re.split(r"[.-]", v)))


# what build.json must have (written by build_image)
RECORD_KEYS = ("version", "built", "files", "types", "sysupgrade", "groups", "packages", "defaults_sha256", "ssh_keys",
               "sha256", "setup_id")
ID_RE = re.compile(r"[A-Za-z0-9_-]{1,80}")


def build_dir(profile_id, build_id):
    return fw_paths.IMAGES_DIR / profile_id / build_id


def list_images():
    """[{"id", "version", "profile", "sysupgrade", "built", "groups", "files", ...}], newest first."""
    out = []
    root = fw_paths.IMAGES_DIR
    if not root.is_dir():
        return out
    for prof in root.iterdir():
        for pdir in (prof.iterdir() if prof.is_dir() else []):
            if not pdir.is_dir() or not ID_RE.fullmatch(pdir.name):
                continue
            try:
                meta = BUILD.read(pdir / "build.json")
            except DataVersionError:
                raise                       # never taken for an unfinished build (those are deleted)
            except (OSError, ValueError):
                continue                    # not a finished build (e.g. a download in progress)
            if not all(meta.get(k) is not None for k in RECORD_KEYS):
                continue
            files = [f for f in meta["files"] if (pdir / f).is_file()]
            sysup = meta["sysupgrade"] if meta["sysupgrade"] in files else None
            out.append({"id": pdir.name, "version": meta["version"], "profile": prof.name,
                        "files": files, "dir": str(pdir),
                        "sizes": {f: (pdir / f).stat().st_size for f in files},
                        "types": meta["types"],
                        "sysupgrade": str(pdir / sysup) if sysup else None,
                        "built": meta["built"], "groups": meta["groups"], "packages": meta["packages"],
                        "defaults_sha256": meta["defaults_sha256"], "ssh_keys": meta["ssh_keys"],
                        "sha256": meta["sha256"],
                        # the marker its APs get
                        "setup_id": meta["setup_id"]})
    out.sort(key=lambda i: (_version_key(i["version"]), i["built"]), reverse=True)
    return out


def image_file(profile_id, build_id, file_name):
    """Path of one file of a build (only its image files), or None."""
    for img in list_images():
        if img["id"] == build_id and img["profile"] == profile_id and file_name in img["files"]:
            path = (build_dir(profile_id, build_id) / file_name).resolve()
            if fw_paths.IMAGES_DIR.resolve() in path.parents and path.is_file():
                return path
    return None


def current_builds(imgs=None):
    """The dirs of the builds that never expire: for each device and set of
    package groups, the newest build that matches what would be built now
    with those groups (packages, SSH keys, first-boot script). A newer
    matching build replaces it; a settings change that it no longer matches
    ends it."""
    imgs = list_images() if imgs is None else imgs
    wants, keep = {}, {}
    for img in sorted(imgs, key=lambda i: i["built"], reverse=True):
        key = (img["profile"], tuple(sorted(img["groups"])))
        if key in keep:
            continue
        if key[1] not in wants:
            try:
                wants[key[1]] = wanted(key[1])
            except Exception:           # e.g. a group that no longer exists, no SSH keys
                wants[key[1]] = None
        if wants[key[1]] and matches(img, wants[key[1]]):
            keep[key] = img["dir"]
    return set(keep.values())


def delete_old(max_age_s, log=print):
    """Delete builds older than max_age_s seconds (by build time), except
    the current ones (current_builds), and folders that aren't a complete
    build (a download that broke off, or without a full build record) once
    they're an hour old. Returns how many were deleted."""
    now, n = time.time(), 0
    listed = {i["dir"] for i in list_images()}
    root = fw_paths.IMAGES_DIR
    for prof in (root.iterdir() if root.is_dir() else []):
        for d in (prof.iterdir() if prof.is_dir() else []):
            if str(d) not in listed and now - d.stat().st_mtime > 3600:
                shutil.rmtree(d, ignore_errors=True) if d.is_dir() else d.unlink()
                n += 1
                log(f"deleted {d.relative_to(root)}: not a complete build")
    imgs = list_images()
    old = [i for i in imgs if now - i["built"] > max_age_s]
    current = current_builds(imgs) if old else set()
    for img in old:
        built = img["built"]
        if img["dir"] in current:
            continue
        shutil.rmtree(img["dir"], ignore_errors=True)
        n += 1
        log(f"deleted the build {img['id']} of {img['profile']} (OpenWrt {img['version']}), "
            f"built {time.strftime('%Y-%m-%d %H:%M', time.localtime(built))}")
        try:
            (fw_paths.IMAGES_DIR / img["profile"]).rmdir()     # only when empty
        except OSError:
            pass
    return n


def _key_fingerprints(lines):
    return sorted(ssh_keys.parse(l)["fingerprint"] for l in lines)


def pick_sysupgrade(types):
    """The file to flash, by the type the build server gave it (not by its
    name): type "sysupgrade", squashfs preferred (that's what keeps settings
    on a separate overlay and allows a reset), or None."""
    cands = [n for n, t in types.items() if t["type"] == "sysupgrade"]
    cands.sort(key=lambda n: (types[n]["filesystem"] != "squashfs", n))
    return cands[0] if cands else None


MARKER = re.compile(r"^printf 'build=%s\\nsetup=%s\\n' '([^']*)' '([0-9a-f]{64})' > /etc/ap-setup$", re.M)


def marker_of(script):
    """(build id, setup id) a script writes to the AP's /etc/ap-setup
    (("", "") if none; the build id is "@BUILD_ID@" in a script made without one)."""
    m = MARKER.search(script or "")
    return (m.group(1), m.group(2)) if m else ("", "")


def wanted(groups=()):
    """What an image built now would contain: {"packages", "defaults_sha256",
    "ssh_keys" (fingerprints)}. The first-boot script covers the setup parts,
    the SSH keys (the user's and the server's) and everything else in it."""
    _, packages = image_packages.resolve(list(groups))
    defaults = first_boot.generate()
    _, keys = first_boot.ssh_keys()
    return {"packages": packages, "defaults_sha256": hashlib.sha256(defaults.encode()).hexdigest(),
            "ssh_keys": _key_fingerprints(keys), "defaults": defaults, "setup_id": marker_of(defaults)[1]}


def mismatch(img, want):
    """Why this image isn't what would be built now: a list of reasons
    (empty: it matches). Any difference at all counts."""
    return [text for text, _ in mismatch_coded(img, want)]


def mismatch_coded(img, want):
    """[(reason in English, {"code", "params"})]."""
    if not img.get("sysupgrade"):
        return [("no sysupgrade image", coded("image_no_sysupgrade"))]
    out = []
    have, need = set(img["packages"]), set(want["packages"])
    if have != need:
        if need - have:
            pk = " ".join(sorted(need - have))
            out.append((f"image lacks packages: {pk}", coded("image_lacks_packages", packages=pk)))
        if have - need:
            pk = " ".join(sorted(have - need))
            out.append((f"image has packages no longer wanted: {pk}", coded("image_extra_packages", packages=pk)))
    elif img["packages"] != want["packages"]:
        out.append(("package order differs", coded("image_package_order")))
    keys = False
    if img["ssh_keys"] != want["ssh_keys"]:
        keys = True
        server = ssh_identity.fingerprint()
        if server and server not in img["ssh_keys"]:
            out.append(("the server's SSH key is missing", coded("image_no_server_key")))
        else:
            out.append(("SSH keys differ", coded("image_ssh_keys")))
    if img.get("setup_id") != want["setup_id"] and not keys:
        text, why = _script_changes(img, want)
        out.append(("first-boot setup script differs" + text, why))
    return out


def _script_changes(img, want, most=3):
    """What changed in the first-boot script, from the build's saved copy
    (ap-setup.sh): ": CONTROL_VLAN 1 -> 3, ..." for the setting lines, else
    how many lines of setup code changed. -> (that text, {"code", "params"})."""
    try:
        old = (build_dir(img["profile"], img["id"]) / "ap-setup.sh").read_text()
    except (OSError, KeyError):
        return "", coded("image_script")
    new = want.get("defaults") or ""
    unmark = lambda text: MARKER.sub("(marker)", text)  # noqa: E731  (the ids differ per build)
    old, new = unmark(old), unmark(new)
    setting = re.compile(r"^([A-Z_]+)='([^']*)'", re.M)
    before, after = dict(setting.findall(old)), dict(setting.findall(new))
    values = [f"{k} {before.get(k, '(none)')} -> {after.get(k, '(none)')}"
              for k in dict.fromkeys([*before, *after]) if before.get(k) != after.get(k)]
    code = lambda text: [l.strip() for l in text.splitlines()  # noqa: E731
                         if l.strip() and not l.lstrip().startswith("#") and not setting.match(l)]
    lines = sum(1 for l in difflib.unified_diff(code(old), code(new), lineterm="", n=0)
                if l[:1] in "+-" and not l.startswith(("+++", "---")))
    settings = ", ".join(values[:most]) + (" ..." if len(values) > most else "") if values else ""
    parts = ([settings] if values else []) + ([f"{lines} lines of setup code"] if lines else [])
    why = (coded("image_script_settings_lines", settings=settings, lines=lines) if values and lines
           else coded("image_script_settings", settings=settings) if values
           else coded("image_script_lines", lines=lines) if lines else coded("image_script_comments"))
    return (f": {'; '.join(parts)}" if parts else " (comments only)"), why


def matches(img, want):
    return not mismatch(img, want)


def verify(path, want):
    """The last check before flashing one of our images: it must be the
    sysupgrade file of its build record, unchanged on disk (sha256), and
    that build must match what would be built now. Raises ValueError."""
    path = os.path.realpath(path)
    img = next((i for i in list_images() if i["sysupgrade"] and os.path.realpath(i["sysupgrade"]) == path), None)
    if not img:
        raise ValueError(f"{os.path.basename(path)} is not the image of a recorded build")
    reasons = mismatch(img, want)
    if reasons:
        raise ValueError(f"{os.path.basename(path)} doesn't match the current settings: {'; '.join(reasons)}")
    name = os.path.basename(path)
    if img["sha256"].get(name) != _sha256_file(path):
        raise ValueError(f"{name} changed on disk since it was built (sha256 differs)")
    first = build_dir(img["profile"], img["id"]) / "ap-setup.sh"
    server = ssh_identity.public_line()
    if server and (not first.exists() or server.split()[1] not in first.read_text()):
        raise ValueError(f"{name}: its first-boot script doesn't have the server's SSH key")


def _sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def matching_sysupgrade(profile_id, version, groups=()):
    """Newest sysupgrade image of this device and version that matches what
    would be built now (packages, SSH keys, setup) and is unchanged on disk,
    or None (then a new one has to be built)."""
    want = wanted(groups)
    for img in list_images():
        if img["profile"] == profile_id and img["version"] == version and matches(img, want):
            try:
                verify(img["sysupgrade"], want)
                return img["sysupgrade"]
            except ValueError:
                continue
    return None


def build_image(version, profile_id, groups=(), dry_run=False, log=print):
    """Build and download an image. Returns the sysupgrade image path
    (None for a dry run)."""
    names, packages = image_packages.resolve(list(groups))
    defaults = first_boot.generate(log=log, image={"version": version, "profile": profile_id, "packages": packages})
    our_id, setup = marker_of(defaults)
    _, key_lines = first_boot.ssh_keys()
    profile = openwrt_api.find_profile(version, profile_id)
    if not profile:
        raise openwrt_api.OpenWrtError(f"{profile_id} is not a device of OpenWrt {version}")
    log(f"device:   {profile['title']} ({profile_id}, {profile['target']})")
    log(f"version:  {version}")
    log(f"groups:   {' '.join(names)}")
    log(f"packages: {' '.join(packages)}")
    log(f"script:   {len(defaults.encode())} bytes")
    if dry_run:
        log("dry run, request not sent")
        return None
    # the bar: the build server's part can't be measured (queue, build), the download can
    with progress.part(0, 0.15):
        resp = openwrt_api.build(version, profile_id, packages, defaults, log=log)
        progress.report(f"{profile_id}: built", 1, code="progress_built", profile=profile_id)
    asu_id = str(resp.get("request_hash") or "")
    if not ID_RE.fullmatch(asu_id):
        raise openwrt_api.OpenWrtError(f"the build server gave an odd build id: {asu_id!r}")
    # our id (the one in the AP's /etc/ap-setup) names the folder
    build_id = our_id
    out = build_dir(profile_id, build_id)
    part = out.with_name(build_id + ".part")      # filled first, so a half download is never used
    shutil.rmtree(part, ignore_errors=True)
    log(f"build id: {build_id[:12]} (the AP's /etc/ap-setup gets it; build server: {asu_id[:12]}), downloading to {out}/")
    # the build server says what each file is: {"name", "type" (sysupgrade, factory,
    # kernel, ...), "filesystem" (squashfs, ext4, ...)}
    types = {i["name"]: {"type": i.get("type") or "", "filesystem": i.get("filesystem") or ""}
             for i in resp.get("images", [])}
    sysup = pick_sysupgrade(types)
    if not sysup:
        raise openwrt_api.OpenWrtError("the build has no sysupgrade image: "
                                       + ", ".join(f"{n} ({t['type']})" for n, t in types.items()))
    log(f"sysupgrade image: {sysup}")
    with progress.part(0.15, 1):
        files = openwrt_api.download(resp, str(part), log=log)
    (part / "ap-setup.sh").write_text(defaults)
    BUILD.write({
        "id": build_id, "asu_id": asu_id, "built": time.time(), "sysupgrade": sysup, "types": types, "version": version, "profile": profile_id, "target": profile["target"],
        "groups": names, "packages": packages, "files": [os.path.basename(f) for f in files],
        "defaults_sha256": hashlib.sha256(defaults.encode()).hexdigest(),
        "setup_id": setup,
        "ssh_keys": _key_fingerprints(key_lines),
        "sha256": {os.path.basename(f): _sha256_file(f) for f in files},
    }, part / "build.json")
    shutil.rmtree(out, ignore_errors=True)        # the same build id again: identical request, replace it
    os.replace(part, out)
    return str(out / sysup)
