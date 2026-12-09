# SPDX-License-Identifier: AGPL-3.0-only

"""Pending changes: edits saved from the web interface but not applied yet.

Saving doesn't write network.json: it keeps the edits in
data/network.pending.json, as {"base": network.json when they were saved,
"config": the config as saved}. Apply then writes them to network.json, but
only when every AP they change took them (jobs.py, runner.all_or_nothing);
when one didn't, every AP goes back and network.json stays as it was.

The edits are what differs between base and config, put onto network.json as
it is now (merged()): what the server changed in network.json meanwhile (an
adopted AP, an AP that moved to another DHCP address) stays, unless the
edits change the same thing.

Lists of named objects ("access-points", "wifi-networks") are compared by
name; other lists as a whole.
"""
import copy
import time

import paths
from data_format import PENDING            # wifi passwords too: private (600)

PENDING_PATH = paths.DATA_DIR / PENDING.rel
SECRET = {("wifi-networks", "key")}                          # shown as "changed", never the value


def _named(value):
    """A list of objects that each have a (unique) name."""
    return (isinstance(value, list) and value and all(isinstance(x, dict) and isinstance(x.get("name"), str)
                                                       for x in value)
            and len({x["name"] for x in value}) == len(value))


def diff(old, new, path=()):
    """[(path, old value, new value)]: what differs. A path is a tuple of keys;
    an object of a named list is ("name", its name). MISSING: not there."""
    if isinstance(old, dict) and isinstance(new, dict):
        out = []
        for k in list(old) + [k for k in new if k not in old]:
            out += diff(old.get(k, MISSING), new.get(k, MISSING), path + (k,))
        return out
    if (_named(old) or old == []) and (_named(new) or new == []) and (old or new):
        a, b = {x["name"]: x for x in old}, {x["name"]: x for x in new}
        out = []
        for n in list(a) + [n for n in b if n not in a]:
            out += diff(a.get(n, MISSING), b.get(n, MISSING), path + (("name", n),))
        if [n for n in a if n in b] != [n for n in b if n in a]:
            out.append((path + ("_order",), [n for n in a if n in b], [n for n in b if n in a]))
        return out
    return [] if old == new else [(path, old, new)]


class _Missing:
    def __repr__(self):
        return "MISSING"


MISSING = _Missing()


def _child(container, key, create):
    """The value under key (a dict key or ("name", n) in a named list)."""
    if isinstance(key, tuple):
        if not isinstance(container, list):
            return MISSING
        # never made: an object removed meanwhile isn't brought back half
        return next((x for x in container if isinstance(x, dict) and x.get("name") == key[1]), MISSING)
    if not isinstance(container, dict):
        return MISSING
    if key not in container and create:
        container[key] = {}
    return container.get(key, MISSING)


def _set(root, path, value):
    """Put value at path (MISSING: remove it). False when the place is gone
    (e.g. an AP the edits change was removed meanwhile)."""
    *parents, last = path
    node = root
    for k in parents:
        node = _child(node, k, create=value is not MISSING)
        if node is MISSING:
            return False
    if last == "_order":
        if isinstance(node, list):
            rank = {n: i for i, n in enumerate(value)}
            node.sort(key=lambda x: rank.get(x.get("name"), len(rank)) if isinstance(x, dict) else len(rank))
        return True
    if isinstance(last, tuple):
        if not isinstance(node, list):
            return False
        i = next((i for i, x in enumerate(node) if isinstance(x, dict) and x.get("name") == last[1]), None)
        if value is MISSING:
            if i is not None:
                del node[i]
        elif i is None:
            node.append(copy.deepcopy(value))
        else:
            node[i] = copy.deepcopy(value)
        return True
    if not isinstance(node, dict):
        return False
    if value is MISSING:
        node.pop(last, None)
    else:
        node[last] = copy.deepcopy(value)
    return True


def get(root, path):
    """The value at path (MISSING: not there); for an "_order" path the
    names of that list, in order."""
    *parents, last = path
    node = root
    for k in parents:
        node = _child(node, k, create=False)
        if node is MISSING:
            return MISSING
    if last == "_order":
        return [x.get("name") for x in node if isinstance(x, dict)] if isinstance(node, list) else MISSING
    return _child(node, last, create=False)


def revert(current, new, path):
    """new with the change at path undone (as it is in current)."""
    return patch(new, [(path, None, get(current, path))])


def path_from(key):
    """A path the page sent back (describe()'s "key") as a tuple; None when it isn't one."""
    if not isinstance(key, list) or not key:
        return None
    out = []
    for k in key:
        if isinstance(k, str):
            out.append(k)
        elif isinstance(k, dict) and set(k) == {"name"} and isinstance(k["name"], str):
            out.append(("name", k["name"]))
        else:
            return None
    return tuple(out)


def patch(current, edits):
    """current with the edits [(path, old, new)] put on it (a copy)."""
    out = copy.deepcopy(current)
    for path, _, new in sorted(edits, key=lambda e: e[0][-1] == "_order"):   # the order last
        _set(out, path, new)
    return out


# ---------- the file ----------

def load():
    """{"base", "config", "by", "time"}, or None when nothing is pending."""
    try:
        data = PENDING.read(PENDING_PATH, missing=None)
    except ValueError:
        return None                          # not readable: as if nothing were pending
    if not isinstance(data, dict) or not isinstance(data.get("base"), dict) or not isinstance(data.get("config"), dict):
        return None
    return data


def store(base, config, who):
    """Keep config as the pending edits on top of base (network.json now);
    nothing pending when it's the same."""
    base = _plain(base)
    config = _plain(config)
    if not diff(base, config):
        clear()
        return
    PENDING.write({"base": base, "config": config, "by": who, "time": int(time.time())}, PENDING_PATH)


def clear():
    PENDING_PATH.unlink(missing_ok=True)


def merged(current, data=None):
    """network.json as it is now with the pending edits on it (current when
    nothing is pending)."""
    data = load() if data is None else data
    if not data:
        return copy.deepcopy(current)
    return patch(current, diff(data["base"], data["config"]))


def _plain(network):
    """Without the "host" the server works out when reading (it isn't stored)."""
    out = copy.deepcopy(network)
    for d in out.get("access-points") or []:
        if isinstance(d, dict):
            d.pop("host", None)
    return out


def describe(current, new):
    """What the edits change, for the page: [{"path": [...], "old", "new",
    "kind": "added" / "removed" / "changed"}]; a named object's key is its
    name, secrets are left out ("secret": true)."""
    out = []
    for path, old, new_value in diff(_plain(current), _plain(new)):
        names = [k[1] if isinstance(k, tuple) else k for k in path]
        keys = tuple(k for k in path if not isinstance(k, tuple))
        secret = any(keys[i:i + 2] == s for s in SECRET for i in range(len(keys)))
        kind = "added" if old is MISSING else "removed" if new_value is MISSING else "changed"
        # the exact place, for revert(): a named object as {"name": its name}
        key = [{"name": k[1]} if isinstance(k, tuple) else k for k in path]
        entry = {"path": names, "key": key, "kind": kind}
        if secret and not (isinstance(old, dict) or isinstance(new_value, dict)):
            entry["secret"] = True
        else:
            entry["old"] = None if old is MISSING else _hide(old)
            entry["new"] = None if new_value is MISSING else _hide(new_value)
        out.append(entry)
    return out


def _hide(value):
    """A wifi network (a whole one added / removed) without its password."""
    if isinstance(value, dict) and "key" in value and "ssid" in value:
        return {**value, "key": "********"}
    return value
