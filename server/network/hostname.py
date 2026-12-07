# SPDX-License-Identifier: AGPL-3.0-only

"""Hostname: set each router's hostname to its name in network.json.

    python3 hostname.py [device names...] [--skip-unreachable]
"""
from uci_util import q, run, run_script


def get_hostname(ssh):
    return run(ssh, "uci get system.@system[0].hostname").strip()


def set_hostname(ssh, new_hostname):
    run_script(ssh, [
        f"uci set system.@system[0].hostname={q(new_hostname)}",
        "uci commit system",
        "/etc/init.d/system reload",
    ])


def apply(device, ssh, network=None, info=None):
    name = device["name"]
    current_hostname = get_hostname(ssh)
    print(f"[{name}] Current hostname: {current_hostname}")

    if current_hostname == name:
        print(f"[{name}] Hostname matches. No change needed.")
    else:
        print(f"[{name}] Updating hostname to: {name}")
        set_hostname(ssh, name)
        print(f"[{name}] Hostname updated.")


if __name__ == "__main__":
    import sys
    from runner import run_steps
    sys.exit(run_steps([apply], description=__doc__))
