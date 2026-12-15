# SPDX-License-Identifier: AGPL-3.0-only

"""What this is: name, version, copyright and license from server/project.toml
(edit that file, not this one), and the git commit it was packaged from. The web
interface shows it in its footer.

project.toml:
    name              the project's name (page titles, footer, start message)
    version           its version
    release_name      the release's name (e.g. "Sigma"), shown after the version
    tagline           what it is, in a line (under the name: login, setup, footer)
    development       true: a development snapshot of that version, not the
                      release (the footer says so, package names end in -dev)
    license           SPDX id of the license, e.g. AGPL-3.0-only
    license_name      its full name
    first_year        the copyright starts this year
    last_year         ... and ends this one: "2026" while it's first_year, "2026-2027"
                      once it's bigger (missing: first_year)
    copyright_holder  who holds it, e.g. "the HomeSDN contributors"
    source_url        where its source code is (shown when set; the AGPL asks
                      to offer the source to the users of a modified version)
    openwrt_min       the oldest OpenWrt the APs may run / images are built for
    openwrt_min_why   why (network/openwrt_support.py reads both)
    commit            the git commit it was packaged from   } written into the
    branch            the branch it came from               } packaged copy by
    commit_date       that commit's date                    } package.py; empty
    modified          true: packaged with uncommitted code  } in a checkout
The server never runs git: what isn't in the file isn't shown.
"""
import platform
import time
import tomllib

import paths
import openwrt_support          # (network/, on sys.path through paths)

PROJECT_FILE = paths.SERVER_DIR / "project.toml"
LICENSE_FILE = paths.REPO / "LICENSE"
AUTHORS_FILE = paths.REPO / "AUTHORS"
DEFAULTS = {"name": "HomeSDN", "version": "0.0.0", "release_name": "", "development": False,
            "tagline": "Access point management for small networks",
            "license": "AGPL-3.0-only",
            "license_name": "GNU Affero General Public License v3.0 only", "first_year": 2026, "last_year": 0,
            "copyright_holder": "", "source_url": "", "commit": "", "branch": "", "commit_date": "",
            "modified": False, "openwrt_min": "", "openwrt_min_why": ""}


def project():
    """project.toml (read each time: an edit shows without a restart);
    missing or broken: the defaults, with a note in the terminal."""
    try:
        with open(PROJECT_FILE, "rb") as f:
            data = tomllib.load(f)
    except (OSError, tomllib.TOMLDecodeError) as e:
        print(f"project.toml: {e} (using the defaults)", flush=True)
        data = {}
    out = {**DEFAULTS, **{k: v for k, v in data.items() if k in DEFAULTS}}
    out["copyright_holder"] = out["copyright_holder"] or f"the {out['name']} contributors"
    return out


def build():
    """{"commit", "branch", "date", "modified"} as package.py wrote them
    into project.toml (empty when it wasn't packaged)."""
    p = project()
    return {"commit": str(p["commit"] or ""), "branch": str(p["branch"] or ""),
            "date": str(p["commit_date"] or ""), "modified": bool(p["modified"])}


def authors():
    """The names in AUTHORS (the copyright holders)."""
    try:
        lines = AUTHORS_FILE.read_text().splitlines()
    except OSError:
        return []
    # the names come after the explanation (the first blank line)
    names = lines[lines.index("") + 1:] if "" in lines else []
    return [n.split("<")[0].strip() for n in names if n.strip()]


def about():
    p = project()
    first = int(p["first_year"] or time.localtime().tm_year)
    last = int(p["last_year"] or first)            # from project.toml, not the clock
    years = f"{first}" if last <= first else f"{first}-{last}"
    return {"name": p["name"], "version": p["version"], "release_name": str(p["release_name"] or ""),
            "tagline": str(p["tagline"] or ""),
            "development": p["development"] is True,
            **build(), "python": platform.python_version(),
            "license": p["license"], "license_name": p["license_name"],
            "copyright": f"© {years} {p['copyright_holder']}", "authors": authors(),
            "years": years, "copyright_holder": p["copyright_holder"],     # the parts, for the page's own wording
            "source_url": p["source_url"],
            # the oldest OpenWrt it's built for (openwrt_support: its own value when the file has none)
            **dict(zip(("openwrt_min", "openwrt_min_why"), openwrt_support.minimum()))}


def license_text():
    return LICENSE_FILE.read_text()
