# SPDX-License-Identifier: AGPL-3.0-only

"""Rollback: an apply that cuts an AP off from the server is undone by the AP.

Before the first change on an AP, the server installs a small service on it
(server/config/ap/homesdn-rollback, /etc/init.d/homesdn-rollback) and prepares
it: the AP saves its settings (the files the apply steps change: /etc/config,
the discovery file, the crontab, whether usteer runs) and starts a watchdog.
While the steps run, the server tells the AP every few seconds that it's
still there. When they are done and something changed that could cut the AP
off (its network, firewall, ...: not only wifi, its name, usteer, cron or
discovery, see SAFE), the server waits for the network to settle, connects
again with a new connection (as it reaches the AP from now on) and confirms;
otherwise it asks over the connection it has, at once. The saved settings
are then dropped.

The AP puts the saved settings back and restarts its network by itself:
  - when it doesn't hear from the server for apply.rollback_s seconds
    (settings.json): a firewall that blocks SSH, a VLAN that cuts off the
    control plane, a wrong address, the server stopped in the middle, ...
  - when it restarts before the changes were confirmed (it boots with the
    saved settings)
  - when a step fails while the AP still answers (an apply is all or nothing)
  - when discovery (umdns) ran before and doesn't any more (the AP couldn't
    be found again)
The AP's changes then stay pending: fix the settings and apply again.

apply.rollback_s 0 turns this off (a change that moves an AP to another
address the server doesn't know yet can't be confirmed: it is undone).
"""
import threading
import time
from pathlib import Path

from data_format import SETTINGS
from problem import Problem
from uci_util import run

SCRIPT = Path(__file__).resolve().parents[1] / "config" / "ap" / "homesdn-rollback"
REMOTE = "/etc/init.d/homesdn-rollback"
ALIVE = "/tmp/homesdn-rollback/alive"
SETTINGS_PATH = Path(__file__).resolve().parents[2] / "data" / "settings.json"

DEFAULT_SECONDS = 90
ALIVE_EVERY = 10          # seconds between telling the AP the server is still there
SETTLE = 15               # after a network or wifi change: they go on in the background after the reload returns
SETTLE_QUICK = 3          # after other changes (firewall, discovery, cron, usteer): done when their reload returns
SLOW = {"network", "wireless"}
# what can't cut the AP off from the server (as the AP's "same" names it): wifi (the
# server reaches it by cable, on the control plane), its name, usteer, cron jobs, and
# discovery ("check" itself tells when umdns stopped). Only these changed: the AP is
# checked over the connection the server has, without waiting or reconnecting.
# Anything else, or not named (an older script), gets the full check.
SAFE = {"wireless", "system", "usteer", "crontabs/root", "umdns", "umdns/homesdn.json"}
RESTORE_TAKES = 45        # the AP putting its settings back and restarting its network


def seconds():
    """apply.rollback_s from settings.json (read each time, so it also counts
    for the command line scripts); 0: no rollback."""
    try:
        value = SETTINGS.read(SETTINGS_PATH).get("apply", {}).get("rollback_s", DEFAULT_SECONDS)
    except (OSError, ValueError, AttributeError):
        return DEFAULT_SECONDS
    if isinstance(value, bool) or not isinstance(value, (int, float)) or value < 0:
        return DEFAULT_SECONDS
    return int(value)


def install(ssh):
    """Put the rollback service on the AP (only when it isn't the same already)."""
    text = SCRIPT.read_text()
    if run(ssh, f"cat {REMOTE} 2>/dev/null") == text:
        return
    stdin, stdout, _ = ssh.exec_command(f"cat > {REMOTE}.new && chmod 755 {REMOTE}.new && "
                                        f"mv {REMOTE}.new {REMOTE} && {REMOTE} enable && echo ok", timeout=60)
    stdin.write(text)
    stdin.channel.shutdown_write()
    out = stdout.read().decode(errors="replace")
    if "ok" not in out:
        raise Problem("rollback_install", f"can't install the rollback service: {out.strip() or 'no answer'}",
                      detail=out.strip() or "no answer")


def prepare(device, manager):
    """Save the AP's settings and start its watchdog. Returns a Guard (None
    when rollback is off)."""
    secs = seconds()
    if not secs:
        return None
    name = device["name"]
    ssh = manager.get_session_by_device(device)
    install(ssh)
    out = run(ssh, f"{REMOTE} prepare {secs}", timeout=60).strip()
    if not out.startswith("rollback-pending"):
        raise Problem("rollback_prepare", f"{name}: can't save its settings to go back to: {out or 'no answer'} "
                      "(nothing was changed; apply.rollback_s 0 applies without a rollback)",
                      ap=name, detail=out or "no answer")
    if out == "rollback-pending (kept)":
        print(f"[{name}]: the last apply wasn't confirmed: the settings from before it stay the ones to go back to")
    print(f"[{name}]: settings saved: it goes back to them by itself if the server loses it for {secs} s")
    return Guard(device, manager, secs)


class Guard:
    """An AP with a rollback pending: tells it the server is still there, then confirms the
    changes, or undoes them."""

    def __init__(self, device, manager, secs):
        self.name, self.host = device["name"], device["host"]
        self.manager, self.seconds = manager, secs
        self.heard = time.monotonic()      # the last time the AP heard from the server
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._alive, daemon=True)
        self._thread.start()

    def _alive(self):
        while not self._stop.wait(ALIVE_EVERY):
            try:
                run(self.manager.get_session(self.host), f"touch {ALIVE}", timeout=10)
                self.heard = time.monotonic()
            except Exception:
                pass                       # not reachable now: the AP's timer runs

    def _end(self):
        self._stop.set()
        self._thread.join(15)

    def _deadline(self):
        """Until when the AP still waits for the server (a little before)."""
        return self.heard + self.seconds - 10

    def confirm(self):
        """verify(), then commit(): the changes stay. Raises when they were undone."""
        self.verify()
        self.commit()

    def verify(self):
        """The steps are done: when something changed that could cut the AP off
        (the network, the firewall, ...: not in SAFE), wait for the network to
        settle, then check over a new connection (the way the server reaches
        the AP from now on) that the changes can be confirmed. Nothing like
        that changed: checked over the connection it has, at once. The AP
        still keeps its saved settings (commit() drops them). Undoes the
        changes (raises) when that doesn't work."""
        try:
            out = run(self.manager.get_session(self.host), f"{REMOTE} same", timeout=30).split()
        except Exception:
            out = ["changed"]             # not known: the long wait
        what = set(out[1:])               # the changed configs (none named: an older script, the long wait)
        if out == ["same"] or (what and what <= SAFE):
            try:
                out = run(self.manager.get_session(self.host), f"{REMOTE} check", timeout=30).strip()
            except Exception:
                out = None                # lost meanwhile after all: the full check below
            if out is not None:
                if out in ("ok", "no rollback pending"):
                    print(f"[{self.name}]: " + (f"only {', '.join(sorted(what))} changed: can't cut it off, "
                                                 "no reconnect needed" if what else "nothing changed"))
                    return
                self._refused(out)        # (always raises)
        else:
            time.sleep(SETTLE if not what or what & SLOW else SETTLE_QUICK)   # still telling the AP the server is there
        self.manager.close_session(self.host)
        while True:
            try:
                out = run(self.manager.get_session(self.host), f"{REMOTE} check", timeout=30).strip()
                break
            except Exception as e:
                if time.monotonic() + 8 > self._deadline():
                    self._undone(f"the server can't reach it at {self.host} after the changes: "
                                 f"{str(e) or type(e).__name__}", asked=False)
                time.sleep(3)
        if out in ("ok", "no rollback pending"):
            print(f"[{self.name}]: reachable at {self.host} after the changes")
        else:
            self._refused(out)

    def commit(self):
        """Keep the changes: the AP drops its saved settings."""
        self._end()
        try:
            out = run(self.manager.get_session(self.host), f"{REMOTE} confirm", timeout=30).strip()
        except Exception as e:
            self._undone(f"the server lost it before confirming: {str(e) or type(e).__name__}", asked=False)
        if out in ("confirmed", "no rollback pending"):
            print(f"[{self.name}]: changes confirmed")
        else:
            self._refused(out)

    def _refused(self, out):
        if out == "rolled-back":
            self._undone("it didn't hear from the server in time", asked=True)
        if out == "umdns stopped":
            self._undo("discovery (umdns) stopped: the server couldn't find it again")
        self._undo(f"it didn't confirm the changes: {out or 'no answer'}")

    def undo(self, why):
        """Put the AP's saved settings back (another AP failed). Always raises."""
        self._undo(why)

    def fail(self, error):
        """A step failed: the changes made so far are undone. Always raises."""
        self._end()
        self._undo(f"a step failed: {error}")

    def _undo(self, why):
        """Ask the AP to put the saved settings back now (when it answers)."""
        try:
            out = run(self.manager.get_session(self.host), f"{REMOTE} rollback", timeout=30).strip()
            asked = out == "rolling-back"
        except Exception:
            asked = False
        self._undone(why, asked)

    def _undone(self, why, asked):
        """Wait for the AP to be back with its saved settings, say how it went, raise."""
        self._end()
        if asked:
            print(f"[{self.name}]: {why}: it puts its previous settings back")
            wait_until = time.monotonic() + RESTORE_TAKES
        else:
            left = max(0, int(self._deadline() + 10 - time.monotonic()))
            print(f"[{self.name}]: {why}: it puts its previous settings back by itself "
                  f"(in about {left} s); waiting for it")
            wait_until = self._deadline() + 10 + RESTORE_TAKES
        self.manager.close_session(self.host)
        time.sleep(max(0, min(wait_until - time.monotonic(), 20)))
        state, give_up = "", wait_until + 60
        while time.monotonic() < give_up:
            try:
                state = run(self.manager.get_session(self.host), f"{REMOTE} state", timeout=15).strip()
                if not state.startswith("rollback-pending"):
                    break
            except Exception:
                self.manager.close_session(self.host)
            time.sleep(5)
        if state.startswith("rolled-back"):
            print(f"[{self.name}]: back with its previous settings (the changes stay pending)")
            raise Problem("ap_rolled_back", f"{self.name}: {why}: its previous settings are back",
                          ap=self.name, why=why)
        print(f"[{self.name}]: not answering at {self.host} after the rollback time: check it "
              "(power, cable); it also goes back to its previous settings when it restarts")
        raise Problem("ap_rollback_unknown", f"{self.name}: {why}: not answering since", ap=self.name, why=why)
