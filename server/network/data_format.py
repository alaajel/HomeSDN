# SPDX-License-Identifier: AGPL-3.0-only

"""The files in data/ and the format version of each.

Every JSON file in data/ has a "data_version" (the format of that file);
history.db has it as SQLite's user_version. This HomeSDN reads exactly the
versions in FILES: a file with another version (older, newer, or none) is
refused. Older files are converted by server/upgrade_data.py: the server
calls its upgrade() when it starts, before anything reads data/ (forward
only; a file from a newer HomeSDN stops the start). The command line
scripts only check, and say to convert.

Every read and write of these files goes through here (JsonFile.read /
.write), so the version is checked everywhere, also by the command line
scripts. "data_version" is the file's, not part of what's in it: read()
leaves it out and write() puts it in.

A new format: raise the file's version here, change its readers and
writers, and add the converter from the old version in
server/upgrade_data.py.
"""
import json
import os
import sqlite3
import tempfile
from pathlib import Path

from problem import Problem

KEY = "data_version"
DATA_DIR = Path(__file__).resolve().parents[2] / "data"     # server/network/ -> the repo
_RAISE = object()


class DataVersionError(ValueError):
    """A file in data/ isn't in the format this HomeSDN reads. files: their
    names, for the page (the message says what's wrong with each)."""

    def __init__(self, message, files=()):
        super().__init__(message)
        self.files = [str(f) for f in files]


def describe(path, found, wanted):
    """What's wrong with a file's version, and what to do."""
    if found is None:
        what = "has no data version (made by an older HomeSDN)"
    elif found > wanted:
        what = f"is data version {found}, newer than this HomeSDN reads ({wanted}): use a newer HomeSDN"
    else:
        what = f"is data version {found}, older than this HomeSDN reads ({wanted})"
    hint = "" if found is not None and found > wanted else \
        ": start the server (it converts data/), or run python3 server/upgrade_data.py"
    return f"{path} {what}{hint}"


class JsonFile:
    """One kind of JSON file in data/ (rel: its path in data/, or a pattern
    with * for several, like the build records). wrap: the key that holds
    the contents (for files whose contents are a mapping of names, so a name
    can't collide with "data_version"); None: the contents are the top-level
    object itself."""

    def __init__(self, rel, version, wrap=None, mode=0o644, indent=4):
        self.rel, self.version, self.wrap, self.mode, self.indent = rel, version, wrap, mode, indent

    def path(self, data_dir=None):
        return Path(data_dir or DATA_DIR) / self.rel

    def paths(self, data_dir=None):
        """The files of this kind that exist."""
        base = Path(data_dir or DATA_DIR)
        return sorted(base.glob(self.rel)) if "*" in self.rel else [p for p in [base / self.rel] if p.exists()]

    def version_of(self, path):
        """The data version a file says it has (None: it says none)."""
        with open(path) as f:
            raw = json.load(f)
        v = raw.get(KEY) if isinstance(raw, dict) else None
        return v if isinstance(v, int) and not isinstance(v, bool) else None

    def read(self, path=None, missing=_RAISE):
        """The contents (without "data_version"). missing: returned when the
        file doesn't exist (else FileNotFoundError). Raises DataVersionError
        when its version isn't this one, ValueError when it isn't valid."""
        path = Path(path or self.path())
        try:
            with open(path) as f:
                raw = json.load(f)
        except FileNotFoundError:
            if missing is _RAISE:
                raise
            return json.loads(json.dumps(missing))           # a fresh copy
        except ValueError as e:
            raise Problem("data_not_json", f"{path} is not valid JSON: {e}", file=Path(path).name, detail=e) from None
        if not isinstance(raw, dict):
            raise Problem("data_not_object", f"{path} must be a JSON object", file=Path(path).name)
        found = raw.get(KEY)
        if found != self.version or isinstance(found, bool):
            raise DataVersionError(describe(path, found if isinstance(found, int) else None, self.version))
        if self.wrap:
            body = raw.get(self.wrap)
            if not isinstance(body, dict):
                raise Problem("data_part_not_object", f"{path}: \"{self.wrap}\" must be an object",
                              file=Path(path).name, key=self.wrap)
            return body
        return {k: v for k, v in raw.items() if k != KEY}

    def write(self, body, path=None):
        """Write the contents with this version, atomically. A file that
        exists keeps its permissions; a new one gets this kind's."""
        path = Path(path or self.path())
        if self.wrap:
            raw = {KEY: self.version, self.wrap: body}
        else:
            raw = {KEY: self.version, **{k: v for k, v in body.items() if k != KEY}}
        write_json(path, raw, self.mode, self.indent)


def write_json(path, raw, mode=0o644, indent=4):
    """Write a JSON file atomically (a new file with this mode, an existing
    one keeps its own)."""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    try:
        mode = path.stat().st_mode & 0o777
    except FileNotFoundError:
        pass
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.", suffix=".tmp")
    try:
        with os.fdopen(fd, "w") as f:
            json.dump(raw, f, indent=indent, ensure_ascii=False)
            f.write("\n")
        os.chmod(tmp, mode)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


class SqliteFile:
    """An SQLite database in data/: its version is PRAGMA user_version."""

    def __init__(self, rel, version):
        self.rel, self.version = rel, version

    def path(self, data_dir=None):
        return Path(data_dir or DATA_DIR) / self.rel

    def paths(self, data_dir=None):
        p = self.path(data_dir)
        return [p] if p.exists() else []

    def version_of(self, path):
        db = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
        try:
            v = db.execute("PRAGMA user_version").fetchone()[0]
        finally:
            db.close()
        return v or None                    # 0: SQLite's default, so none set

    def check_open(self, db, path=None):
        """For the code that opens it: a new database gets this version, an
        existing one must have it. Call before creating tables."""
        tables = db.execute("SELECT count(*) FROM sqlite_master WHERE type = 'table'").fetchone()[0]
        if not tables:
            db.execute(f"PRAGMA user_version = {int(self.version)}")
            return
        found = db.execute("PRAGMA user_version").fetchone()[0] or None
        if found != self.version:
            raise DataVersionError(describe(path or self.path(), found, self.version))


# the files in data/ and the version of each that this HomeSDN reads
NETWORK = JsonFile("network.json", 6, mode=0o600)                    # the network (web UI, Apply) (2: firewall-forwardings, 3: owe-transition, 4: txpower auto / max, 5: an AP's own "ports", 6: an AP's "own-vlans")
PENDING = JsonFile("network.pending.json", 6, mode=0o600)            # saved edits not applied yet (pending.py) (2 to 6: as network.json)
SETTINGS = JsonFile("settings.json", 1)                              # the server's settings
USERS = JsonFile("users.json", 2, wrap="users", mode=0o600)           # logins, permissions (2: preferences)
SESSIONS = JsonFile("sessions.json", 2, wrap="sessions", mode=0o600, indent=1)   # who is logged in (2: address, app, last use)
APPLIED = JsonFile("applied.json", 2, wrap="aps", indent=2)          # what was applied to each AP (2: firewall its own step)
FLASHED = JsonFile("flashed.json", 1, wrap="aps", indent=2)          # each AP's last flash from here
EXPECT_NEW_KEY = JsonFile("ssh/known_hosts.expect-new.json", 1, wrap="hosts", indent=None)  # APs just flashed
PACKAGES = JsonFile("build-packages-AP.json", 1, wrap="groups")      # the package groups, when edited
BUILD = JsonFile("images/*/*/build.json", 1, indent=2)               # each built image's record
HISTORY = SqliteFile("history.db", 1)                                # client moves

FILES = (NETWORK, PENDING, SETTINGS, USERS, SESSIONS, APPLIED, FLASHED, EXPECT_NEW_KEY, PACKAGES, BUILD, HISTORY)


def check(data_dir=None):
    """[(path, version found or None, version wanted)] for every file in
    data/ that isn't in the version this HomeSDN reads; [] when all are (a
    file that doesn't exist yet is fine: it's made in the current one)."""
    out = []
    for kind in FILES:
        for path in kind.paths(data_dir):
            try:
                found = kind.version_of(path)
            except (OSError, ValueError, sqlite3.Error):
                continue                    # not readable: its reader says why
            if found != kind.version:
                out.append((path, found, kind.version))
    return out


def refuse_key(body, name):
    """Contents sent to be saved (the web UI, an API call) must not carry a
    data version: it's the file's, set when it's written, never changed by
    hand. Raises Problem (a ValueError)."""
    if isinstance(body, dict) and KEY in body:
        raise Problem("data_version_given", f'"{KEY}" is the version of {name}\'s format, not a setting: leave it out '
                         f"(HomeSDN writes it; a new format comes only with a new HomeSDN and "
                         f"server/upgrade_data.py)", key=KEY, file=name)


def problems(data_dir=None):
    """check() as messages."""
    return [describe(p, found, wanted) for p, found, wanted in check(data_dir)]
