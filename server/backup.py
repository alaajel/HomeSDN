# SPDX-License-Identifier: AGPL-3.0-only

"""Export and import data/ as a .tar.gz.

Export: every file of data/: network.json, settings.json, users, logins, SSH
keys, history, the built firmware (images/), ... history.db is copied with
SQLite's own backup, so a copy taken while the server writes to it is never
half-written. The archive is written to a temporary file (images make it big),
which the caller sends and then deletes.

Import: the files of an export are copied over data/ ("copy paste": what the
archive has replaces what's there, the rest stays). The server has files open
and keeps users / settings in memory, so the import is unpacked into
data/.import/ first and copied into place when the server starts next
(apply_pending(), before anything opens a file).
"""
import os
import shutil
import sqlite3
import tarfile
import tempfile
import time
from pathlib import Path, PurePosixPath

import paths  # noqa: F401  (network/ on sys.path)
import data_format

PENDING = paths.DATA_DIR / ".import"          # an import waiting for the next start
SKIP_DIRS = {".import", "upgrade-backups"}     # not exported: a waiting import, files from before a conversion
SKIP_SUFFIXES = {".tmp", ".lock", "-journal", "-wal", "-shm"}
MAX_FILES = 10000


def _skip(rel):
    return rel.parts[0] in SKIP_DIRS or any(rel.name.endswith(s) for s in SKIP_SUFFIXES)


def export_data():
    """(file name, path of a temporary .tar.gz of data/): the caller sends it
    and deletes it."""
    root = paths.DATA_DIR
    fd, out = tempfile.mkstemp(prefix="homesdn-export-", suffix=".tar.gz")
    os.close(fd)
    with tarfile.open(out, mode="w:gz") as tar, tempfile.TemporaryDirectory() as tmp:
        for path in sorted(root.rglob("*")):
            rel = path.relative_to(root)
            if _skip(rel) or path.is_symlink() or not (path.is_file() or path.is_dir()):
                continue
            src = path
            if path.suffix == ".db" and path.is_file():
                src = Path(tmp) / path.name        # a consistent copy of a live database
                with sqlite3.connect(str(path)) as live, sqlite3.connect(str(src)) as copy:
                    live.backup(copy)
            tar.add(src, arcname=str(PurePosixPath("data") / rel.as_posix()), recursive=False)
    return time.strftime("homesdn-data-%Y%m%d-%H%M.tar.gz"), Path(out)


def stage_import(fileobj):
    """Check an export (a file object, at its start) and unpack it into
    data/.import/ (copied into place on the next start). Returns the files it
    has. Raises ValueError."""
    try:
        tar = tarfile.open(fileobj=fileobj, mode="r:*")
        members = tar.getmembers()
    except (tarfile.TarError, OSError, EOFError) as e:
        raise ValueError(f"not a .tar.gz export: {e}") from None
    files = []
    for m in members[:MAX_FILES + 1]:
        name = PurePosixPath(m.name)
        if name.is_absolute() or ".." in name.parts or not name.parts or name.parts[0] != "data":
            raise ValueError(f"not a HomeSDN export: {m.name!r} isn't inside data/")
        rel = PurePosixPath(*name.parts[1:])
        if m.isdir() or not rel.parts:
            continue
        if not m.isfile():
            raise ValueError(f"{m.name}: only plain files can be imported")
        if _skip(Path(rel)):
            continue
        files.append((m, rel))
    if len(members) > MAX_FILES:
        raise ValueError("too many files for an export")
    if not any(str(rel) == "network.json" for _, rel in files):
        raise ValueError("not a HomeSDN export: it has no data/network.json")
    shutil.rmtree(PENDING, ignore_errors=True)
    for m, rel in files:
        dest = PENDING / rel
        dest.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        with tar.extractfile(m) as src, open(dest, "wb") as out:
            shutil.copyfileobj(src, out)
        # private stays private (keys, wifi passwords, users); the rest readable
        dest.chmod(0o600 if not m.mode & 0o077 else 0o644)
    # an export from a HomeSDN with other data formats: this one wouldn't start with it
    wrong = data_format.check(PENDING)
    if wrong:
        shutil.rmtree(PENDING, ignore_errors=True)
        names = "; ".join(f"{p.relative_to(PENDING)}: "
                          + ("no data version" if found is None else f"data version {found}")
                          + f" (this HomeSDN reads {wanted})" for p, found, wanted in wrong)
        raise ValueError(f"this export is from a HomeSDN with other data formats, not imported ({names}). "
                         "Import it into the version it came from, or convert it first: unpack it, run "
                         "python3 server/upgrade_data.py --data <the unpacked data folder>, and pack it again")
    return sorted(str(rel) for _, rel in files)


def pending():
    """The files of an import waiting for the next start ([] when none)."""
    return sorted(str(p.relative_to(PENDING)) for p in PENDING.rglob("*") if p.is_file()) if PENDING.is_dir() else []


def apply_pending(log=print):
    """At the start, before anything opens a file: copy a waiting import over
    data/ (what it has replaces what's there; the rest stays)."""
    files = pending()
    if not files:
        return
    for rel in files:
        dest = paths.DATA_DIR / rel
        dest.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        shutil.copy2(PENDING / rel, dest)
    shutil.rmtree(PENDING, ignore_errors=True)
    log(f"imported {len(files)} file(s) into data/: {', '.join(files)}")
