#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only

"""Convert data/ to the formats this HomeSDN reads.

    python3 server/upgrade_data.py --check    what would be converted (changes nothing)
    python3 server/upgrade_data.py            convert (stop the server first)
    python3 server/upgrade_data.py --data DIR another data folder

The server never converts data/ itself: when a file isn't in the version it
reads (server/network/data_format.py), it stops and says to run this. Each
file goes through its converters one version at a time; the files as they
were are kept in data/upgrade-backups/<time>/ first. A file from a newer
HomeSDN can't be converted back: use that version (or restore a backup).

A new format: raise the file's version in data_format.py and add its
converter to CONVERTERS below, from the old version to the next.
"""
import argparse
import json
import shutil
import sqlite3
import sys
import time
from pathlib import Path

import paths  # noqa: F401  (network/ on sys.path)
import data_format as df


# ---------- the converters: CONVERTERS[kind][n] turns version n into n + 1 ----------
# n = 0 is a file from before data versions (it has none). A JSON converter
# gets the whole file (a dict, "data_version" included) and returns the next
# version's (data_version is set by the caller); an SQLite one gets the
# connection and changes the database (user_version is set by the caller).

def _as_is(raw):
    """Same contents, now with a version."""
    return raw


def _wrap(key):
    """The file was the mapping itself ({name: ...}): now it's under key, so
    a name can't collide with "data_version"."""
    def convert(raw):
        return {key: {k: v for k, v in raw.items() if k != df.KEY}}
    return convert


def _db_as_is(db):
    """Same tables, now with a version."""


CONVERTERS = {
    df.NETWORK: {0: _as_is},
    df.SETTINGS: {0: _as_is},
    df.USERS: {0: _as_is},              # it already was {"users": {...}}
    df.SESSIONS: {0: _wrap("sessions")},
    df.APPLIED: {0: _wrap("aps")},
    df.FLASHED: {0: _wrap("aps")},
    df.EXPECT_NEW_KEY: {0: _wrap("hosts")},
    df.PACKAGES: {0: _as_is},           # it already was {"groups": {...}}
    df.BUILD: {0: _as_is},
    df.HISTORY: {0: _db_as_is},
}


def plan(data_dir):
    """[(kind, path, from version, to version)] to convert; raises
    DataVersionError for a file that can't be (newer, or no converter)."""
    todo, bad = [], []
    for path, found, wanted in df.check(data_dir):
        kind = next(k for k in df.FILES if path in k.paths(data_dir))
        start = found or 0
        steps = CONVERTERS.get(kind, {})
        if start > wanted:
            bad.append(df.describe(path, found, wanted))
        elif any(n not in steps for n in range(start, wanted)):
            bad.append(f"{path} is data version {start}: this HomeSDN can't convert it to {wanted} "
                       f"(no converter from {min(n for n in range(start, wanted) if n not in steps)})")
        else:
            todo.append((kind, path, start, wanted))
    if bad:
        raise df.DataVersionError("\n".join(bad))
    return todo


def convert(kind, path, start, wanted):
    steps = CONVERTERS[kind]
    if isinstance(kind, df.SqliteFile):
        db = sqlite3.connect(str(path))
        try:
            with db:
                for n in range(start, wanted):
                    steps[n](db)
                db.execute(f"PRAGMA user_version = {int(wanted)}")
        finally:
            db.close()
        return
    with open(path) as f:
        raw = json.load(f)
    if not isinstance(raw, dict):
        raise ValueError(f"{path} must be a JSON object")
    for n in range(start, wanted):
        raw = steps[n](raw)
        raw[df.KEY] = n + 1
    raw = {df.KEY: wanted, **{k: v for k, v in raw.items() if k != df.KEY}}
    df.write_json(path, raw, kind.mode, kind.indent)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--check", action="store_true", help="only say what would be converted")
    parser.add_argument("--data", metavar="DIR", help="the data folder (default: data/ of this HomeSDN)")
    args = parser.parse_args(argv)
    data_dir = Path(args.data).resolve() if args.data else df.DATA_DIR
    if not data_dir.is_dir():
        print(f"{data_dir} is not a folder")
        return 1
    try:
        todo = plan(data_dir)
    except df.DataVersionError as e:
        print(e)
        return 1
    if not todo:
        print(f"{data_dir}: every file is in the format this HomeSDN reads, nothing to convert")
        return 0
    for kind, path, start, wanted in todo:
        print(f"{path.relative_to(data_dir)}: data version {start or 'none'} -> {wanted}")
    if args.check:
        return 1
    backup = data_dir / "upgrade-backups" / time.strftime("%Y%m%d-%H%M%S")
    for kind, path, start, wanted in todo:
        dest = backup / path.relative_to(data_dir)
        dest.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        shutil.copy2(path, dest)
    backup.parent.chmod(0o700)
    print(f"the files as they were: {backup}")
    for kind, path, start, wanted in todo:
        convert(kind, path, start, wanted)
    left = df.problems(data_dir)
    if left:
        print("\n".join(left))
        return 1
    print("done: data/ is in the format this HomeSDN reads")
    return 0


if __name__ == "__main__":
    sys.exit(main())
