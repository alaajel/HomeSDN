# SPDX-License-Identifier: AGPL-3.0-only

"""Ask devices that can't do 802.11k link measurements for a beacon report.

usteer gets the device's own view of the signal with link measurement
requests, but some devices (many Linux laptops) only support beacon
reports. For those, the AP sends a beacon request in *table* mode every
INTERVAL seconds: the device answers from its last scan results (it does not
scan for it), listing every AP it hears and how strongly. usteer stores the
answers with its other measurements, where the status page picks them up.

Nothing is changed on the APs; it only sends a small request frame to those
devices. Turned on and off with settings beacon_requests.enabled, read every
round (no restart needed).
"""
import json
import threading
import time

from uci_util import run

INTERVAL = 45  # s

# RRM enabled capabilities, byte 0
LINK_MEASUREMENT = 0x01
BEACON_TABLE = 0x40

# operating class to put in the request (table mode answers for every band)
OP_CLASS = {"2.4 GHz": 81, "5 GHz": 128, "6 GHz": 134}


def wants_beacon_request(client):
    rrm0 = client.get("rrm0") or 0
    return bool(rrm0 & BEACON_TABLE) and not rrm0 & LINK_MEASUREMENT


def request_commands(device_status):
    """ubus commands for one AP (from its latest status)."""
    cmds = []
    for r in device_status.get("radios", []):
        for c in r.get("clients", []):
            if not wants_beacon_request(c):
                continue
            req = {"addr": c["mac"], "mode": 2, "op_class": OP_CLASS.get(r.get("band"), 128),
                   "channel": 255, "duration": 0, "bssid": "ff:ff:ff:ff:ff:ff", "ssid": "",
                   "reporting_detail": 0}
            cmds.append(f"ubus call hostapd.{r['iface']} rrm_beacon_req '{json.dumps(req)}' >/dev/null 2>&1")
    return cmds


class BeaconRequester:
    def __init__(self, monitor, interval=INTERVAL, enabled=lambda: True):
        self.monitor = monitor
        self.interval = interval
        self.enabled = enabled      # read every round: the Settings tab turns it on and off
        self.last = {}  # host -> (time, number of devices asked)
        self._wake = threading.Event()

    def poke(self):
        """Settings changed: the next round now (turned on: it starts at once)."""
        self._wake.set()

    def once(self):
        for d in self.monitor.get().get("devices", []):
            if not d.get("online"):
                continue
            cmds = request_commands(d)
            if not cmds:
                continue
            try:
                run(self.monitor.manager.get_session(d["host"]), "; ".join(cmds))
                self.last[d["host"]] = (time.time(), len(cmds))
            except Exception:
                pass  # AP went away: the status monitor deals with that

    def loop(self):
        time.sleep(5)  # let the first status arrive
        while True:
            if self.enabled():
                try:
                    self.once()
                except Exception as e:
                    print(f"beacon requests failed: {e}")
            self._wake.wait(self.interval)
            self._wake.clear()

    def start(self):
        threading.Thread(target=self.loop, daemon=True).start()
