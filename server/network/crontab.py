# SPDX-License-Identifier: AGPL-3.0-only

"""Crontab: install the cron lines of the wifi networks a router has.

    python3 crontab.py [device names...] [--skip-unreachable]
"""
from uci_util import run
from wifi import networks_for_device
from problem import Problem


def get_cron_jobs(ssh):
    return run(ssh, "crontab -l 2>/dev/null")


def set_cron_jobs(device, ssh, cron_lines):
    name = device["name"]
    new_lines = [line.strip() for line in cron_lines if line.strip()]
    if any("\n" in line or "\r" in line for line in new_lines):
        raise Problem("cron_one_line", "a cron job must be one line")
    new_content = "\n".join(new_lines) + ("\n" if new_lines else "")

    if get_cron_jobs(ssh).strip() == new_content.strip():
        print(f"[{name}]: Crontab already up to date.")
        return

    if not new_lines:
        reset_crontab(device, ssh)
        return

    # send the content on stdin, so quotes and $ in cron lines are safe
    stdin, stdout, stderr = ssh.exec_command("crontab -")
    stdin.write(new_content)
    stdin.channel.shutdown_write()
    stdout.read()
    why = stderr.read().decode(errors="replace").strip()
    if stdout.channel.recv_exit_status() != 0:
        raise Problem("cron_install_failed", f"crontab refused the cron jobs: {why or 'no reason given'}",
                      detail=why or "no reason given")
    print(f"[{name}]: Crontab placed successfully.")


def reset_crontab(device, ssh):
    run(ssh, "crontab -r 2>/dev/null || true")
    print(f"[{device['name']}]: Crontab cleared")


def apply(device, ssh, network, info=None):
    lines = []
    for wifi_config in networks_for_device(device, network):
        lines += wifi_config.get("crontab", [])
    set_cron_jobs(device, ssh, lines)


if __name__ == "__main__":
    import sys
    from runner import run_steps
    sys.exit(run_steps([apply], description=__doc__))
