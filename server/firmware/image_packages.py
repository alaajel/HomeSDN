# SPDX-License-Identifier: AGPL-3.0-only

"""Package groups for the images.

The default is server/config/os-packages/build-packages-AP.json; when they are
edited in the GUI, the edited list is saved as data/build-packages-AP.json
and used instead (delete it to go back to the default).

    {"groups": {"base":    {"description": "...", "required": true, "packages": ["-luci", "usteer"]},
                "logging": {"description": "...", "packages": [...]}}}

Group names are free. Groups with "required": true are always included, the
others are optional (chosen per build). A "-package" removes a package
OpenWrt includes by default; when another chosen group adds that package
again, the removal is dropped (the build server would otherwise always apply
it).
"""
import json
import re

import fw_paths
from data_format import PACKAGES

GROUP_NAME = re.compile(r"[A-Za-z0-9_-]{1,32}")
# what the first-boot script itself needs, whatever the groups say (also in an
# edited list): umdns announces the AP on the control plane (discovery.sh)
ALWAYS = ["umdns"]
PACKAGE = re.compile(r"-?[A-Za-z0-9][A-Za-z0-9._+@-]*")


def read_info(path=None):
    """{group: {"description", "packages"}} in file order."""
    path = path or fw_paths.packages_file()
    if path == fw_paths.CUSTOM_PACKAGES_FILE:
        groups = PACKAGES.read(path)                # the edited list, in data/ (versioned)
    else:
        try:                                        # the default list that comes with HomeSDN
            with open(path) as f:
                groups = json.load(f).get("groups", {})
        except ValueError as e:
            raise ValueError(f"{path} is not valid JSON: {e}") from None
    if not isinstance(groups, dict) or not groups:
        raise ValueError(f"{path}: no package groups")
    for name, g in groups.items():
        if not isinstance(g, dict) or not isinstance(g.get("packages"), list):
            raise ValueError(f"{path}: group {name} needs a \"packages\" list")
        if not isinstance(g.get("required", False), bool):
            raise ValueError(f"{path}: group {name}: \"required\" must be true or false")
    return {name: {"description": g.get("description", ""), "required": g.get("required", False),
                   "packages": [str(p) for p in g["packages"]]}
            for name, g in groups.items()}


def optional_groups(path=None):
    return [name for name, g in read_info(path).items() if not g["required"]]


def read_groups(path=None):
    """{group: [packages]} in file order."""
    return {name: g["packages"] for name, g in read_info(path).items()}


def resolve(selected, path=None):
    """(group names, package list) for the required groups + the selected ones."""
    info = read_info(path)
    groups = {n: g["packages"] for n, g in info.items()}
    unknown = [g for g in selected if g not in groups]
    if unknown:
        raise ValueError(f"unknown package group(s): {', '.join(unknown)} (have: {', '.join(groups)})")
    names = [n for n, g in info.items() if g["required"] or n in selected]   # file order
    pkgs = [p for g in names for p in groups[g]] + ALWAYS
    out = []
    for p in pkgs:
        if p.startswith("-") and p[1:] in pkgs:
            continue                                  # added back by a group
        if p not in out:
            out.append(p)
    return names, out


def validate(groups):
    """Check groups as sent by the GUI; returns them cleaned up (raises ValueError)."""
    if not isinstance(groups, dict) or not groups:
        raise ValueError("there must be at least one package group")
    out = {}
    for name, g in groups.items():
        if not GROUP_NAME.fullmatch(str(name)):
            raise ValueError(f"group name {name!r}: letters, digits, _ and - (up to 32)")
        if not isinstance(g, dict):
            raise ValueError(f"group {name}: wrong format")
        pkgs = g.get("packages", [])
        if not isinstance(pkgs, list):
            raise ValueError(f"group {name}: packages must be a list")
        bad = [p for p in pkgs if not PACKAGE.fullmatch(str(p))]
        if bad:
            raise ValueError(f"group {name}: not a package name: {', '.join(map(str, bad))}")
        if not isinstance(g.get("required", False), bool):
            raise ValueError(f"group {name}: required must be true or false")
        desc = str(g.get("description") or "").strip()
        out[str(name)] = {"description": desc, "required": g.get("required", False),
                          "packages": list(dict.fromkeys(str(p) for p in pkgs))}
    return out


def save_custom(groups):
    """Save edited groups as data/build-packages-AP.json (used from now on)."""
    groups = validate(groups)
    path = fw_paths.CUSTOM_PACKAGES_FILE
    PACKAGES.write(groups, path)
    return groups


def reset_custom():
    """Back to the default list (deletes data/build-packages-AP.json)."""
    try:
        fw_paths.CUSTOM_PACKAGES_FILE.unlink()
    except FileNotFoundError:
        pass


def is_custom():
    return fw_paths.CUSTOM_PACKAGES_FILE.exists()
