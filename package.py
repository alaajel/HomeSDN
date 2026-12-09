#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only

"""Package HomeSDN, with the git commit it was made from.

    python3 package.py              build/homesdn-<version>-<commit>.tar.gz
    python3 package.py --dir OUT    the files in the folder OUT instead (e.g.
                                    for a Docker image: COPY OUT /app)

It takes the project's files (what git tracks, and new files git doesn't
ignore: never data/), and writes into the *packaged* server/project.toml
where they came from:
    commit = "<short commit>"     branch = "<branch>"
    commit_date = "<YYYY-MM-DD>"  modified = true / false (uncommitted changes)
The server only reads that file (it never runs git), so a checkout shows no
commit and a package shows the one it was made from. The project.toml in
this checkout is not changed.
"""
import argparse
import json
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import tomllib
from pathlib import Path

REPO = Path(__file__).resolve().parent
PROJECT = Path("server") / "project.toml"
SKIP = {"package.py", ".gitignore", ".gitattributes", "docs/docs-bundle.js"}   # for making packages, not in them
BUILD_KEYS = ("commit", "branch", "commit_date", "modified")


def git(*args):
    out = subprocess.run(["git", "-C", str(REPO), *args], capture_output=True, text=True)
    if out.returncode:
        sys.exit(f"git {' '.join(args)}: {out.stderr.strip() or 'failed'}")
    return out.stdout


def project_files():
    """Tracked files, and new ones git doesn't ignore (paths relative to the repo)."""
    names = git("ls-files", "-z", "--cached", "--others", "--exclude-standard").split("\0")
    files = []
    for name in sorted(set(filter(None, names))):
        path = REPO / name
        if (name in SKIP or name.startswith(("data/", "build/")) or "__pycache__" in path.parts
                or not path.is_file()):
            continue                     # (deleted but still tracked: not there)
        files.append(name)
    return files


def build_info():
    branch = git("rev-parse", "--abbrev-ref", "HEAD").strip()
    return {
        "commit": git("rev-parse", "--short=12", "HEAD").strip(),
        "branch": "" if branch == "HEAD" else branch,          # detached: no branch
        "commit_date": git("log", "-1", "--format=%cs").strip(),
        # uncommitted changes, or new files that would be packaged
        "modified": bool(git("status", "--porcelain").strip()),
    }


def stamp(project_toml, info):
    """project.toml with the build lines replaced by info."""
    text = project_toml.read_text()
    keep = [line for line in text.splitlines()
            if not re.match(rf"\s*({'|'.join(BUILD_KEYS)})\s*=", line)]
    while keep and not keep[-1].strip():
        keep.pop()
    lines = [f"{k} = {json.dumps(v)}" for k, v in info.items()]    # JSON strings / true / false are TOML too
    out = "\n".join(keep + ["", "# written by package.py", *lines]) + "\n"
    tomllib.loads(out)                    # still valid TOML
    project_toml.write_text(out)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--dir", metavar="OUT", help="put the files in this (new or empty) folder instead of a .tar.gz")
    args = parser.parse_args()

    with open(REPO / PROJECT, "rb") as f:
        meta = tomllib.load(f)
    name, version = str(meta.get("name") or "HomeSDN"), str(meta.get("version") or "0.0.0")
    development = meta.get("development") is True     # a snapshot, not the release: its name says so
    info = build_info()
    files = project_files()
    top = f"{name.lower()}-{version}{'-dev' if development else ''}"

    with tempfile.TemporaryDirectory() as tmp:
        stage = Path(tmp) / top
        for f in files:
            dest = stage / f
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(REPO / f, dest)             # keeps the mode (./start stays executable)
        stamp(stage / PROJECT, info)
        # the documentation's offline bundle (opens from the disk too)
        subprocess.run([sys.executable, str(stage / "docs" / "build.py")], check=True, capture_output=True)

        if args.dir:
            out = Path(args.dir).resolve()
            if out.exists() and any(out.iterdir()):
                sys.exit(f"{out} is not empty")
            shutil.copytree(stage, out, dirs_exist_ok=True)
        else:
            build = REPO / "build"            # git-ignored
            build.mkdir(exist_ok=True)
            out = build / f"{top}-{info['commit']}.tar.gz"
            with tarfile.open(out, "w:gz") as tar:
                tar.add(stage, arcname=top)

    print(f"{name} {version}{' (development snapshot)' if development else ''}: {len(files)} files, commit {info['commit']}"
          f"{' on ' + info['branch'] if info['branch'] else ''} ({info['commit_date']})"
          f"{', MODIFIED (uncommitted changes)' if info['modified'] else ''}")
    print(f"-> {out}")


if __name__ == "__main__":
    main()
