# SPDX-License-Identifier: AGPL-3.0-only

"""Server settings: data/settings.json.

Created with the defaults below when it doesn't exist, so every option is
visible there. Missing keys use the default; command line options of
server.py (--ip4, --ip6, --host/--port, --interval) win over the file.
Read when the server starts: restart it after editing.

    listen.ipv4 / listen.ipv6     where the GUI listens, "ADDR:PORT" / "[ADDR]:PORT"
    status_interval_s             seconds between reading the APs' status
    offline_retry_s               an AP that doesn't answer is tried again after this
    sessions.idle_hours           a login ends after this long without activity (0: never expires)
    sessions.max_days             ... and after this long in any case (0: no limit while in use; not with idle_hours 0)
    login.max_fails               wrong passwords from one address before it's locked out
    login.lock_seconds            how long that lock lasts
    login.min_password            shortest password allowed
    history.keep_days             client move history is kept this long
    beacon_requests.enabled       ask devices without 802.11k link measurement for beacon reports
    beacon_requests.interval_s    ... this often
    radio_info_cache_s            how long the Channels tab's radio info is reused
    firmware.keep_days            built firmware images are deleted when older than this (not the current build of a device)
    firmware.auto_apply           apply the settings to a flashed AP by itself once it's back
    firmware.setup_wait_s         ... once it has been up this long (its first boot finishing)
    firmware.setup_batch_s        ... waiting this long at most for other flashed APs almost ready
    firmware.setup_retry_s        ... trying a failed setup again after this
    firmware.setup_tries          ... this many times at most
    firmware.new_key_hours        a flashed AP's new SSH host key is accepted once within this long
    firmware.downloads_url        where the OpenWrt versions and device lists come from
    firmware.build_url            the build server (ASU) that builds the images
    ssh.use_system_keys           also log in to the APs with this PC's SSH keys (agent, ~/.ssh)
    apply.rollback_s              an AP the server can't reach for this long after an apply puts its
                                  previous settings back by itself (0: no rollback; network/rollback.py)

And "server_id", not a setting: this server's id (a UUID, made once; see
network/server_id.py). Not editable: saving and Reset to defaults keep it.
    discovery.enabled             find APs built here by multicast (mDNS) and follow adopted DHCP ones
    discovery.query_interval_s    ... searching this often (they also announce themselves)
"""
import copy
import ipaddress
import re

import paths
import server_id as server_id_mod     # network/server_id.py: this server's id, kept in this file
from data_format import SETTINGS, refuse_key
from problem import Problem

SETTINGS_PATH = paths.DATA_DIR / "settings.json"

DEFAULTS = {
    # this machine only, on IPv4 and IPv6 (::1 is skipped where the host has no IPv6)
    "listen": {"ipv4": ["127.0.0.1:8080"], "ipv6": ["[::1]:8080"]},
    "status_interval_s": 1.0,
    "offline_retry_s": 15,
    "sessions": {"idle_hours": 24, "max_days": 7},
    # trusted_proxies: reverse proxies (e.g. Caddy on 127.0.0.1) whose X-Forwarded-For names the
    # real client, so a lockout is per client and not for everyone behind the proxy
    "login": {"max_fails": 5, "lock_seconds": 60, "min_password": 8, "trusted_proxies": []},
    "history": {"keep_days": 90},
    "beacon_requests": {"enabled": True, "interval_s": 45},
    "radio_info_cache_s": 600,
    "firmware": {"keep_days": 1, "auto_apply": True,
                 # the automatic setup after a flash (server/auto_setup.py)
                 "setup_wait_s": 60, "setup_batch_s": 30, "setup_retry_s": 300, "setup_tries": 3,
                 # after a flash, its new SSH host key is accepted once within this (network/known_hosts.py)
                 "new_key_hours": 1,
                 # OpenWrt's servers (or a mirror / your own build server)
                 "downloads_url": "https://downloads.openwrt.org",
                 "build_url": "https://sysupgrade.openwrt.org"},
    "ssh": {"use_system_keys": False},
    # an apply that cuts an AP off is undone by the AP (network/rollback.py)
    "apply": {"rollback_s": 90},
    "discovery": {"enabled": True, "query_interval_s": 60},
}

_cache = None
_started = None     # the settings this run started with (what restart-only options still use)
URL_RE = re.compile(r"https?://[A-Za-z0-9.\-\[\]:]+(/[^\s]*)?")


def _merge(defaults, given, where="", strict=False):
    """defaults with the values from given; complain about wrong types
    (strict: also about unknown options)."""
    out = copy.deepcopy(defaults)
    for key, value in (given or {}).items():
        if key not in defaults:
            if strict:
                raise Problem("setting_unknown", f"unknown option {where}{key}", where=where, option=key)
            print(f"settings.json: unknown option {where}{key} (ignored)")
            continue
        want = defaults[key]
        if isinstance(want, dict):
            if not isinstance(value, dict):
                raise Problem("setting_object", f"settings.json: {where}{key} must be an object", where=where, option=key)
            out[key] = _merge(want, value, f"{where}{key}.", strict)
        elif isinstance(want, bool):
            if not isinstance(value, bool):
                raise Problem("setting_bool", f"settings.json: {where}{key} must be true or false", where=where, option=key)
            out[key] = value
        elif isinstance(want, (int, float)):
            if isinstance(value, bool) or not isinstance(value, (int, float)) or value < 0:
                raise Problem("setting_number", f"settings.json: {where}{key} must be a number >= 0", where=where, option=key)
            out[key] = value
        elif isinstance(want, list):
            if not isinstance(value, list) or not all(isinstance(v, str) for v in value):
                raise Problem("setting_strings", f"settings.json: {where}{key} must be a list of strings", where=where, option=key)
            out[key] = value
        else:
            out[key] = value
    return out


def load():
    """The settings (read once; created with the defaults if missing)."""
    global _cache, _started
    if _cache is not None:
        return _cache
    if not SETTINGS_PATH.exists():
        SETTINGS.write(DEFAULTS, SETTINGS_PATH)
        print(f"created {SETTINGS_PATH} with the default settings")
    sid = server_id_mod.get()            # made (and saved here) the first time
    given = SETTINGS.read(SETTINGS_PATH)
    given.pop(server_id_mod.KEY, None)
    _cache = {**_merge(DEFAULTS, given), server_id_mod.KEY: sid}
    if _started is None:
        _started = copy.deepcopy(_cache)
    return _cache


def get(*keys):
    """get("sessions", "idle_hours") -> value."""
    value = load()
    for k in keys:
        value = value[k]
    return value


# limits checked when settings are saved from the GUI: (min, max)
LIMITS = {
    "status_interval_s": (0.2, 3600),
    "offline_retry_s": (1, 3600),
    "sessions.idle_hours": (0, 8760),        # 0 = no idle limit
    "sessions.max_days": (0, 3650),          # 0 = no limit while in use
    "login.max_fails": (1, 1000),
    "login.lock_seconds": (0, 86400),
    "login.min_password": (6, 128),
    "history.keep_days": (1, 3650),
    "beacon_requests.interval_s": (10, 86400),
    "radio_info_cache_s": (0, 86400),
    "firmware.keep_days": (0.04, 3650),
    "firmware.setup_wait_s": (0, 3600),
    "firmware.setup_batch_s": (0, 600),
    "firmware.setup_retry_s": (10, 86400),
    "firmware.setup_tries": (1, 100),
    "firmware.new_key_hours": (0.05, 168),
    "discovery.query_interval_s": (10, 3600),
    "apply.rollback_s": (0, 3600),           # 0 = no rollback
}
# what only takes effect after a restart of the server
RESTART_NEEDED = ("listen",)


def validate(given, check_listen=None):
    """Check new settings; returns the full settings. check_listen(listen):
    the way in that listens checks its "listen" section (raises ValueError)."""
    if not isinstance(given, dict):
        raise Problem("settings_not_object", "settings must be an object")
    refuse_key(given, "settings.json")        # the file's format version: never sent to be saved
    # the server's id isn't a setting: whatever is sent for it, it stays as it is (save())
    given = {k: v for k, v in given.items() if k != server_id_mod.KEY}
    new = _merge(DEFAULTS, given, strict=True)
    for path, (lo, hi) in LIMITS.items():
        value = new
        for k in path.split("."):
            value = value[k]
        if not lo <= value <= hi:
            raise Problem("setting_range", f"{path} must be between {lo} and {hi} (it is {value})", option=path, lo=lo, hi=hi, value=value)
    if 0 < new["sessions"]["idle_hours"] < 0.1:
        raise Problem("idle_hours_invalid", "sessions.idle_hours must be 0 (never) or at least 0.1 (6 minutes)")
    if 0 < new["sessions"]["max_days"] < 0.1:
        raise Problem("max_days_invalid", "sessions.max_days must be 0 (no limit) or at least 0.1 (2.4 hours)")
    if 0 < new["apply"]["rollback_s"] < 30:
        raise Problem("rollback_s_invalid", "apply.rollback_s must be 0 (no rollback) or at least 30 seconds "
                      "(the APs' network restarts take that long)")
    for k in ("login.max_fails", "login.lock_seconds", "login.min_password", "history.keep_days",
              "firmware.setup_tries", "apply.rollback_s"):
        a, b = k.split(".")
        if new[a][b] != int(new[a][b]):
            raise Problem("setting_whole", f"{k} must be a whole number", option=k)
    proxies = []
    for value in new["login"]["trusted_proxies"]:
        try:
            proxies.append(str(ipaddress.ip_address(value.strip())))
        except ValueError:
            raise Problem("trusted_proxy_invalid", f"login.trusted_proxies: {value!r} is not an IP address (e.g. 127.0.0.1)", value=value) from None
    new["login"]["trusted_proxies"] = proxies
    for key in ("downloads_url", "build_url"):
        url = new["firmware"][key]
        if not isinstance(url, str) or not URL_RE.fullmatch(url.strip()):
            raise Problem("setting_url", f"firmware.{key} must be an http(s) address, e.g. {DEFAULTS['firmware'][key]}", option=key, example=DEFAULTS['firmware'][key])
        new["firmware"][key] = url.strip().rstrip("/")
    if check_listen:
        check_listen(new["listen"])
    return new


def save(new):
    """Write data/settings.json and use the new values from now on (the
    server's id is kept: it isn't a setting)."""
    global _cache
    new = {**new, server_id_mod.KEY: server_id_mod.get()}
    SETTINGS.write(new, SETTINGS_PATH)
    old, _cache = _cache, new
    return [k for k in RESTART_NEEDED if _value(old, k) != _value(new, k)]


def running():
    """{option: value} the running server uses for the restart-only options."""
    load()
    return {k: _value(_started, k) for k in RESTART_NEEDED}


def restart_pending():
    """The restart-only options saved since the server started: they aren't in use
    until a restart."""
    load()
    return [k for k in RESTART_NEEDED if _value(_started, k) != _value(_cache, k)]


def _value(conf, path):
    for k in path.split("."):
        conf = (conf or {}).get(k)
    return conf
