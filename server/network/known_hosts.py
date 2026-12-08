#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only

"""SSH host keys of the APs: data/ssh/known_hosts (the PC's ~/.ssh/known_hosts
is never read or changed).

Trust on first use: the first time an AP is reached its key is recorded;
after that the key must match, or the connection is refused (someone may be
pretending to be the AP). Reflashing an AP gives it a new key: the firmware
tools mark it so its next new key is accepted once, within settings.json
firmware.new_key_hours (1 by default) of the flash; otherwise forget the old
key here or in the GUI (Devices tab).

    python3 server/network/known_hosts.py list
    python3 server/network/known_hosts.py forget 192.168.0.2
"""
import base64
import hashlib
import os
import sys
import threading
import time
from pathlib import Path

import paramiko
from data_format import EXPECT_NEW_KEY, SETTINGS, DataVersionError

KNOWN_HOSTS = Path(__file__).resolve().parents[2] / "data" / "ssh" / "known_hosts"   # server/network/ -> the repo
# APs that were just flashed: their next changed key is accepted once
EXPECT_NEW = KNOWN_HOSTS.with_name("known_hosts.expect-new.json")
EXPECT_HOURS = 1          # default of settings.json firmware.new_key_hours
_lock = threading.Lock()


class HostKeyChanged(Exception):
    pass


def _name(host, port=22):
    return host if int(port) == 22 else f"[{host}]:{port}"


def fingerprint(key):
    return "SHA256:" + base64.b64encode(hashlib.sha256(key.asbytes()).digest()).decode().rstrip("=")


def _load():
    keys = paramiko.HostKeys()
    if KNOWN_HOSTS.exists():
        keys.load(str(KNOWN_HOSTS))
    return keys


def _save(keys):
    KNOWN_HOSTS.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    tmp = KNOWN_HOSTS.with_suffix(".tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    os.close(fd)
    keys.save(str(tmp))
    os.replace(tmp, KNOWN_HOSTS)


def add_known(client):
    """Load data/ssh/known_hosts into a paramiko client (to check against)."""
    with _lock:
        if KNOWN_HOSTS.exists():
            client.get_host_keys().load(str(KNOWN_HOSTS))


def remember(host, port, key):
    with _lock:
        keys = _load()
        keys.add(_name(host, port), key.get_name(), key)
        _save(keys)


def keys_of(host, port=22):
    """The recorded host keys of a host: [key] (empty when unknown)."""
    with _lock:
        by_type = _load().lookup(_name(host, port))
    return list(by_type.values()) if by_type else []


def forget(host, port=22):
    """Forget an AP's key (after a reflash). Returns True if there was one."""
    with _lock:
        keys = _load()
        name = _name(host, port)
        if name not in keys:
            return False
        del keys[name]
        _save(keys)
        return True


def expect_seconds():
    """How long after a flash the AP's new key is accepted: settings.json
    firmware.new_key_hours, read every time (the Settings tab can change it;
    this file is also used without the server, so it reads the file itself)."""
    try:
        conf = SETTINGS.read(KNOWN_HOSTS.parent.parent / "settings.json")
        hours = conf.get("firmware", {}).get("new_key_hours", EXPECT_HOURS)
        if isinstance(hours, (int, float)) and not isinstance(hours, bool) and hours > 0:
            return hours * 3600
    except (OSError, ValueError, AttributeError):
        pass
    return EXPECT_HOURS * 3600


def _expected():
    try:
        data = EXPECT_NEW_KEY.read(EXPECT_NEW, missing={})
    except DataVersionError:
        raise
    except (OSError, ValueError):
        return {}
    now, window = time.time(), expect_seconds()
    return {h: t for h, t in data.items() if now - t < window}


def expect_new_key(host):
    """The AP is being reflashed: accept its next (changed) key once, within
    firmware.new_key_hours. (Forgetting the key right away isn't enough: until the AP
    really reboots, something may connect and record the old key again.)"""
    with _lock:
        data = _expected()
        data[host] = time.time()
        EXPECT_NEW_KEY.write(data, EXPECT_NEW)


def expecting_new_key(host):
    """Was this AP flashed recently (its new key not seen yet)?"""
    return host in _expected()


def take_expected(host):
    """True (once) if a changed key of this host is expected."""
    with _lock:
        data = _expected()
        if host not in data:
            return False
        del data[host]
        EXPECT_NEW_KEY.write(data, EXPECT_NEW)
        return True


def list_known():
    """[(host, key type, fingerprint)]"""
    out = []
    for name, by_type in _load().items():
        for ktype, key in by_type.items():
            out.append((name, ktype, fingerprint(key)))
    return sorted(out)


class TrustOnFirstUse(paramiko.MissingHostKeyPolicy):
    """An AP we have never seen: record its key."""

    def missing_host_key(self, client, hostname, key):
        port = client.get_transport().getpeername()[1] if client.get_transport() else 22
        remember(hostname, port, key)
        client.get_host_keys().add(_name(hostname, port), key.get_name(), key)
        print(f"[{hostname}]: new SSH host key recorded ({key.get_name()} {fingerprint(key)})", flush=True)


def changed_message(host, err):
    return (f"the SSH host key of {host} changed (now {fingerprint(err.key)}). If you reflashed or reset "
            f"it, forget the old key (the manager's forget key, or: python3 server/network/known_hosts.py forget {host}); "
            f"otherwise something may be pretending to be this AP")


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    if argv[:1] == ["list"] and len(argv) == 1:
        rows = list_known()
        for host, ktype, fp in rows:
            print(f"{host:<20} {ktype:<22} {fp}")
        print(f"{len(rows)} key(s) in {KNOWN_HOSTS}")
        return 0
    if argv[:1] == ["forget"] and len(argv) == 2:
        print(f"forgot the key of {argv[1]}" if forget(argv[1]) else f"no key known for {argv[1]}")
        return 0
    print(__doc__)
    return 2


if __name__ == "__main__":
    sys.exit(main())
