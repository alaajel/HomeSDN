#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only

"""GUI logins: users with hashed passwords and permissions (data/users.json).

    python3 server/auth.py add NAME [PERMS]       add a user (asks for the password)
    python3 server/auth.py passwd NAME            change a password
    python3 server/auth.py perms NAME PERMS       set the permissions
    python3 server/auth.py remove NAME
    python3 server/auth.py list

PERMS is a comma separated list, e.g.  admin   or   overview,history,wifi
(none = can only log in, change their password and log out):

    admin          everything, including users and settings
    overview       see the Overview: APs, clients, status
    history        see the History: client moves between APs
    wifi           wifi networks: edit them and see their passwords
    access-points  add / remove / edit APs (name, IP, fixed BSSIDs)
    vlans          add / remove / edit VLANs and firewall zones
    channels       channels, width, power, country; the channel planner
    roaming        usteer settings (roaming, band steering)
    apply          push changes to the APs (Apply tab)
    reboot         reboot APs
    firmware       build images and flash APs (flashing wipes an AP)

Passwords are stored as scrypt hashes with a random salt per user, never in
plain text. users.json is only readable by you (mode 600) and is not in git.
When it has at least one user, the GUI asks for a login.
Sessions are saved in data/sessions.json, so a server restart doesn't log
anyone out. That file holds no usable tokens: only their SHA-256, and only a
fingerprint of the password hash (to end sessions when the password changes).
How long a login lasts is in data/settings.json (sessions.idle_hours, 0 =
never expires; sessions.max_days, 0 = no limit while in use); the lockout and password length too (login.*).
"""
import base64
import getpass
import hashlib
import hmac
import os
import re
import secrets
import sys
import threading
import time

import paths
import settings
from problem import Problem
from data_format import SESSIONS, USERS, DataVersionError

USERS_PATH = paths.DATA_DIR / "users.json"
SESSIONS_PATH = paths.DATA_DIR / "sessions.json"
SAVE_EVERY = 300            # s: save a session's new expiry and last use at most this often
# what's kept of a session in data/sessions.json
SESSION_FIELDS = ("user", "fp", "created", "expires", "last", "address", "agent")
SCRYPT = {"n": 2 ** 14, "r": 8, "p": 1}
NAME_RE = re.compile(r"[A-Za-z0-9_.-]{1,32}")
# a user's preferences: each frontend keeps its own, by names it picks
# ("web-ui-language"); the server stores them and doesn't know what they mean
PREFERENCE_NAME_RE = re.compile(r"[a-z][a-z0-9.-]{0,63}")
PREFERENCE_MAX_VALUE = 200       # characters
PREFERENCE_MAX_COUNT = 50

PERMISSIONS = {
    "admin": "everything, including users and settings",
    "overview": "see the Overview: APs, clients, status",
    "history": "see the History: client moves between APs",
    "wifi": "wifi networks: edit them and see their passwords",
    "access-points": "add / remove / edit APs (name, IP, fixed BSSIDs)",
    "vlans": "add / remove / edit VLANs (changing them restarts the network on the APs)",
    "channels": "channels, width, power, country; the channel planner",
    "roaming": "usteer settings (roaming, band steering)",
    "apply": "push changes to the APs",
    "reboot": "reboot APs",
    "firmware": "build images and flash APs (flashing wipes an AP)",
}

_users_lock = threading.RLock()   # re-entrant: first_admin holds it across add_user


def _b64(b):
    return base64.b64encode(b).decode()


def hash_password(password):
    salt = secrets.token_bytes(16)
    dk = hashlib.scrypt(password.encode(), salt=salt, dklen=32, **SCRYPT)
    return f"scrypt${SCRYPT['n']}${SCRYPT['r']}${SCRYPT['p']}${_b64(salt)}${_b64(dk)}"


def check_password(password, stored):
    try:
        kind, n, r, p, salt, dk = stored.split("$")
        if kind != "scrypt":
            return False
        want = base64.b64decode(dk)
        got = hashlib.scrypt(password.encode(), salt=base64.b64decode(salt), dklen=len(want),
                             n=int(n), r=int(r), p=int(p))
    except (ValueError, TypeError):
        return False
    return hmac.compare_digest(got, want)


# a hash to check against for unknown users, so a wrong name takes as long
# as a wrong password (doesn't tell which names exist)
_DUMMY = hash_password(secrets.token_hex(8))


def load_users():
    return USERS.read(USERS_PATH, missing={})


def save_users(users):
    USERS.write(users, USERS_PATH)
    os.chmod(USERS_PATH, 0o600)


# ---------- permissions ----------

def permissions_of(name):
    """The user's permissions (a set); "admin" means all of them."""
    perms = set(load_users().get(name, {}).get("permissions", []))
    return set(PERMISSIONS) if "admin" in perms else perms


def allowed(name, perm):
    """name "" = login is off (no users): everything is allowed."""
    if name == "":
        return True
    return perm in permissions_of(name)


def parse_permissions(value):
    """'wifi, apply' or a list -> sorted list; raises ValueError on unknown ones."""
    items = value if isinstance(value, list) else str(value or "").split(",")
    perms = sorted({str(p).strip() for p in items if str(p).strip()})
    unknown = [p for p in perms if p not in PERMISSIONS]
    if unknown:
        raise Problem("permission_unknown", f"unknown permission(s): {', '.join(unknown)} "
                         f"(choose from: {', '.join(PERMISSIONS)})", names=', '.join(unknown), choices=', '.join(PERMISSIONS))
    return ["admin"] if "admin" in perms else perms


# ---------- user management (used by the command line and the GUI) ----------

def min_password():
    return int(settings.get("login", "min_password"))


def _check_password_ok(password):
    if not isinstance(password, str) or len(password) < min_password():
        raise Problem("password_too_short", f"the password needs at least {min_password()} characters", min=min_password())


def _admins(users):
    return [n for n, u in users.items() if "admin" in u.get("permissions", [])]


def list_users():
    """[{"name", "permissions", "created"}] (no hashes)."""
    return [{"name": n, "permissions": u.get("permissions", []), "created": u.get("created")}
            for n, u in sorted(load_users().items())]


def preferences_of(name):
    """A user's preferences: {name: value}, as the frontends set them."""
    return dict(load_users().get(name, {}).get("preferences", {})) if name else {}


def set_preference(name, key, value):
    """Set one of a user's preferences ("" removes it). Only its form is
    checked: what it means is the frontend's (e.g. the web UI's
    "web-ui-language": "ar"); the server doesn't know which values exist."""
    key = str(key or "")
    if not PREFERENCE_NAME_RE.fullmatch(key):
        raise Problem("preference_name", f"preference name {key!r}: lower case letters, digits, . and - (up to 64)",
                      name=key)
    if not isinstance(value, str) or len(value) > PREFERENCE_MAX_VALUE or "\n" in value:
        raise Problem("preference_value", f"preference {key}: the value must be one line of text "
                      f"(up to {PREFERENCE_MAX_VALUE} characters)", name=key, max=PREFERENCE_MAX_VALUE)
    with _users_lock:
        users = load_users()
        if name not in users:
            raise Problem("user_unknown", f"no user {name}", name=name)
        prefs = users[name].setdefault("preferences", {})
        if value:
            if key not in prefs and len(prefs) >= PREFERENCE_MAX_COUNT:
                raise Problem("preference_count", f"at most {PREFERENCE_MAX_COUNT} preferences per user",
                              max=PREFERENCE_MAX_COUNT)
            prefs[key] = value
        else:
            prefs.pop(key, None)
        save_users(users)


def add_user(name, password, permissions=()):
    with _users_lock:
        users = load_users()
        if not isinstance(name, str) or not NAME_RE.fullmatch(name):
            raise Problem("user_name_invalid", "user names: letters, digits, . _ - (up to 32)")
        if name in users:
            raise Problem("user_exists", f"user {name} already exists", name=name)
        _check_password_ok(password)
        perms = parse_permissions(permissions)
        if not users and "admin" not in perms:
            raise Problem("first_user_admin", "the first user has to be an admin (or nobody could manage users)")
        users[name] = {"hash": hash_password(password), "permissions": perms, "created": int(time.time()),
                       "preferences": {}}
        save_users(users)


def first_admin(name, password):
    """The first-run setup: create an admin, but only while there are no users."""
    with _users_lock:   # check and create in one go: two setups at once can't both win
        if load_users():
            raise PermissionError("setup is closed: there are users already")
        add_user(name, password, ["admin"])   # checks the name and password


def set_password(name, password):
    with _users_lock:
        users = load_users()
        if name not in users:
            raise Problem("user_unknown", f"no user {name}", name=name)
        _check_password_ok(password)
        users[name]["hash"] = hash_password(password)   # its open sessions end
        save_users(users)


def set_permissions(name, permissions):
    with _users_lock:
        users = load_users()
        if name not in users:
            raise Problem("user_unknown", f"no user {name}", name=name)
        perms = parse_permissions(permissions)
        if "admin" not in perms and _admins(users) == [name]:
            raise Problem("last_admin", f"{name} is the last admin: make someone else admin first", name=name)
        users[name]["permissions"] = perms
        save_users(users)


def remove_user(name):
    with _users_lock:
        users = load_users()
        if name not in users:
            raise Problem("user_unknown", f"no user {name}", name=name)
        if _admins(users) == [name] and len(users) > 1:
            raise Problem("last_admin", f"{name} is the last admin: make someone else admin first", name=name)
        del users[name]
        save_users(users)
        return bool(users)


def _token_id(token):
    return hashlib.sha256(token.encode()).hexdigest()


def session_id(key):
    """The id a session is shown and ended by: the start of its stored hash
    (the hash of the token, so it can't be turned back into a login)."""
    return key[:16]


def token_session_id(token):
    """The id of the session this token belongs to."""
    return session_id(_token_id(token)) if token else None


def _hash_fp(stored):
    """A short fingerprint of a password hash (not the hash itself)."""
    return hashlib.sha256(str(stored).encode()).hexdigest()[:16]


class Auth:
    """Who may do what: checks logins, keeps sessions (thread safe, saved
    across restarts) and answers permission questions. The server makes one
    and gives it to every way in (the web interface now; others, like a
    unix socket, later), so they all follow the same rules.

    no_login: while there are no users, everything is open instead of
    asking for the first admin to be created (--no-login)."""

    def __init__(self, no_login=False):
        self.no_login = no_login
        self.lock = threading.Lock()
        # sha256(token) -> {"user", "fp", "created", "expires", "last", "address", "agent"}
        # (and, in memory only, "saved" / "saved_last": what's in the file)
        self.sessions = self._load()
        self.fails = {}      # address -> (count, first fail time)

    # ---------- access ----------

    def needs_setup(self):
        """No users yet (and not --no-login): only creating the first admin is possible."""
        return not self.no_login and not self.enabled()

    def user_of(self, token):
        """The user a session token belongs to: "" when login is off
        (--no-login and no users), None when not logged in / setup needed."""
        if not self.enabled():
            return "" if self.no_login else None
        return self.user(token)

    def can(self, user, perm):
        """user (from user_of) may do perm."""
        return user is not None and allowed(user, perm)

    # ---------- session storage ----------

    @staticmethod
    def idle_seconds():
        """How long a login lasts without activity; None: forever
        (idle_hours 0: a login only ends with a logout, a changed password or
        a removed user; max_days doesn't apply then)."""
        hours = float(settings.get("sessions", "idle_hours"))
        return hours * 3600 if hours > 0 else None

    @staticmethod
    def max_seconds():
        """How long a login can last at most, however much it's used; None: no
        limit (max_days 0: only the idle limit logs out; or idle_hours 0)."""
        if Auth.idle_seconds() is None:
            return None
        days = float(settings.get("sessions", "max_days"))
        return days * 86400 if days > 0 else None

    @staticmethod
    def _expires(now):
        idle = Auth.idle_seconds()
        return None if idle is None else now + idle

    @staticmethod
    def _alive(s, now):
        """A session isn't over: not idle too long, not too old (with no limits: always)."""
        most = Auth.max_seconds()
        return ((s.get("expires") is None or s["expires"] > now)
                and (most is None or now - s.get("created", 0) < most))

    def _load(self):
        try:
            data = SESSIONS.read(SESSIONS_PATH, missing={})
        except DataVersionError:
            raise
        except ValueError:
            return {}                       # not readable: everyone logs in again
        now = time.time()
        users = load_users()
        # drop expired ones, and ones of removed users or changed passwords
        return {k: {**s, "saved": s.get("expires") or 0, "saved_last": s.get("last") or 0} for k, s in data.items()
                if "expires" in s and self._alive(s, now)
                and s.get("fp") == _hash_fp(users.get(s.get("user"), {}).get("hash"))}

    def _save(self):
        """Write the sessions (call with self.lock held)."""
        now = time.time()
        keep = {k: {f: s.get(f) for f in SESSION_FIELDS}
                for k, s in self.sessions.items() if self._alive(s, now)}
        SESSIONS.write(keep, SESSIONS_PATH)
        os.chmod(SESSIONS_PATH, 0o600)
        for s in self.sessions.values():
            s["saved"], s["saved_last"] = s["expires"] or 0, s.get("last") or 0

    @staticmethod
    def enabled():
        return bool(load_users())

    def locked_for(self, address):
        """Seconds this address still has to wait, or 0."""
        with self.lock:
            count, since = self.fails.get(address, (0, 0))
            if count >= int(settings.get("login", "max_fails")):
                left = float(settings.get("login", "lock_seconds")) - (time.time() - since)
                if left > 0:
                    return int(left) + 1
                self.fails.pop(address, None)
        return 0

    def login(self, address, name, password, agent=""):
        """Returns a session token, or None. agent: the browser or app (its
        User-Agent), shown in the sessions list."""
        users = load_users()
        stored = users.get(name, {}).get("hash") if isinstance(name, str) else None
        ok = check_password(str(password or ""), stored or _DUMMY) and stored is not None
        with self.lock:
            if not ok:
                now = time.time()
                count, since = self.fails.get(address, (0, now))
                if now - since > max(60.0, float(settings.get("login", "lock_seconds"))):
                    count, since = 0, now     # old mistakes don't count any more
                self.fails[address] = (count + 1, since)
                # forget addresses that haven't failed for a day (the list can't grow forever)
                for a, (_, t) in list(self.fails.items()):
                    if now - t > 86400:
                        del self.fails[a]
                return None
            self.fails.pop(address, None)
        return self.start_session(name, address, agent)

    def start_session(self, name, address="", agent=""):
        """A new session token for name (after a login or the first-run setup)."""
        stored = load_users().get(name, {}).get("hash")
        token = secrets.token_urlsafe(32)
        now = time.time()
        with self.lock:
            self.sessions[_token_id(token)] = {"user": name, "fp": _hash_fp(stored), "created": now,
                                               "expires": self._expires(now), "last": now,
                                               "address": str(address or "")[:64], "agent": str(agent or "")[:200],
                                               "saved": 0, "saved_last": 0}
            self._save()
        return token

    def user(self, token):
        """The user of a valid session (and extend it), or None."""
        if not token:
            return None
        key = _token_id(token)
        now = time.time()
        with self.lock:
            s = self.sessions.get(key)
            if not s:
                return None
            if not self._alive(s, now):
                del self.sessions[key]       # idle too long, or too old
                self._save()
                return None
            was = s["expires"]
            s["expires"] = self._expires(now)
            s["last"] = now
            # save the new expiry and last use now and then (and when it starts or stops being forever)
            if ((s["expires"] is None) != (was is None) or (s["expires"] or 0) - s["saved"] > SAVE_EVERY
                    or now - s["saved_last"] > SAVE_EVERY):
                self._save()
            user, fp = s["user"], s["fp"]
        # a removed user or a changed password ends the session
        if _hash_fp(load_users().get(user, {}).get("hash")) != fp:
            self.logout(token)
            return None
        return user

    def logout(self, token):
        if not token:
            return
        with self.lock:
            if self.sessions.pop(_token_id(token), None):
                self._save()

    # ---------- session management ----------

    def session_list(self, user=None):
        """The live sessions ([{"id", "user", "created", "last", "expires",
        "address", "agent"}], newest use first), of one user or (None) all.
        "id" is a short part of the stored hash: it names a session, but
        can't be used to log in."""
        now = time.time()
        with self.lock:
            out = [{"id": session_id(k), "user": s["user"], "created": s.get("created"), "last": s.get("last"),
                    "expires": s.get("expires"), "address": s.get("address", ""), "agent": s.get("agent", "")}
                   for k, s in self.sessions.items()
                   if self._alive(s, now) and (user is None or s["user"] == user)]
        return sorted(out, key=lambda s: -(s["last"] or 0))

    def session_user(self, sid):
        """The user of the session with this id, or None."""
        with self.lock:
            return next((s["user"] for k, s in self.sessions.items() if session_id(k) == sid), None)

    def end_session(self, sid):
        """Log out the session with this id; True when there was one."""
        with self.lock:
            key = next((k for k in self.sessions if session_id(k) == sid), None)
            if key is None:
                return False
            del self.sessions[key]
            self._save()
        return True

    def end_user_sessions(self, user, keep_token=None):
        """Log out every session of a user but keep_token's; how many ended."""
        keep = _token_id(keep_token) if keep_token else None
        with self.lock:
            gone = [k for k, s in self.sessions.items() if s["user"] == user and k != keep]
            for k in gone:
                del self.sessions[k]
            if gone:
                self._save()
        return len(gone)

    def refresh(self, token):
        """After changing your own password: keep this session going."""
        with self.lock:
            s = self.sessions.get(_token_id(token or ""))
            if s:
                s["fp"] = _hash_fp(load_users().get(s["user"], {}).get("hash"))
                self._save()


def _ask_password():
    while True:
        pw = getpass.getpass("password: ")
        if len(pw) < min_password():
            print(f"use at least {min_password()} characters")
            continue
        if pw != getpass.getpass("again: "):
            print("they don't match, try again")
            continue
        return pw


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    cmds = {"add": (1, 2), "passwd": (1, 1), "perms": (2, 2), "remove": (1, 1), "list": (0, 0)}
    if not argv or argv[0] not in cmds or not cmds[argv[0]][0] <= len(argv) - 1 <= cmds[argv[0]][1]:
        print(__doc__)
        return 2
    cmd, args = argv[0], argv[1:]
    try:
        if cmd == "list":
            users = list_users()
            if not users:
                print("no users (the server has no login)")
            for u in users:
                print(f"{u['name']:<20} {', '.join(u['permissions']) or '(no permissions)'}")
        elif cmd == "add":
            perms = parse_permissions(args[1] if len(args) > 1 else ("admin" if not load_users() else ""))
            add_user(args[0], _ask_password(), perms)
            print(f"added {args[0]} ({', '.join(perms) or 'no permissions'}). "
                  "Restart is not needed: a login is needed from now on.")
        elif cmd == "passwd":
            if args[0] not in load_users():
                raise ValueError(f"no user {args[0]}")
            set_password(args[0], _ask_password())
            print(f"password of {args[0]} changed, its open sessions are logged out")
        elif cmd == "perms":
            set_permissions(args[0], args[1])
            print(f"{args[0]}: {', '.join(parse_permissions(args[1])) or 'no permissions'}")
        elif cmd == "remove":
            left = remove_user(args[0])
            print(f"removed {args[0]}" + ("" if left else ". No users left: the server has no login now."))
    except ValueError as e:
        print(f"error: {e}")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
