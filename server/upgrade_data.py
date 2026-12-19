#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only

"""Convert data/ to the formats this HomeSDN reads.

    python3 server/upgrade_data.py --check    what would be converted (changes nothing)
    python3 server/upgrade_data.py            convert (with the server stopped)
    python3 server/upgrade_data.py --data DIR another data folder

The server does the same when it starts, before anything reads data/: it
calls upgrade(). Each file goes through its converters one version at a
time, forward only; the files as they were are kept in
data/upgrade-backups/<time>/ first. A file from a newer HomeSDN can't be
converted back: the server doesn't start then (use that version, or restore
a backup).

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
# version's (data_version is set by the caller; one marked _wants_path also
# gets the file's path, to read the files next to it); an SQLite one gets the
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


def _sessions_1(raw):
    """Version 1 -> 2: each session also has where it came from ("address"),
    the browser or app ("agent") and when it was last used ("last"): not
    known for the old ones, so empty, and last used when it started."""
    for s in raw.get("sessions", {}).values():
        s.setdefault("address", "")
        s.setdefault("agent", "")
        s.setdefault("last", s.get("created", 0))
    return raw


def _users_1(raw):
    """Version 1 -> 2: each user also has "preferences" (what the frontends
    keep for them, e.g. the web UI's language): none yet."""
    for u in raw.get("users", {}).values():
        u.setdefault("preferences", {})
    return raw


def _network_1(raw):
    """Version 1 -> 2: "firewall-forwardings" (traffic allowed from one
    firewall zone to another): none yet. The zones stay as they are."""
    raw.setdefault("firewall-forwardings", [])
    return raw


def _pending_1(raw):
    """Version 1 -> 2: the network.json copies in it (base: the one the edits
    were made on, config: as saved) as network.json 2."""
    for key in ("base", "config"):
        if isinstance(raw.get(key), dict):
            _network_1(raw[key])
    return raw


def _wants_path(converter):
    """A JSON converter that also gets the file's path (for the files next to it)."""
    converter.wants_path = True
    return converter


@_wants_path
def _applied_1(raw, path):
    """Version 1 -> 2: the firewall zones are a step of their own ("firewall",
    no longer part of "vlans"). An AP whose "vlans" was applied with
    network.json as it is now gets both as applied (the new fingerprints);
    otherwise "vlans" stays as it was (it doesn't match: it's applied again)
    and "firewall" isn't there (not applied yet). network.json is the one
    next to applied.json (converted before it: FILES order)."""
    import hashlib

    def fp(data):
        return hashlib.sha256(json.dumps(data, sort_keys=True, ensure_ascii=False).encode()).hexdigest()[:16]

    try:
        with open(Path(path).parent / "network.json") as f:
            network = json.load(f)
        vlans = network.get("vlans") or {}
        zones = network.get("firewall-zones")
        control = str(network.get("control-vlan", "1"))
        aps = {d["name"]: d for d in network.get("access-points") or [] if isinstance(d, dict) and "name" in d}
    except (OSError, ValueError, AttributeError, TypeError, KeyError):
        return raw                         # no network.json to compare with: "firewall" is applied next time
    for name, entry in raw.get("aps", {}).items():
        d, done = aps.get(name), (entry or {}).get("vlans")
        if not d or not isinstance(done, dict) or "firewall" in entry:
            continue
        # the "vlans" fingerprint of version 1 (changes.step_inputs then): with the zones
        old = {"vlans": vlans, "control": control, "addresses": d.get("addresses"), "zones": zones}
        if d.get("proto"):
            old["proto"] = d["proto"]
        if done.get("fp") != fp(old):
            continue
        new = {"vlans": {v: {k: x for k, x in c.items() if k != "firewall"} if isinstance(c, dict) else c
                         for v, c in vlans.items()},
               "control": control, "addresses": d.get("addresses")}
        if d.get("proto"):
            new["proto"] = d["proto"]
        entry["vlans"] = {**done, "fp": fp(new)}
        entry["firewall"] = {**done, "fp": fp({"zones": zones, "members": {
            v: str(c.get("firewall") or "") for v, c in vlans.items() if isinstance(c, dict)}})}
    return raw


def _db_as_is(db):
    """Same tables, now with a version."""


CONVERTERS = {
    # 2 -> 3: a wifi network may have "owe-transition" (none yet); 3 -> 4: a radio's "txpower" may be
    # "auto" or "max" (none yet; "" stays, the same as "auto"); 4 -> 5: an AP may have its own
    # "ports", a custom port config (none yet); 5 -> 6: and "own-vlans", VLANs only it has (none yet)
    df.NETWORK: {0: _as_is, 1: _network_1, 2: _as_is, 3: _as_is, 4: _as_is, 5: _as_is},
    df.PENDING: {1: _pending_1, 2: _as_is, 3: _as_is, 4: _as_is, 5: _as_is},   # (made with data versions: never without one)
    df.SETTINGS: {0: _as_is},
    df.USERS: {0: _as_is, 1: _users_1},  # 0: it already was {"users": {...}}
    df.SESSIONS: {0: _wrap("sessions"), 1: _sessions_1},
    df.APPLIED: {0: _wrap("aps"), 1: _applied_1},
    df.FLASHED: {0: _wrap("aps")},
    df.EXPECT_NEW_KEY: {0: _wrap("hosts")},
    df.PACKAGES: {0: _as_is},           # it already was {"groups": {...}}
    df.BUILD: {0: _as_is},
    df.HISTORY: {0: _db_as_is},
}


def plan(data_dir):
    """[(kind, path, from version, to version)] to convert; raises
    DataVersionError for a file that can't be (newer, or no converter)."""
    todo, bad, names = [], [], []
    for path, found, wanted in df.check(data_dir):
        kind = next(k for k in df.FILES if path in k.paths(data_dir))
        start = found or 0
        steps = CONVERTERS.get(kind, {})
        if start > wanted:
            bad.append(df.describe(path, found, wanted))
            names.append(path.name)
        elif any(n not in steps for n in range(start, wanted)):
            names.append(path.name)
            bad.append(f"{path} is data version {start}: this HomeSDN can't convert it to {wanted} "
                       f"(no converter from {min(n for n in range(start, wanted) if n not in steps)})")
        else:
            todo.append((kind, path, start, wanted))
    if bad:
        raise df.DataVersionError("\n".join(bad), names)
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
        raw = steps[n](raw, path) if getattr(steps[n], "wants_path", False) else steps[n](raw)
        raw[df.KEY] = n + 1
    raw = {df.KEY: wanted, **{k: v for k, v in raw.items() if k != df.KEY}}
    df.write_json(path, raw, kind.mode, kind.indent)


def upgrade(data_dir=None, log=print):
    """Bring data/ to the versions this HomeSDN reads: the one function the
    server calls when it starts (and the command below). Converts forward
    only, after copying the files as they were to data/upgrade-backups/<time>/.
    Returns [(file, from version, to version)] converted ([]: nothing to do).
    Raises DataVersionError when it can't (a file from a newer HomeSDN, a
    missing converter): then nothing is converted."""
    data_dir = Path(data_dir or df.DATA_DIR)
    todo = plan(data_dir)
    if not todo:
        return []
    backup = data_dir / "upgrade-backups" / time.strftime("%Y%m%d-%H%M%S")
    for kind, path, start, wanted in todo:
        dest = backup / path.relative_to(data_dir)
        dest.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        shutil.copy2(path, dest)
    backup.parent.chmod(0o700)
    for kind, path, start, wanted in todo:
        convert(kind, path, start, wanted)
    left = df.problems(data_dir)
    if left:
        raise df.DataVersionError("\n".join(left))
    done = [(str(path.relative_to(data_dir)), start, wanted) for kind, path, start, wanted in todo]
    log("data/ converted to this version's formats: "
        + ", ".join(f"{f} {start or 'none'} -> {wanted}" for f, start, wanted in done)
        + f" (the files as they were: {backup})")
    return done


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
    try:
        upgrade(data_dir)
    except df.DataVersionError as e:
        print(e)
        return 1
    print("done: data/ is in the format this HomeSDN reads")
    return 0


if __name__ == "__main__":
    sys.exit(main())
