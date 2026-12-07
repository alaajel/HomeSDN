# SPDX-License-Identifier: AGPL-3.0-only

"""Apply everything in network.json to the routers.

    python3 apply.py [device names...] [--skip-unreachable] [--jobs N] [--config FILE]
"""
import sys

import crontab
import hostname
import radios
import usteer
import vlans
import wifi
from runner import run_steps

STEPS = [
    hostname.apply,
    vlans.apply,
    wifi.apply,
    radios.apply,
    usteer.apply,
    crontab.apply,
]

if __name__ == "__main__":
    sys.exit(run_steps(STEPS, description=__doc__))
