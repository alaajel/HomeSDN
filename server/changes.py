# SPDX-License-Identifier: AGPL-3.0-only

"""What needs applying: compares network.json with what was last applied.

For every AP and every step (hostname, vlans, wifi, radios, usteer, crontab)
a fingerprint is made of exactly the part of network.json that step uses for
that AP. After a successful apply the fingerprints are stored in
data/applied.json; a step is "changed" for an AP when its fingerprint differs,
when it was never applied from the GUI, or when the AP looks reset (its
hostname isn't the name it should have, e.g. after a reflash).

Wifi is tracked per band of a network: "wifi:<section>" is one band of one
wifi network on one AP (its section name: see wifi.wifi_sections), so changing
one SSID only re-applies that SSID ("Apply changes" runs them
with server/wifi_partial.py). A full "wifi" apply records all of them.

The network/ scripts are not changed: this only decides which steps to run
on which APs.
"""
import fcntl
import hashlib
import json
import threading
import time

import paths
from data_format import APPLIED, DataVersionError
from problem import coded
from usteer import usteer_ssids
from vlans import control_vlan
from wifi import band_entries, networks_for_device

APPLIED_PATH = paths.DATA_DIR / "applied.json"
_lock = threading.Lock()

REASONS = {
    "hostname": "name changed",
    "vlans": "VLANs changed",
    "firewall": "firewall zones changed",
    "wifi": "wifi networks changed",
    "radios": "channels / power / country changed",
    "usteer": "usteer settings changed",
    "crontab": "cron jobs changed",
}


def step_inputs(step, device, network):
    """The part of network.json a step uses for one AP."""
    if step == "hostname":
        return device["name"]
    if step == "vlans":
        # without the zones (the firewall step's): a VLAN's zone isn't the VLAN's business
        vlans = {vid: {k: x for k, x in v.items() if k != "firewall"} if isinstance(v, dict) else v
                 for vid, v in (network.get("vlans") or {}).items()}
        out = {"vlans": vlans, "control": control_vlan(network), "addresses": device.get("addresses")}
        if device.get("proto"):
            # its own static / dhcp per VLAN (only when set: the APs without one keep their fingerprint)
            out["proto"] = device["proto"]
        if device.get("ports") is not None:
            # its custom port config (likewise only when it has one)
            out["ports"] = device["ports"]
        if device.get("own-vlans"):
            out["own-vlans"] = device["own-vlans"]
        return out
    if step == "firewall":
        return {"zones": network.get("firewall-zones"),
                "members": {vid: str(v.get("firewall") or "") for vid, v in (network.get("vlans") or {}).items()
                            if isinstance(v, dict)}}
    if step.startswith("wifi:"):
        name = step[5:]
        w = next((w for w in band_entries(networks_for_device(device, network)) if w["name"] == name), None)
        if w is None:
            return None   # not (or no longer) meant for this AP
        return {"network": {k: v for k, v in w.items() if k not in ("crontab", "devices")},
                "macaddr": (device.get("macaddr") or {}).get(name)}
    if step == "radios":
        return {"radios": device.get("radios"), "country": network.get("wireless-country")}
    if step == "usteer":
        return {"usteer": network.get("usteer"), "ssids": usteer_ssids(network)}
    if step == "crontab":
        return [line for w in networks_for_device(device, network) for line in w.get("crontab", [])]
    raise ValueError(f"unknown step {step}")


def fingerprint(step, device, network):
    data = json.dumps(step_inputs(step, device, network), sort_keys=True, ensure_ascii=False)
    return hashlib.sha256(data.encode()).hexdigest()[:16]


def load_applied():
    try:
        return APPLIED.read(APPLIED_PATH, missing={})
    except DataVersionError:
        raise
    except ValueError:
        return {}                           # not readable: everything counts as not applied


def wifi_steps(device, network):
    return [f"wifi:{w['name']}" for w in band_entries(networks_for_device(device, network))]


def record(network, device_names, steps):
    """Remember that these steps were applied to these APs (with this config)."""
    with _lock, open(APPLIED_PATH.with_suffix(".lock"), "w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)      # server/firmware/flasher.py writes it too
        applied = load_applied()
        now = int(time.time())
        for d in network["access-points"]:
            if d["name"] not in device_names:
                continue
            entry = applied.setdefault(d["name"], {})
            if entry.pop("_flashed", None):
                # set up again after a flash: only what is applied now counts as done
                entry.clear()
            todo = list(steps)
            if "wifi" in todo:
                # the full wifi step did every network and removed the others
                todo.remove("wifi")
                for k in [k for k in entry if k.startswith("wifi:")]:
                    del entry[k]
                todo += wifi_steps(d, network)
            for step in todo:
                fp = fingerprint(step, d, network)
                if step.startswith("wifi:") and step_inputs(step, d, network) is None:
                    entry.pop(step, None)   # a removed network: nothing left to track
                else:
                    entry[step] = {"fp": fp, "time": now}
        APPLIED.write(applied, APPLIED_PATH)


def follow_names(old, new):
    """network.json was saved: what was applied follows its APs. A renamed AP
    (same host) keeps its entry under the new name; a removed one loses it
    (else e.g. the automatic setup would wait for it forever)."""
    old_names = {d.get("host"): d.get("name") for d in old.get("access-points", [])}
    new_names = {d.get("name") for d in new.get("access-points", [])}
    renamed = {old_names[d.get("host")]: d.get("name") for d in new.get("access-points", [])
               if d.get("host") in old_names and old_names[d.get("host")] != d.get("name")}
    with _lock, open(APPLIED_PATH.with_suffix(".lock"), "w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        applied = load_applied()
        out = {}
        for name, entry in applied.items():
            name = renamed.get(name, name)
            if name in new_names:
                out[name] = entry
        if out == applied:
            return
        APPLIED.write(out, APPLIED_PATH)


def mark_adopted(name):
    """A discovered AP was just adopted: like after a flash, everything is to
    be set up on it (the automatic setup, server/auto_setup.py, does it)."""
    with _lock, open(APPLIED_PATH.with_suffix(".lock"), "w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        applied = load_applied()
        applied[name] = {"_flashed": int(time.time()), "_adopted": True}
        APPLIED.write(applied, APPLIED_PATH)


# a code for each reason (and REASONS' steps: "changed_<step>"), for the page
# to say it in the user's language
REASON_CODES = {"removed from this AP": "change_removed", "adopted: needs setting up": "change_adopted",
                "flashed (wiped): needs setting up again": "change_flashed", "not applied yet": "change_not_applied",
                "wifi network changed": "change_wifi_network", "changed": "change_other"}


def detect(network, steps, status=None, codes=None):
    """{AP name: {step: reason}} for everything that needs applying.
    status: the status monitor's data (to spot APs that were reset). codes: a
    dict to fill in the same shape with each reason's {"code", "params"}."""
    applied = load_applied()
    hostnames = {s["host"]: s.get("hostname") for s in (status or {}).get("devices", []) if s.get("online")}
    out = {}
    for d in network["access-points"]:
        done = applied.get(d["name"], {})
        actual = hostnames.get(d["host"])
        flashed = "_flashed" in done
        reset = flashed or (actual and actual != d["name"])
        todo = {}
        # wifi: one entry per network, plus networks that were removed from this AP
        expanded = []
        for step in steps:
            if step == "wifi":
                current = wifi_steps(d, network)
                gone = [k for k in done if k.startswith("wifi:") and k not in current]
                expanded += current + gone
            else:
                expanded.append(step)
        for step in expanded:
            if step.startswith("wifi:") and step in done and step_inputs(step, d, network) is None:
                todo[step] = "removed from this AP"
                continue
            if flashed and done.get("_adopted"):
                todo[step] = "adopted: needs setting up"
            elif flashed:
                todo[step] = "flashed (wiped): needs setting up again"
            elif reset:
                todo[step] = f"AP looks reset (its hostname is {actual})"
                if codes is not None:
                    codes.setdefault(d["name"], {})[step] = coded("change_reset", hostname=actual)
            elif step not in done:
                todo[step] = "not applied yet"
            elif done[step]["fp"] != fingerprint(step, d, network):
                todo[step] = "wifi network changed" if step.startswith("wifi:") else REASONS.get(step, "changed")
        if todo:
            out[d["name"]] = todo
            if codes is not None:
                mine = codes.setdefault(d["name"], {})
                for step, why in todo.items():
                    if step not in mine:
                        mine[step] = coded(REASON_CODES.get(why) or "change_" + next(
                            (k for k, v in REASONS.items() if v == why), "other"))
    return out


def plan(changes, steps):
    """Group APs that need the same steps: [{"steps": [...], "devices": [...]}].
    Steps keep apply.py's order; "wifi:<name>" entries go where "wifi" is."""
    order = {s: i for i, s in enumerate(steps)}
    rank = lambda s: (order.get(s.split(":")[0], len(order)), s)   # noqa: E731
    groups = {}
    for name, todo in changes.items():
        key = tuple(sorted(todo, key=rank))
        groups.setdefault(key, []).append(name)
    return [{"steps": list(k), "devices": v} for k, v in groups.items()]
