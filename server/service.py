# SPDX-License-Identifier: AGPL-3.0-only

"""Everything the server can do, for any way in (the web interface in
web-ui/web.py now; others, like a unix socket, later).

One Server object holds the running parts (AP status, jobs, history,
automatic setup, beacon requests, logins) and has a plain method per
action. Each method checks the caller's permission (through auth), does the
work, and returns data, or raises:
    Forbidden    the user may not do this (.perms: what it needs)
    NotFound     no such AP / job / image ...
    Unavailable  an outside service didn't answer (OpenWrt's servers)
    LoginFailed  a login / setup was refused (.reason: "locked" too many
                 wrong passwords, "wrong" password / name, "closed" no setup now)
    ValueError   a bad request (the message says why)
    RuntimeError another job is running
A way in only turns its requests into these calls and the answers back
into its own form (JSON and HTTP codes for the web).

user: who asks: a user name, "" when login is off (--no-login and no users),
None when not logged in (only login / setup / me work then).
"""
import copy
import json
import os
import re
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor

import paramiko

import auth as auth_module
import backup
import changes
import firmware_api
import known_hosts
import paths
import pending
import rollback
import settings
import ssh_identity
import terminal
import tracker as tracker_module
import version
from auth import load_users
from channel_plan import plan_channels, radio_capabilities, result_to_json
from device_info import detect_radios, port_layout, port_links
from jobs import STEPS
from network_config import (apply_wifi_defaults, check_ap_types, check_shape, match_by, read_config, redact,
                            required_permissions, unredact, validate_config, write_config)
from runner import select_devices
from uci_util import run
import usteer
import openwrt_support
from vlans import fill_hosts
from wifi import wifi_sections
from problem import Busy, Problem
from status import offline_reason

COUNTRY_LINE = re.compile(r'^\s*\*?\s*([A-Z]{2}) "(.*)"\s*$', re.M)
COUNTRY_SCRIPT = ("iwinfo $(ubus call network.wireless status | jsonfilter -e '@[*].interfaces[0].ifname' "
                  "| head -1) countrylist 2>/dev/null")
VERSION_RE = re.compile(r"[0-9]+(\.[0-9]+)*(-rc[0-9]+)?|SNAPSHOT")


def _number(value, name, default, kind=int):
    """A number from a request (default when empty), or Problem "number_invalid"."""
    if value in (None, ""):
        return kind(default)
    try:
        return kind(value)
    except (TypeError, ValueError):
        raise Problem("number_invalid", f"{name}: not a number: {value!r}", name=name, value=value) from None


def _names(value, name):
    """A list of names from a request ([] when empty), or Problem "names_invalid"."""
    if value in (None, ""):
        return []
    if not isinstance(value, (list, tuple)) or not all(isinstance(v, str) for v in value):
        raise Problem("names_invalid", f"{name}: must be a list of names", name=name)
    return list(value)


class Forbidden(Exception):
    """Not allowed. code: "forbidden" (a permission is missing: params "perms"),
    "forbidden_one_of" (any one of them would do), or another (e.g. "login_needed")."""

    def __init__(self, perms, message=None, code="forbidden", **params):
        self.perms = sorted(perms) if not isinstance(perms, str) else [perms]
        many = len(self.perms) > 1
        super().__init__(message or f"you need the {', '.join(self.perms)} permission{'s' if many else ''} for this")
        self.code = code
        self.params = {"perms": ", ".join(self.perms), **params} if code in ("forbidden", "forbidden_one_of") else params


class NotFound(Exception):
    def __init__(self, message, code="not_found", **params):
        super().__init__(message)
        self.code, self.params = code, params


class Unavailable(Exception):
    def __init__(self, message, code="unavailable", **params):
        super().__init__(message)
        self.code, self.params = code, params


class LoginFailed(Exception):
    def __init__(self, reason, message, **params):
        self.reason = reason       # "locked", "wrong" or "closed"
        self.code = {"locked": "login_locked", "wrong": "login_wrong", "closed": "setup_closed"}.get(reason, reason)
        self.params = params
        super().__init__(message)


def _who(user):
    return user or "local user"


def _reexec():
    """Replace this process with a fresh run of the same command. Sockets and
    files aren't passed on (Python's default), so the new run can listen on
    the same addresses at once; the database commits are already on disk."""
    sys.stdout.flush()
    sys.stderr.flush()
    os.execv(sys.executable, [sys.executable, *sys.argv])


class Server:
    def __init__(self, auth, monitor, jobs, tracker, auto_setup=None, beacon=None, discovery=None):
        self.auth, self.monitor, self.jobs, self.tracker = auth, monitor, jobs, tracker
        self.auto_setup, self.beacon, self.discovery = auto_setup, beacon, discovery
        self._caps = {}                 # host -> (time, caps or None, error)
        self._caps_lock = threading.Lock()
        self._bands = {}                # host -> (time, [bands it has radios for])
        self._bands_lock = threading.Lock()
        self._countries = []            # [[code, name]] from `iwinfo countrylist`
        # shells on the APs (Devices > Terminal): each its own SSH connection
        self.terminals = terminal.Terminals(lambda host: self.monitor.manager.connect(host))

    # ---------- permissions ----------

    def can(self, user, perm):
        return self.auth.can(user, perm)

    def need(self, user, *perms):
        """Raise Forbidden unless the user has one of the permissions."""
        if not any(self.can(user, p) for p in perms):
            raise Forbidden(perms, f"you need the {' or '.join(perms)} permission for this",
                            code="forbidden" if len(perms) == 1 else "forbidden_one_of")

    def _ap(self, name, what="AP"):
        ap = next((a for a in read_config()["access-points"] if a["name"] == name), None)
        if not ap:
            raise Problem("device_unknown" if what == "device" else "ap_unknown",
                          f"unknown {what} {name!r}" + (" (save it first)" if what == "device" else ""), name=name)
        return ap

    # ---------- logins ----------

    def user_of(self, token):
        """Who a session token belongs to: a user, "" when login is off
        (--no-login and no users), None when not logged in."""
        return self.auth.user_of(token)

    def needs_setup(self):
        """No users yet: only creating the first admin is possible."""
        return self.auth.needs_setup()

    def login_on(self):
        """There are users (a login is needed)."""
        return self.auth.enabled()

    def session_seconds(self):
        """How long a session can last at most (for a login cookie's
        lifetime); with no limit (idle_hours 0): ten years."""
        most = self.auth.max_seconds()
        return int(most) if most is not None else 10 * 365 * 86400

    def access_summary(self):
        """How access stands, for the start message: {"users", "no_login"}."""
        return {"users": len(load_users()), "no_login": self.auth.no_login}

    def me(self, user):
        perms = sorted(auth_module.PERMISSIONS) if user == "" else \
            sorted(auth_module.permissions_of(user)) if user else []
        return {"login": self.auth.enabled(), "setup": self.auth.needs_setup(),
                "min_password": auth_module.min_password(), "user": user, "permissions": perms,
                "all_permissions": auth_module.PERMISSIONS,
                "preferences": auth_module.preferences_of(user)}

    def login(self, address, username, password, agent=""):
        """A session token, or LoginFailed ("locked" / "wrong"). agent: the
        browser or app logging in (shown in the sessions list)."""
        wait = self.auth.locked_for(address)
        if wait:
            raise LoginFailed("locked", f"too many wrong passwords, try again in {wait} s", seconds=wait)
        token = self.auth.login(address, username, password, agent)
        if not token:
            time.sleep(1)  # slow down guessing
            raise LoginFailed("wrong", "wrong username or password")
        return token

    def setup(self, address, username, password, agent=""):
        """First run: create the first user (an admin); returns its session token."""
        if not self.auth.needs_setup():
            raise LoginFailed("closed", "setup is closed: there are users already, log in instead")
        try:
            auth_module.first_admin(username, password)
        except PermissionError as e:
            raise LoginFailed("closed", str(e)) from None
        print(f"setup done: {username} is the first admin (from {address})", flush=True)
        return self.auth.start_session(username, address, agent)

    def setup_import(self, address, fileobj):
        """First run (no users yet): restore a backup instead of creating the
        first admin, then start again with it (its users log in). Like the
        setup itself, refused once there's any user."""
        if not self.auth.needs_setup():
            raise LoginFailed("closed", "setup is closed: there are users already, log in instead")
        files = backup.stage_import(fileobj)
        print(f"setup: backup restored from {address} ({len(files)} file(s))", flush=True)
        self._restart(f"the setup page ({address})")
        return {"files": files, "restarting": True}

    def logout(self, token):
        self.auth.logout(token)

    def change_password(self, user, token, current, new):
        if not user:
            raise Problem("login_off", "there is no login (no users yet)")
        if not auth_module.check_password(str(current or ""), load_users().get(user, {}).get("hash", "")):
            raise Problem("password_current_wrong", "the current password is wrong")
        auth_module.set_password(user, new)
        self.auth.refresh(token)          # stay logged in there

    def set_preference(self, user, name, value):
        """One of the user's own preferences, kept for a frontend (the web UI's
        "web-ui-language", ...): the server stores it, the frontend knows what it
        means. "" removes it."""
        if not user:
            raise Forbidden("login", "log in first", code="login_needed")
        auth_module.set_preference(user, name, value)

    # ---------- sessions (Profile, and the Users page for admins) ----------

    def sessions(self, user, token):
        """The user's own sessions; "current": the one asking. With login off
        (no users) there are none."""
        if user is None:
            raise Forbidden("login", "log in first", code="login_needed")
        here = auth_module.token_session_id(token)
        return {"sessions": [{**s, "current": s["id"] == here} for s in self.auth.session_list(user or None)]
                if user else []}

    def all_sessions(self, user, token):
        """Every user's sessions (admins)."""
        self.need(user, "admin")
        here = auth_module.token_session_id(token)
        return {"sessions": [{**s, "current": s["id"] == here} for s in self.auth.session_list()]}

    def end_session(self, user, token, session_id):
        """Log out one session: your own, or (admins) anyone's. Ending the
        one asking is logging out."""
        if not user:
            raise Forbidden("login", "log in first", code="login_needed")
        owner = self.auth.session_user(str(session_id or ""))
        if owner is None:
            raise NotFound("no such session (it may have ended already)", code="session_unknown")
        if owner != user:
            self.need(user, "admin")
        self.auth.end_session(str(session_id))
        print(f"session of {owner} ended by {_who(user)}", flush=True)
        return {"ended": True, "you": session_id == auth_module.token_session_id(token)}

    def end_other_sessions(self, user, token):
        """Log out everywhere else: every session of yours but this one."""
        if not user:
            raise Forbidden("login", "log in first", code="login_needed")
        n = self.auth.end_user_sessions(user, keep_token=token)
        if n:
            print(f"{_who(user)} ended their {n} other session(s)", flush=True)
        return {"ended": n}

    # ---------- about ----------

    def about(self, user):
        """Name, version, git commit, Python, copyright, license (any logged-in user)."""
        if user is None:
            raise Forbidden("login", "log in first", code="login_needed")
        return version.about()

    def project(self):
        """The name, license and the OpenWrt it's built for (anyone: the login page shows them)."""
        p = version.project()
        least, why = openwrt_support.minimum()
        return {"name": p["name"], "tagline": str(p["tagline"] or ""), "license": p["license"],
                "license_name": p["license_name"], "openwrt_min": least, "openwrt_min_why": why}

    # ---------- the manual (docs/) ----------

    DOC_TYPES = {".html": "text/html", ".js": "text/javascript", ".css": "text/css",
                 ".json": "application/json", ".md": "text/markdown",
                 ".svg": "image/svg+xml", ".png": "image/png"}

    def doc_file(self, rel):
        """A file of the documentation site (docs/: index.html, docs.js,
        docs.css, index.json, documentation/*.md, contributors/*.md, their
        images) -> (bytes, content type).
        Anyone may read it; nothing outside docs/, only those kinds of files."""
        root = paths.DOCS_DIR.resolve()
        path = (root / (rel or "index.html")).resolve()
        if root not in path.parents or path.suffix not in self.DOC_TYPES or not path.is_file():
            raise NotFound("no such page", code="doc_unknown")
        ctype = self.DOC_TYPES[path.suffix]
        return path.read_bytes(), ctype if ctype == "image/png" else ctype + "; charset=utf-8"

    def license_text(self):
        """The full license text (anyone: the AGPL is offered to every user)."""
        return version.license_text()

    # ---------- users ----------

    def users(self, user):
        self.need(user, "admin")
        return {"users": auth_module.list_users(), "permissions": auth_module.PERMISSIONS}

    def add_user(self, user, name, password, permissions):
        self.need(user, "admin")
        auth_module.add_user(name, password, permissions or [])

    def update_user(self, user, name, permissions=None, password=None):
        self.need(user, "admin")
        if permissions is not None:
            auth_module.set_permissions(name, permissions)
        if password:
            auth_module.set_password(name, password)

    def remove_user(self, user, name):
        self.need(user, "admin")
        if list(load_users()) == [name]:
            raise Problem("last_user", "that's the only user: without users the login is off and anyone "
                             "could set the server up again. Add another admin first")
        auth_module.remove_user(name)

    # ---------- network.json ----------

    def config(self, user):
        # every tab uses it, but a user without any permission sees nothing
        if not any(self.can(user, n) for n in auth_module.PERMISSIONS):
            raise Forbidden("any", "you have no permissions yet", code="no_permissions")
        cfg = self._edited()[1]            # with the pending changes: what the tabs edit
        return cfg if self.can(user, "wifi") else redact(cfg)

    def _edited(self):
        """(network.json, network.json with the pending changes on it, the
        pending file's data or None)."""
        current = read_config()
        data = pending.load()
        return current, fill_hosts(pending.merged(current, data)), data

    def save_config(self, user, new):
        """Save edits as pending changes (pending.py): hidden passwords put
        back, AP types checked, then only what this user may change. Apply
        writes them to network.json."""
        if not isinstance(new, dict):
            raise Problem("config_not_object", "the config must be a JSON object")
        check_shape(new)                   # before anything reads it
        fill_hosts(new)
        current, old, _ = self._edited()
        if self.discovery:
            self.discovery.keep_moves(new, current)     # an AP that moved (DHCP) since the page loaded
            fill_hosts(new)
        try:
            unredact(new, old)
            check_ap_types(new, old)
            need = required_permissions(old, new)
        except (TypeError, KeyError, AttributeError) as e:
            raise Problem("config_invalid", str(e), detail=str(e)) from None
        missing = {n for n in need if not self.can(user, n)}
        if missing:
            raise Forbidden(missing)
        try:
            validate_config(new)
            apply_wifi_defaults(new)
        except (TypeError, KeyError, AttributeError) as e:
            raise Problem("config_invalid", str(e), detail=str(e)) from None
        pending.store(current, new, _who(user))

    def _write_edits(self, data):
        """The pending changes (data: the pending file's) into network.json."""
        current = read_config()
        new = fill_hosts(pending.merged(current, data))
        write_config(new)
        changes.follow_names(current, new)     # renamed / removed APs: what was applied (and "flashed") follows
        if pending.load() == data:            # (not when edits were saved meanwhile: they stay pending)
            pending.clear()
        self.monitor.poke()

    def _affected(self, current, new, codes=None):
        """{AP name: {step: reason}}: the APs the pending changes change, with
        everything pending on them."""
        todo = changes.detect(new, list(STEPS), self.monitor.get(), codes=codes)
        before = {d["name"]: d for d in current["access-points"]}
        out = {}
        for d in new["access-points"]:
            steps = todo.get(d["name"])
            old = before.get(d["name"])
            if steps and (old is None or any(changes.fingerprint(s, d, new) != changes.fingerprint(s, old, current)
                                             for s in steps)):
                out[d["name"]] = steps
        if codes is not None:
            for n in [n for n in codes if n not in out]:
                del codes[n]
        return out

    def pending_edits(self, user):
        """The pending changes: what they change in network.json ("diff",
        pending.describe) and on which APs ("aps": {AP: {step: reason}})."""
        if not any(self.can(user, n) for n in auth_module.PERMISSIONS):
            raise Forbidden("any", "you have no permissions yet", code="no_permissions")
        current, new, data = self._edited()
        diff = pending.describe(current, new) if data else []
        if not diff:
            return {"pending": False, "diff": [], "aps": {}, "reasons": {}}
        reasons = {}
        aps = self._affected(current, new, reasons)
        return {"pending": True, "by": data.get("by"), "time": data.get("time"), "diff": diff,
                "aps": aps, "reasons": reasons}

    def revert_edit(self, user, key):
        """Undo one pending change (key: its "key" in pending_edits' "diff"):
        that place goes back to what network.json has; saved like any edit
        (permissions, and the config must still be valid without it)."""
        path = pending.path_from(key)
        if path is None:
            raise Problem("pending_key_invalid", "not a pending change")
        current, new, data = self._edited()
        if not data or not any(p == path for p, _, _ in pending.diff(pending._plain(current), pending._plain(new))):
            raise Problem("pending_change_gone", "that change isn't pending any more")
        self.save_config(user, pending.revert(current, new, path))

    def discard_edits(self, user):
        """Drop the pending changes (only someone who may make them all)."""
        current, new, data = self._edited()
        if not data:
            return
        missing = {n for n in required_permissions(current, new) if not self.can(user, n)}
        if missing:
            raise Forbidden(missing)
        pending.clear()

    # ---------- status and history ----------

    def status(self, user):
        self.need(user, "overview", "access-points", "reboot")   # the Devices tab shows status too
        return self.monitor.get()

    def refresh_status(self, user):
        self.need(user, "overview")
        return self.monitor.refresh(force=True)

    def history(self, user, hours=None, mac="", since=None, by=""):
        """Client moves of the last hours (default 24, at most 90 days)."""
        self.need(user, "history")
        hours = max(1, min(24 * 90, _number(hours, "hours", 24, float)))
        mac = (mac or "").strip()
        now = time.time()
        # since=TIME: only what happened from then on (the page adds it to what it has)
        since = max(_number(since, "since", 0, float), now - hours * 3600) if since else None
        moves = self.tracker.moves(hours, mac or None, since)
        moves = [m for m in moves if match_by(m, by or "")]
        names = {d["host"]: d["name"] for d in read_config()["access-points"]}
        for m in moves:
            for side in ("from", "to"):
                if m.get(side):
                    m[side]["name"] = names.get(m[side]["host"], m[side]["host"])
        trackers = [{"host": h, "name": names.get(h, h), **st} for h, st in sorted(self.tracker.state.items())]
        if since is not None:
            return {"moves": moves, "now": now, "trackers": trackers, "incremental": True}
        real = [m for m in moves if m["type"] == "move"]
        clients = {}
        for m in real:
            c = clients.setdefault(m["mac"], {"mac": m["mac"], "moves": 0, "usteer": 0, "ft": 0, "last": m["ts"]})
            c["moves"] += 1
            c["usteer"] += m["trigger"] == "usteer"
            c["ft"] += m["method"] == "ft"
        summary = {
            "moves": len(real),
            "usteer": sum(m["trigger"] == "usteer" for m in real),
            "client": sum(m["trigger"] == "client" for m in real),
            "ft": sum(m["method"] == "ft" for m in real),
            "full": sum(m["method"] == "full" for m in real),
            "ap": sum(m["kind"] == "ap" for m in real),
            "band": sum(m["kind"] == "band" for m in real),
            "ignored": sum(m["type"] == "request" for m in moves),
        }
        return {"moves": moves[:1000], "total": len(moves), "summary": summary, "now": now,
                "clients": sorted(clients.values(), key=lambda c: -c["moves"]), "trackers": trackers}

    # ---------- the APs ----------

    def radios(self, user, refresh=False):
        """Each AP's radio capabilities (cached) and the country list."""
        self.need(user, "channels")
        return {"devices": self._radio_caps(refresh), "countries": self._country_list()}

    def ap_bands(self, user):
        """The bands each AP has a radio for, for the Wi-Fi page's warning:
        {AP name: ["2_4G", "5G", ...], or None when not known (offline,
        never read)}. Read from the AP's wireless config (as apply does),
        cached like the radio info."""
        self.need(user, "wifi")
        devices = read_config()["access-points"]
        now, offline = time.time(), self._offline()

        def one(d):
            with self._bands_lock:
                cached = self._bands.get(d["host"])
            if cached and now - cached[0] < settings.get("radio_info_cache_s"):
                return d["name"], cached[1]
            if d["host"] in offline:
                return d["name"], cached[1] if cached else None     # last known
            try:
                info = detect_radios(self.monitor.manager.get_session(d["host"]))
            except Exception:
                return d["name"], cached[1] if cached else None
            bands = [b for b, key in (("2_4G", "RADIO_2_4G"), ("5G", "RADIO_5G"), ("6G", "RADIO_6G")) if info.get(key)]
            with self._bands_lock:
                self._bands[d["host"]] = (time.time(), bands)
            return d["name"], bands

        with ThreadPoolExecutor(max_workers=max(1, len(devices))) as pool:
            return dict(pool.map(one, devices))

    def _offline(self):
        """{host: its status entry (error, error_code, ...)} of the APs the
        status monitor found offline (not tried again here: each would wait
        for its connection to time out)."""
        return {s["host"]: s for s in self.monitor.get().get("devices", [])
                if not s.get("online")}

    def _radio_caps(self, refresh=False):
        """{device name: {"caps": {band: ...}} or {"error": ...}}, cached."""
        devices = read_config()["access-points"]
        now = time.time()
        offline = self._offline()

        def one(d):
            with self._caps_lock:
                cached = self._caps.get(d["host"])
            if cached and not refresh and now - cached[0] < settings.get("radio_info_cache_s") and cached[1] is not None:
                return d["name"], {"caps": cached[1], "age": round(now - cached[0])}
            if d["host"] in offline:
                s = offline[d["host"]]
                why = {"error": f"offline: {s.get('error') or 'offline'}", "error_code": s.get("error_code"),
                       "error_params": s.get("error_params") or {}}
                if cached and cached[1] is not None:         # last known
                    return d["name"], {"caps": cached[1], "age": round(now - cached[0]), **why}
                return d["name"], why
            try:
                caps = radio_capabilities(d, self.monitor.manager.get_session(d["host"]))
                with self._caps_lock:
                    self._caps[d["host"]] = (time.time(), caps, None)
                return d["name"], {"caps": caps, "age": 0}
            except Exception as e:
                text, _, code = offline_reason(e)
                why = {"error": str(e) or type(e).__name__, "error_code": code,
                       "error_params": {"detail": text} if code == "offline_other" else {}}
                if cached and cached[1] is not None:  # offline: last known
                    return d["name"], {"caps": cached[1], "age": round(now - cached[0]), **why}
                return d["name"], why

        with ThreadPoolExecutor(max_workers=max(1, len(devices))) as pool:
            return dict(pool.map(one, devices))

    def _country_list(self):
        """Country codes the APs know (read once from the first AP that answers)."""
        if not self._countries:
            offline = self._offline()
            for d in [d for d in read_config()["access-points"] if d["host"] not in offline]:
                try:
                    out = run(self.monitor.manager.get_session(d["host"]), COUNTRY_SCRIPT)
                except Exception:
                    continue
                found = [[c, n] for c, n in COUNTRY_LINE.findall(out)]
                if found:
                    self._countries = found
                    break
        return self._countries

    def _sessions(self, network):
        """SSH sessions to the reachable APs (offline ones are left out)."""
        sessions = {}
        for d in network["access-points"]:
            try:
                sessions[d["host"]] = self.monitor.manager.get_session(d["host"])
            except Exception:
                pass
        if not sessions:
            raise Problem("no_ap_reachable", "no AP reachable")
        return sessions

    def reboot(self, user, name):
        self.need(user, "reboot")
        device = self._ap(name, "device")
        if self.jobs.current and self.jobs.current.status == "running":
            raise Problem("apply_running", "an Apply job is running, wait for it to finish")
        try:
            ssh = self.monitor.manager.get_session(device["host"])
        except Exception as e:
            why, _, code = offline_reason(e)       # reason: an offline code, for the page
            raise Problem("ap_unreachable", f"can't reach {device['name']}: {why}", name=device["name"],
                          detail=why, reason=code) from None
        # in the background: the connection drops
        run(ssh, "(sleep 1; reboot) >/dev/null 2>&1 &")
        self.monitor.manager.close_session(device["host"])
        print(f"rebooting {device['name']} ({device['host']}) for {_who(user)}")
        self.monitor.poke()

    def device_ports(self, user, name):
        """An AP's ports, read from it now, for its custom port config (VLANs
        page): {"name", "switch", "device", "ports": [{"name", "role", "link",
        "speed"}]} (see device_info.port_layout)."""
        self.need(user, "vlans")
        ap = self._ap(name)
        try:
            ssh = self.monitor.manager.get_session(ap["host"])
            layout = port_layout(json.loads(run(ssh, "cat /etc/board.json")))
            port_links(ssh, layout)
        except (ValueError, KeyError) as e:
            raise Problem("ap_ports_unreadable", f"can't read the ports of {ap['name']}: {e}", name=ap["name"],
                          detail=str(e)) from None
        except Exception as e:
            why, _, code = offline_reason(e)
            raise Problem("ap_unreachable", f"can't reach {ap['name']}: {why}", name=ap["name"],
                          detail=why, reason=code) from None
        return {"name": ap["name"], **layout}

    def forget_host_key(self, user, name):
        # accepting a new host key: admins only (it could be an impostor)
        self.need(user, "admin")
        ap = self._ap(name)
        known_hosts.forget(ap["host"])
        self.monitor.manager.close_session(ap["host"])
        self.monitor._failed.pop(ap["host"], None)        # try it again right away
        self.monitor.poke()
        print(f"SSH host key of {ap['name']} ({ap['host']}) forgotten by {_who(user)}", flush=True)

    # Terminals: a shell on an AP (admins only, since it is root).

    def _terminal(self, user, term_id):
        self.need(user, "admin")
        try:
            return self.terminals.get(user, term_id)
        except terminal.NoTerminal:
            raise NotFound(f"no terminal {term_id!r} (it was closed)", "terminal_unknown") from None

    def terminal_open(self, user, name, cols=80, rows=24):
        """A shell on the AP -> {"id"}; read it with terminal_read."""
        self.need(user, "admin")
        ap = self._ap(name)
        if not ap.get("host"):
            raise Problem("ap_no_host", f"{name} has no address to connect to", name=name)
        try:
            t = self.terminals.open(user, ap["name"], ap["host"], cols, rows)
        except Problem:
            raise
        except Exception as e:
            why, _, code = offline_reason(e)
            raise Problem("ap_unreachable", f"can't reach {ap['name']}: {why}", name=ap["name"],
                          detail=why, reason=code) from None
        return {"id": t.id, "name": t.name, "host": t.host}

    def terminal_read(self, user, term_id, offset=0):
        """What the shell printed after offset (waits a while for something):
        {"data" (base64), "offset", "closed", "exit_status"}."""
        self._terminal(user, term_id)
        return self.terminals.read(user, term_id, offset)

    def terminal_write(self, user, term_id, data, binary=False):
        self._terminal(user, term_id)
        self.terminals.write(user, term_id, data, bool(binary))

    def terminal_resize(self, user, term_id, cols, rows):
        self._terminal(user, term_id)
        self.terminals.resize(user, term_id, cols, rows)

    def terminal_close(self, user, term_id):
        self._terminal(user, term_id)
        self.terminals.close(user, term_id)

    def detect(self, user, name=None, host=None):
        """The model / OpenWrt type of an AP (a saved one by name, or any by IP)."""
        self.need(user, "firmware", "access-points")
        ap = next((a for a in read_config()["access-points"] if a["name"] == name), None)
        host = ap["host"] if ap else host
        if not host:
            raise Problem("ap_unknown_detect", "unknown AP (save it first, or give its IP)")
        try:
            return firmware_api.detect(self.monitor.manager.get_session(host))
        except Exception as e:
            if isinstance(e, firmware_api.flasher.FlashError) and e.code:     # e.g. not OpenWrt
                raise Problem(e.code, f"can't read the AP's model: {e}", **e.params) from None
            raise Problem("ap_model_unreadable", f"can't read the AP's model: {e}", detail=e,
                          reason=offline_reason(e)[2]) from None

    def firewall_defaults(self, user):
        """The firewall of a new install (network/defaults.py: OpenWrt's own
        lan and wan zones, lan -> wan): {"firewall-zones", "firewall-forwardings"}."""
        self.need(user, "vlans")
        from defaults import DEFAULT_NETWORK
        return copy.deepcopy({k: DEFAULT_NETWORK[k] for k in ("firewall-zones", "firewall-forwardings")})

    def import_from_router(self, user, address, username="root", password=None, port=22, config=None):
        """Read the router (read only, network/router_import.py) and work out
        the VLANs, firewall zones and forwardings from it, onto config (the
        page's edits; None: network.json with the pending changes). Returns
        {"router": what it has, "suggested": config with it put in, "changes",
        "problems": what the suggested config still needs}. Saves nothing:
        the page puts "suggested" into its edits, saved like any edit."""
        self.need(user, "vlans")
        import router_import
        if config is None:
            config = self._edited()[1]
        elif not isinstance(config, dict):
            raise Problem("config_not_object", "the config must be a JSON object")
        check_shape(config)
        client = router_import.connect(address, port, username, password)
        try:
            found = router_import.parse(router_import.read(client))
        finally:
            client.close()
        print(f"network imported from the router at {address} for {_who(user)}: "
              f"{len(found['vlans'])} VLAN(s), {len(found['zones'])} zone(s)", flush=True)
        suggested, changes = router_import.merge(config, found)
        problems = []
        try:
            validate_config(copy.deepcopy(suggested))
        except Problem as e:
            problems = [{"error": str(p), "code": p.code, "params": p.params} for p in (e.items or [e])]
        except (TypeError, KeyError, AttributeError, ValueError) as e:
            problems = [{"error": str(e), "code": None, "params": {}}]
        return {"router": found, "suggested": suggested, "changes": changes, "problems": problems}

    def usteer_defaults(self, user):
        """usteer's default settings (in the code: network/usteer.py), on the control plane."""
        self.need(user, "roaming")
        return usteer.defaults(read_config())

    def plan_channels(self, user, samples=10, channels_2g="1,6,11", channels_5g="all", channels_6g="all",
                      keep_width=False, own_only=False, ignore_radar=False):
        self.need(user, "channels")
        samples = max(1, min(60, _number(samples, "samples", 10)))
        network = read_config()
        sessions = self._sessions(network)
        result = plan_channels(network, sessions, samples, 1.0,
                               [int(c) for c in str(channels_2g or "1,6,11").split(",") if c.strip().isdigit()],
                               keep_width=bool(keep_width), own_only=bool(own_only),
                               channels_5g=channels_5g or "all", channels_6g=channels_6g or "all",
                               ignore_radar=bool(ignore_radar))
        out = result_to_json(result, network, bool(keep_width))
        if not self.can(user, "wifi"):
            out["suggested"] = redact(out["suggested"])
        out["aps"] = len(sessions)
        out["missing"] = [d["name"] for d in network["access-points"] if d["host"] not in sessions]
        return out

    # ---------- discovery: new APs found by multicast, adopting them ----------

    def _discovery(self):
        if not self.discovery:
            raise Unavailable("discovery isn't running", code="discovery_off")
        return self.discovery

    def discovered(self, user):
        """APs found on the network that aren't managed yet, and what discovery did."""
        self.need(user, "access-points")
        if not self.discovery:
            return {"enabled": False, "listening": None, "pending": [], "events": [], "ignored": 0}
        return self.discovery.state()

    def discovery_scan(self, user):
        self.need(user, "access-points")
        self._discovery().scan()

    def adopt(self, user, address, name=None):
        """Manage a found AP: added to network.json, then set up by itself."""
        self.need(user, "access-points")
        try:
            ap = self._discovery().adopt(str(address or ""), name, _who(user))
        except KeyError:
            raise NotFound(f"no AP found at {address} (search again)", code="found_ap_gone", address=address) from None
        except (OSError, EOFError, paramiko.SSHException) as e:
            raise Problem("found_ap_unreachable", f"can't reach {address} to check it again: {e or type(e).__name__}", address=address, detail=e or type(e).__name__) from None
        return ap

    def ignore_discovered(self, user, address=None, reset=False):
        self.need(user, "access-points")
        if reset:
            return self._discovery().unignore_all()
        try:
            self._discovery().ignore(str(address or ""))
        except KeyError:
            raise NotFound(f"no AP found at {address}", code="found_ap_unknown", address=address) from None

    # ---------- applying ----------

    def pending_changes(self, user):
        self.need(user, "apply")
        reasons = {}
        todo = changes.detect(read_config(), list(STEPS), self.monitor.get(), codes=reasons)
        return {"changes": todo, "reasons": reasons, "plan": changes.plan(todo, list(STEPS)),
                "auto_setup": self.auto_setup.state() if self.auto_setup else []}

    def steps(self, user):
        self.need(user, "apply")
        current = self.jobs.current
        return {"steps": list(STEPS), "current_job": current.id if current else None}

    def apply(self, user, changed=False, steps=None, devices=None, skip_unreachable=None):
        """Start an apply job: what changed (changed=True), or these steps on
        these devices. Offline APs are skipped (they stay pending) unless
        skip_unreachable is False (None: the default, skip)."""
        self.need(user, "apply")
        skip = True if skip_unreachable is None else bool(skip_unreachable)
        steps, devices = _names(steps, "steps"), _names(devices, "devices")
        if changed:
            current, new, data = self._edited()
            if data and pending.describe(current, new):
                return self._apply_edits(current, new, data)
            todo = changes.detect(read_config(), list(STEPS), self.monitor.get())
            if not todo:
                raise Problem("nothing_changed", "nothing changed since the last apply")
            return self.jobs.start([], [], skip, groups=changes.plan(todo, list(STEPS))).to_dict()
        devices = devices or []
        network = read_config()
        select_devices(network, devices)  # unknown names -> error
        if any(s.startswith("wifi:") for s in steps):
            # some wifi networks only ("wifi:<network>"): their sections, one per band (wifi_partial)
            sections = {w["name"]: [f"wifi:{n}" for n, _ in wifi_sections(w)] for w in network["wifi-networks"]}
            unknown = [s[5:] for s in steps if s.startswith("wifi:") and s[5:] not in sections]
            if unknown:
                raise Problem("wifi_unknown", f"no wifi network {', '.join(unknown)}", wifi=", ".join(unknown))
            expanded = [x for s in steps for x in (sections[s[5:]] if s.startswith("wifi:") else [s])]
            return self.jobs.start([], [], skip, groups=[{"steps": expanded, "devices": devices}]).to_dict()
        return self.jobs.start(steps or [], devices, skip).to_dict()

    def _apply_edits(self, current, new, data):
        """Apply the pending changes: on the APs they change, all or nothing,
        then into network.json. Changes no AP uses are saved at once. Without
        the rollback (apply.rollback_s 0) they can't be undone on the APs:
        network.json is written first, then applied like before."""
        try:
            validate_config(copy.deepcopy(new))
        except (TypeError, KeyError, AttributeError) as e:
            raise Problem("config_invalid", str(e), detail=str(e)) from None
        aps = self._affected(current, new)
        if not aps or not rollback.seconds():
            if self.jobs.current and self.jobs.current.status == "running":
                raise Busy("job_running", "another job is still running")
            self._write_edits(data)
            if not aps:
                return {"id": None, "status": "ok", "saved": True}
            todo = changes.detect(read_config(), list(STEPS), self.monitor.get())
            return self.jobs.start([], [], True, groups=changes.plan(todo, list(STEPS))).to_dict()
        return self.jobs.start_commit(new, current, changes.plan(aps, list(STEPS)),
                                      lambda: self._write_edits(data)).to_dict()

    def job(self, user, job_id, offset=0):
        self.need(user, "apply", "firmware")
        job = self.jobs.get(_number(job_id, "job", 0))
        if not job:
            raise NotFound("no such job", code="job_unknown")
        return job.to_dict(_number(offset, "offset", 0))

    # ---------- firmware ----------

    def firmware(self, user, groups=()):
        self.need(user, "firmware")
        out = firmware_api.info(read_config()["access-points"], [g for g in groups if g])
        out["support"] = openwrt_support.info()          # the oldest OpenWrt HomeSDN works with
        job = self.jobs.current          # a running build/flash, so a reloaded page follows it again
        out["current_job"] = job.id if job and job.status == "running" and getattr(job, "task", None) else None
        return out

    def firmware_file(self, user, profile, build_id, file_name):
        """Path of a built image file to download."""
        self.need(user, "firmware")
        path = firmware_api.images.image_file(profile, build_id, file_name)
        if not path:
            raise NotFound("no such image (it may have been deleted)", code="image_unknown")
        return path

    def firmware_profiles(self, user, version=""):
        self.need(user, "firmware", "access-points")
        try:
            version = version or firmware_api.openwrt_api.versions()[0]
            return {"version": version, "profiles": firmware_api.profiles(version)}
        except firmware_api.openwrt_api.OpenWrtError as e:
            raise Unavailable(str(e), code=e.code or "openwrt_unreachable", **{"detail": str(e), **e.params}) from None

    def _version(self, version):
        if not version:
            try:
                version = firmware_api.openwrt_api.versions()[0]
            except firmware_api.openwrt_api.OpenWrtError as e:
                raise Unavailable(str(e), code=e.code or "openwrt_unreachable", **{"detail": str(e), **e.params}) from None
        version = str(version)
        if not VERSION_RE.fullmatch(version):
            raise Problem("version_invalid", f"not an OpenWrt version: {version!r}", version=version)
        if openwrt_support.is_snapshot(version):
            raise Problem("openwrt_snapshot", f"OpenWrt {version} is an unstable release, not supported: "
                          f"{openwrt_support.SNAPSHOT_WHY}", version=version)
        if openwrt_support.supported(version) is False:
            least, why = openwrt_support.minimum()
            raise Problem("openwrt_too_old", f"OpenWrt {version} is older than HomeSDN works with: "
                          f"{least} or newer" + (f" ({why})" if why else ""), version=version, min=least)
        return version

    def build(self, user, profiles, version=None, groups=()):
        self.need(user, "firmware")
        groups = _names(groups, "groups")          # required groups are added anyway
        profiles = _names(profiles, "profiles")
        version = self._version(version)
        profiles = [t for t in dict.fromkeys(profiles or []) if t]
        if not profiles:
            raise Problem("build_no_type", "no device type to build")
        return self.jobs.start_task(f"build {', '.join(profiles)}", profiles,
                                    firmware_api.build_task(version, profiles, groups),
                                    code="task_build", profiles=", ".join(profiles)).to_dict()

    def flash(self, user, name, version=None, groups=(), build=False):
        self.need(user, "firmware")
        groups = _names(groups, "groups")
        version = self._version(version)
        ap = self._ap(name)
        print(f"flashing {ap['name']} ({ap['host']}) for {_who(user)}", flush=True)
        return self.jobs.start_task(f"flash {ap['name']}", [ap["name"]],
                                    firmware_api.flash_task(self.monitor.manager, ap, version, groups,
                                                            bool(build)),
                                    code="task_flash", ap=ap["name"]).to_dict()

    def flash_all(self, user, confirm, version=None, groups=()):
        self.need(user, "firmware")
        groups = _names(groups, "groups")
        version = self._version(version)
        if confirm != "flash all":
            raise Problem("flash_all_confirm", 'type "flash all" to confirm')
        aps = read_config()["access-points"]
        print(f"flashing ALL APs for {_who(user)}", flush=True)
        return self.jobs.start_task("flash all APs", [a["name"] for a in aps],
                                    firmware_api.flash_all_task(self.monitor.manager, aps, version, groups),
                                    code="task_flash_all").to_dict()

    def save_packages(self, user, groups):
        self.need(user, "firmware")
        groups = firmware_api.image_packages.save_custom(groups)
        print(f"package groups edited by {_who(user)}", flush=True)
        return groups

    def reset_packages(self, user):
        self.need(user, "firmware")
        firmware_api.image_packages.reset_custom()
        print(f"package groups reset to the default by {_who(user)}", flush=True)

    # ---------- SSH keys ----------

    def ssh_keys(self, user):
        self.need(user, "firmware", "admin")
        return {"keys": firmware_api.ssh_keys.list_keys(), "can_edit": self.can(user, "admin")}

    def add_ssh_key(self, user, name, key):
        # a key gives root on every AP flashed afterwards: admins only
        self.need(user, "admin")
        name = firmware_api.ssh_keys.add_key(name, key)
        print(f"SSH key {name} added by {_who(user)}", flush=True)
        return name

    def delete_ssh_key(self, user, name):
        self.need(user, "admin")
        firmware_api.ssh_keys.delete_key(name)
        print(f"SSH key {name} deleted by {_who(user)}", flush=True)

    def install_server_key(self, user):
        """A job: put the server's own SSH key on every AP."""
        self.need(user, "admin")
        aps = read_config()["access-points"]
        manager = self.monitor.manager

        def install():
            ok = True
            for a in aps:
                try:
                    added = ssh_identity.install_on(manager.get_session(a["host"]))
                    print(f"{a['name']}: {'server key added' if added else 'server key already there'}")
                except Exception as e:
                    print(f"{a['name']}: Error: {e}")
                    ok = False
            return ok
        print(f"installing the server SSH key on the APs for {_who(user)}", flush=True)
        return self.jobs.start_task("install the server SSH key", [a["name"] for a in aps], install,
                                    code="task_install_key").to_dict()

    # ---------- backup and restore (data/ as a .tar.gz) ----------

    def export_data(self, user):
        """(file name, path of a temporary .tar.gz) of all of data/: the
        network, settings, users, SSH keys (the server's private one too),
        history, built firmware. The caller sends the file and deletes it."""
        self.need(user, "admin")
        name, path = backup.export_data()
        print(f"data exported by {_who(user)} ({path.stat().st_size // 1024} KiB)", flush=True)
        return name, path

    def import_data(self, user, fileobj):
        """Take an export (a file object): its files replace data/'s when the
        server starts again, which it then does by itself (after a running job,
        the import waits for a restart instead)."""
        self.need(user, "admin")
        files = backup.stage_import(fileobj)
        print(f"data import by {_who(user)}: {len(files)} file(s)", flush=True)
        try:
            self.restart(user)
        except RuntimeError as e:        # a job is running: it waits for a restart
            return {"files": files, "restarting": False, "why": str(e), "why_code": e.code, "why_params": e.params}
        return {"files": files, "restarting": True}

    # ---------- restarting the server ----------

    def restart(self, user):
        """Start the server again, in a moment (after the answer is sent): the
        process replaces itself with a fresh one, same program and options, so
        ./start, systemd and Docker all carry on. Its start applies a waiting
        import first. Not while a job runs (it would be cut off)."""
        self.need(user, "admin")
        return self._restart(_who(user))

    def _restart(self, who):
        job = self.jobs.current
        if job and job.status == "running":
            raise Busy("restart_during_job", "a job is running (apply, build or flash): restart when it's done")
        print(f"restarting the server for {who}...", flush=True)
        def restart():
            self.terminals.close_all()             # the APs see their shells end, not a dropped line
            _reexec()
        threading.Timer(0.5, restart).start()
        return {"restarting": True}

    # ---------- server settings ----------

    def settings(self, user):
        self.need(user, "admin")
        return {"settings": settings.load(), "defaults": settings.DEFAULTS,
                "limits": settings.LIMITS, "restart_needed": list(settings.RESTART_NEEDED),
                "restart_pending": settings.restart_pending(), "running": settings.running(),
                "server_key": {"public": ssh_identity.public_line(), "fingerprint": ssh_identity.fingerprint()},
                "import_pending": backup.pending()}

    def save_settings(self, user, new, check_listen=None):
        """Check, save and use new settings (most of them live). Returns
        what only changes after a restart. check_listen(listen): the way
        in that listens checks its addresses (the "listen" section)."""
        self.need(user, "admin")
        new = settings.validate(new, check_listen=check_listen)
        return self._use_settings(user, new)

    def reset_settings(self, user):
        self.need(user, "admin")
        return self._use_settings(user, settings.validate(settings.DEFAULTS))

    def _use_settings(self, user, new):
        restart = settings.save(new)
        self.monitor.interval = new["status_interval_s"]
        self.monitor.OFFLINE_RETRY = new["offline_retry_s"]
        tracker_module.KEEP_DAYS = new["history"]["keep_days"]
        if self.beacon:
            self.beacon.interval = new["beacon_requests"]["interval_s"]
            self.beacon.poke()            # turned on / a new interval: from now on
        print(f"server settings changed by {_who(user)}", flush=True)
        return restart
