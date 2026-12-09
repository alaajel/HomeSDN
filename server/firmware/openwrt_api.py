# SPDX-License-Identifier: AGPL-3.0-only

"""OpenWrt's download and build servers.

The same servers the OpenWrt Firmware Selector uses:
  - downloads.openwrt.org  versions and the list of supported devices
  - sysupgrade.openwrt.org builds an image with our packages and first-boot
                           script (the "ASU" build server)
Only the Python standard library is used.
"""
import hashlib
import json
import os
import time
import tomllib
import urllib.error
import urllib.request

import fw_paths
import progress
from data_format import SETTINGS as SETTINGS_FILE

# the defaults; data/settings.json (firmware.downloads_url / build_url, the
# Settings tab) can point elsewhere, e.g. a mirror or your own build server
DL = "https://downloads.openwrt.org"
ASU = "https://sysupgrade.openwrt.org"
SETTINGS = fw_paths.REPO / "data" / "settings.json"


def servers():
    """(downloads server, build server) in use: read each time, so a change
    in the Settings tab counts at once (also for the command line scripts)."""
    try:
        conf = SETTINGS_FILE.read(SETTINGS).get("firmware", {})
    except (OSError, ValueError, AttributeError):
        conf = {}
    def url(key, default):
        value = conf.get(key)
        return value.strip().rstrip("/") if isinstance(value, str) and value.strip() else default
    return url("downloads_url", DL), url("build_url", ASU)
def _client_name():
    """The project's name (server/project.toml) for the User-Agent / build request."""
    try:
        with open(fw_paths.SERVER_DIR / "project.toml", "rb") as f:
            return str(tomllib.load(f).get("name") or "HomeSDN")
    except (OSError, tomllib.TOMLDecodeError):
        return "HomeSDN"


USER_AGENT = _client_name()
CACHE_SECONDS = 3600
MAX_DEFAULTS = 40960      # the build server's limit for the first-boot script

_cache = {}               # url -> (time, data)


class OpenWrtError(Exception):
    """OpenWrt's servers didn't give what was needed. code, params: for the
    page to say it in the user's language (None: only the message)."""

    def __init__(self, message, code=None, **params):
        super().__init__(message)
        self.code, self.params = code, {k: v if isinstance(v, (int, float)) else str(v) for k, v in params.items()}


def _request(url, data=None, method=None, timeout=60):
    headers = {"User-Agent": USER_AGENT}
    if data is not None:
        data = json.dumps(data).encode()
        headers["Content-Type"] = "application/json"
    return urllib.request.Request(url, data=data, headers=headers, method=method)


def get_json(url, cache=True, timeout=60):
    now = time.time()
    if cache and url in _cache and now - _cache[url][0] < CACHE_SECONDS:
        return _cache[url][1]
    try:
        with urllib.request.urlopen(_request(url), timeout=timeout) as r:
            data = json.load(r)
    except urllib.error.HTTPError as e:
        raise OpenWrtError(f"{url}: HTTP {e.code}", "openwrt_http", url=url, status=e.code) from None
    except (urllib.error.URLError, OSError, ValueError) as e:
        raise OpenWrtError(f"could not read {url}: {e}", "openwrt_unreadable", url=url, detail=e) from None
    _cache[url] = (now, data)
    return data


# ---------- versions and devices ----------

def versions():
    """(stable version, [recent versions without release candidates..., "SNAPSHOT"])."""
    dl, _ = servers()
    data = get_json(f"{dl}/.versions.json")
    recent = [v for v in data.get("versions_list", []) if "rc" not in v][:8]
    return data["stable_version"], recent + ["SNAPSHOT"]


def overview(version):
    dl, _ = servers()
    url = f"{dl}/snapshots/.overview.json" if version == "SNAPSHOT" else f"{dl}/releases/{version}/.overview.json"
    try:
        return get_json(url)
    except OpenWrtError as e:
        raise OpenWrtError(f"OpenWrt {version} not found ({e})", "openwrt_version_unknown", version=version,
                           detail=e) from None


def _title(t):
    if t.get("title"):
        return t["title"]
    return " ".join(x for x in (t.get("vendor"), t.get("model"), t.get("variant")) if x)


def profiles(version):
    """[{"id", "target", "title"}] for every device of that version."""
    out = []
    for p in overview(version).get("profiles", []):
        titles = [_title(t) for t in p.get("titles", [])] or [p["id"]]
        out.append({"id": p["id"], "target": p["target"], "title": " / ".join(titles)})
    return sorted(out, key=lambda p: p["title"].lower())


def find_profile(version, profile_id):
    return next((p for p in profiles(version) if p["id"] == profile_id), None)


def profile_for_board(board_name):
    """A router's /tmp/sysinfo/board_name -> OpenWrt profile id
    (tplink,archer-c6-v2 -> tplink_archer-c6-v2)."""
    return board_name.strip().replace(",", "_")


def search(version, words):
    """Devices whose name or id contains all the words."""
    words = [w.lower() for w in words.split()]
    return [p for p in profiles(version)
            if all(w in f"{p['title']} {p['id']}".lower() for w in words)]


# ---------- building ----------

def build(version, profile_id, packages, defaults, log=print, poll=5):
    """Ask the build server for an image. Returns its answer (with "images")."""
    profile = find_profile(version, profile_id)
    if not profile:
        raise OpenWrtError(f"{profile_id} is not a device of OpenWrt {version}")
    if len(defaults.encode()) > MAX_DEFAULTS:
        raise OpenWrtError(f"first-boot script is {len(defaults.encode())} bytes, the build server allows {MAX_DEFAULTS}")
    body = {"version": version, "target": profile["target"], "profile": profile_id,
            "packages": packages, "diff_packages": False, "defaults": defaults,
            "client": USER_AGENT}
    _, asu = servers()
    log(f"sending build request to {asu}: {profile['title']} ({profile_id}), OpenWrt {version}")
    progress.report(f"{profile_id}: sending the build request", code="progress_build_request", profile=profile_id)
    code, resp = _call("POST", f"{asu}/api/v1/build", body)
    last, last_log, start = None, 0, time.time()
    while code == 202:                          # queued / building (usually 1-5 minutes)
        status = resp.get("detail", "building")
        if status == "started":
            status = "building"
        # for the page: building, in the queue, or the build server's own word for it
        coded = ({"code": "progress_build_queued", "position": resp["queue_position"]} if resp.get("queue_position")
                 else {"code": "progress_building"} if status == "building"
                 else {"code": "progress_build_server", "status": status})
        if resp.get("queue_position"):
            status += f" (queue position {resp['queue_position']})"
        took = _took(time.time() - start)
        # a line when the status changes, and every 30 s anyway (so it doesn't look stuck)
        if status != last or time.time() - last_log >= 30:
            log(f"  {status} ({took})" if status == last else f"  {status}")
            last, last_log = status, time.time()
        progress.report(f"{profile_id}: build server: {status} ({took})", profile=profile_id, took=took, **coded)
        req_hash = resp.get("request_hash")
        if not req_hash:
            raise OpenWrtError("the build server gave no request hash")
        time.sleep(poll)
        code, resp = _call("GET", f"{asu}/api/v1/build/{req_hash}")
    if code != 200:
        detail = resp.get("detail") if isinstance(resp, dict) else resp
        stderr = resp.get("stderr", "") if isinstance(resp, dict) else ""
        raise OpenWrtError(f"build failed (HTTP {code}): {detail}\n{stderr}".strip())
    log(f"build done ({_took(time.time() - start)})")
    return resp


def _took(seconds):
    s = int(seconds)
    return f"{s // 60} min {s % 60:02d} s" if s >= 60 else f"{s} s"


def _call(method, url, body=None):
    try:
        with urllib.request.urlopen(_request(url, body, method), timeout=120) as r:
            return r.status, json.load(r)
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.load(e)
        except ValueError:
            return e.code, {"detail": e.reason}
    except (urllib.error.URLError, OSError) as e:
        raise OpenWrtError(f"could not reach the build server {url.split('/api/')[0]}: {e}") from None


def download(resp, out_dir, log=print):
    """Download the built images into out_dir, checking their sha256."""
    os.makedirs(out_dir, exist_ok=True)
    _, asu = servers()
    bin_dir = resp.get("bin_dir") or resp.get("request_hash")
    files = []
    todo = resp.get("images", [])
    for n, img in enumerate(todo):
        name = str(img.get("name") or "")
        # a plain file name only: the build server's answer must not write outside out_dir
        if not name or name != os.path.basename(name) or name in (".", "..") or name.startswith("."):
            raise OpenWrtError(f"the build server gave an odd file name: {name!r}")
        path = os.path.join(out_dir, name)
        url = f"{asu}/store/{bin_dir}/{name}"
        try:
            with urllib.request.urlopen(_request(url), timeout=300) as r, open(path + ".part", "wb") as f:
                h = hashlib.sha256()
                size, got = int(r.headers.get("Content-Length") or 0), 0
                for chunk in iter(lambda: r.read(1 << 16), b""):
                    f.write(chunk)
                    h.update(chunk)
                    got += len(chunk)
                    progress.report(f"downloading {n + 1}/{len(todo)}: {name}",
                                    (n + (got / size if size else 0)) / len(todo),
                                    code="progress_downloading", n=n + 1, total=len(todo), file=name)
        except (urllib.error.URLError, OSError) as e:
            raise OpenWrtError(f"download failed: {name}: {e}") from None
        if img.get("sha256") and h.hexdigest() != img["sha256"]:
            os.remove(path + ".part")
            raise OpenWrtError(f"checksum mismatch: {name}")
        os.replace(path + ".part", path)
        log(f"  [{img.get('type', '?')}] {path}")
        files.append(path)
    return files
