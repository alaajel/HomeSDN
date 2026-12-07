# SPDX-License-Identifier: AGPL-3.0-only

"""Shared runner: loads network.json, connects to the routers and runs steps.

A step is any function  step(device, ssh, network, info)  - every feature
module (hostname, vlans, wifi, usteer, crontab) has one called `apply`.

    from runner import run_steps
    import wifi, usteer
    run_steps([wifi.apply, usteer.apply])

Command line (same for apply.py and every module):
    python3 <script>.py [device names...] [--skip-unreachable] [--jobs N] [--config FILE]

The devices are updated at the same time (--jobs 1 = one after the other).
"""
import argparse
import json
import os
import sys
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from device_info import get_device_info
from ssh_manager import SSHSessionManager
from vlans import fill_hosts, validate_vlans

# all data (network.json, history, users) lives in <repo>/data
DATA_DIR = Path(__file__).resolve().parents[2] / "data"     # server/network/ -> the repo
DEFAULT_CONFIG = DATA_DIR / "network.json"
def ensure_config(path=DEFAULT_CONFIG):
    """Create data/network.json from the defaults in defaults.py if it is
    missing (only for the default path: a --config FILE that doesn't exist is
    an error). Returns the path."""
    path = Path(path)
    if path.resolve() == DEFAULT_CONFIG.resolve() and not path.exists():
        from defaults import DEFAULT_NETWORK
        path.parent.mkdir(parents=True, exist_ok=True)
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)  # has wifi passwords
        with os.fdopen(fd, "w") as f:
            json.dump(DEFAULT_NETWORK, f, indent=4, ensure_ascii=False)
            f.write("\n")
        print(f"note: {path} did not exist, created it with the defaults (server/network/defaults.py): "
              "no APs or wifi networks yet, add them in the web UI")
    return path


def load_network(path=DEFAULT_CONFIG):
    with open(ensure_config(path)) as f:
        network = fill_hosts(json.load(f))   # each AP's "host": its control-plane address
    validate_vlans(network)
    return network


def select_devices(network, names=None):
    """All devices, or only the ones with these names."""
    devices = network["access-points"]
    if not names:
        return devices
    known = {d["name"]: d for d in devices}
    unknown = [n for n in names if n not in known]
    if unknown:
        raise ValueError(f"unknown device(s): {', '.join(unknown)} "
                         f"(have: {', '.join(known)})")
    return [known[n] for n in names]


def connect(manager, devices, skip_unreachable=False):
    """Connect to all devices first. Returns the reachable ones, or None
    if some failed and skip_unreachable is False."""
    print("connecting to all devices......")
    failed = manager.connect_all(devices)
    for device in devices:
        error = failed.get(device["host"])
        status = f"FAILED ({error})" if error else "ok"
        print(f"  {device['name']:<15} {device['host']:<15} {status}")

    if failed and not skip_unreachable:
        print(f"{len(failed)} device(s) unreachable, nothing was changed. "
              "Fix them or run with --skip-unreachable.")
        return None
    return [d for d in devices if d["host"] not in failed]


class _DeviceOutput:
    """stdout wrapper for running devices in parallel: writes whole lines
    only (so lines of two devices never mix) and puts "[device]:" in front of
    lines that don't name their device already."""

    def __init__(self, real):
        self.real = real
        self.local = threading.local()
        self.lock = threading.Lock()

    def set_device(self, name):
        self.local.name = name
        self.local.buf = ""

    def write(self, text):
        name = getattr(self.local, "name", None)
        if name is None:
            with self.lock:
                return self.real.write(text)
        self.local.buf += text
        *lines, self.local.buf = self.local.buf.split("\n")
        if lines:
            tag = f"[{name}]"
            out = "".join((l if l.startswith(tag) or not l else f"{tag}: {l}") + "\n" for l in lines)
            with self.lock:
                self.real.write(out)
                self.real.flush()
        return len(text)

    def flush(self):
        with self.lock:
            self.real.flush()


def _run_device(steps, network, device, manager):
    info = get_device_info(device, manager.get_session_by_device(device))
    for step in steps:
        # fresh session per step: reconnects if a network restart dropped it
        step(device, manager.get_session_by_device(device), network, info)


def run_on_devices(steps, network, devices, manager, jobs=0):
    """Run every step on every device, `jobs` devices at a time (0 = all at
    once). Returns {device name: error}."""
    errors = {}
    out = _DeviceOutput(sys.stdout)

    def one(device):
        out.set_device(device["name"])
        print(f"updating ({device['host']})")
        try:
            _run_device(steps, network, device, manager)
            print("finished")
        except Exception as e:
            print(f"ERROR {e}")
            errors[device["name"]] = e
        finally:
            if out.local.buf:
                print()  # flush a last line without newline
            out.local.name = None

    workers = len(devices) if jobs <= 0 else jobs
    print("=================================")
    saved, sys.stdout = sys.stdout, out
    try:
        with ThreadPoolExecutor(max_workers=max(1, workers)) as pool:
            list(pool.map(one, devices))
    finally:
        sys.stdout = saved
    print("=================================")
    return errors


def run_steps(steps, argv=None, description=None):
    """Command line entry point. Returns an exit code."""
    # the script's own text as written (its example lines would be run together otherwise)
    parser = argparse.ArgumentParser(description=description, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("devices", nargs="*", help="device names (default: all)")
    parser.add_argument("--skip-unreachable", action="store_true",
                        help="update the routers that answer instead of stopping")
    parser.add_argument("--jobs", "-j", type=int, default=0,
                        help="how many devices to update at the same time (default: all)")
    parser.add_argument("--config", default=DEFAULT_CONFIG, help="network.json path")
    args = parser.parse_args(argv)

    try:
        network = load_network(args.config)
        devices = select_devices(network, args.devices)
    except (OSError, ValueError) as e:
        print(f"Error: {e}")
        return 2
    manager = SSHSessionManager()
    try:
        reachable = connect(manager, devices, args.skip_unreachable)
        if reachable is None:
            return 1
        errors = run_on_devices(steps, network, reachable, manager, args.jobs)
    finally:
        manager.close_all()

    skipped = [d["name"] for d in devices if d not in reachable]
    print(f"done: {len(reachable) - len(errors)} updated, "
          f"{len(errors)} failed, {len(skipped)} unreachable")
    for name, e in errors.items():
        print(f"  failed:      {name}: {e}")
    for name in skipped:
        print(f"  unreachable: {name}")
    return 1 if errors or skipped else 0
