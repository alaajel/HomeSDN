# SPDX-License-Identifier: AGPL-3.0-only

"""Sets up a flashed AP again when it's back.

Flashing wipes an AP (data/applied.json marks it "_flashed"). Once the
status monitor sees it online again, and it has been up for a minute (its
first-boot setup is done), everything is applied to it like "Apply changes"
would, as a normal job. APs that are back at about the same time are set up
together in one job (it waits a little for ones that are almost ready).
Only one job runs at a time: while another one runs, it waits. A run that
fails is tried again later, a few times at most. The timers are settings
(firmware.setup_*, read on every check: a change applies at once):
    setup_wait_s     the AP's uptime before it's set up (its first boot finishing)
    setup_batch_s    wait this long at most for other flashed APs that are almost ready
    setup_retry_s    a failed setup is tried again after this
    setup_tries      tries at most state() says where each
flashed AP is (a way in, like the web interface, shows it). Turned off with settings
firmware.auto_apply.
"""
import threading
import time

import changes
import paths
import settings
from jobs import STEPS
from problem import coded
from runner import load_network

CHECK_EVERY = 10          # seconds


def timers():
    """(wait, batch, retry, tries) from settings firmware.setup_*."""
    f = settings.get("firmware")
    return f["setup_wait_s"], f["setup_batch_s"], f["setup_retry_s"], int(f["setup_tries"])


class AutoSetup(threading.Thread):
    def __init__(self, jobs, monitor, enabled):
        super().__init__(daemon=True)
        self.jobs, self.monitor, self.enabled = jobs, monitor, enabled
        self.tries = {}           # AP name -> (tries, time of the last one, flash time it was for)
        self.job_of = {}          # AP name -> id of the job that set it up last

    def run(self):
        while True:
            time.sleep(CHECK_EVERY)
            try:
                self.check()
            except Exception as e:    # never stop the thread
                print(f"auto setup: {e}", flush=True)

    def _flashed(self):
        """{AP name: flash time} of the flashed APs still in network.json (an AP
        removed meanwhile isn't waited for), and forget the others' tries."""
        names = {d["name"] for d in load_network(paths.CONFIG_PATH)["access-points"]}
        flashed = {n: v["_flashed"] for n, v in changes.load_applied().items() if "_flashed" in v and n in names}
        for d in (self.tries, self.job_of):
            for n in [n for n in d if n not in names]:
                del d[n]
        return flashed

    def check(self):
        if not self.enabled():
            return
        flashed = self._flashed()
        if not flashed:
            return
        job = self.jobs.current
        if job and job.status == "running":
            return                    # e.g. still flashing the next AP: later
        status = self.monitor.get()
        online = {s["name"]: s for s in status.get("devices", []) if s.get("online")}
        now = time.time()
        SETTLE, BATCH, RETRY_AFTER, MAX_TRIES = timers()
        # others almost ready (up, still settling): wait for them, to set them all up in one job
        soon = [n for n in flashed if n in online and 0 < SETTLE - (online[n].get("uptime") or 0) <= BATCH]
        if soon:
            return
        ready = []
        for name, when in flashed.items():
            s = online.get(name)
            if not s or (s.get("uptime") or 0) < SETTLE:
                continue
            tries, last, for_flash = self.tries.get(name, (0, 0, when))
            if for_flash != when:     # flashed again since: start counting again
                tries, last = 0, 0
            if tries >= MAX_TRIES or (tries and now - last < RETRY_AFTER):
                continue
            ready.append(name)
            self.tries[name] = (tries + 1, now, when)
        if not ready:
            return
        todo = {n: t for n, t in changes.detect(load_network(paths.CONFIG_PATH), list(STEPS), status).items()
                if n in ready}
        if not todo:
            return
        print(f"auto setup: {', '.join(ready)} back after flashing: applying the settings "
              f"(try {max(self.tries[n][0] for n in ready)} of {MAX_TRIES})", flush=True)
        try:
            job = self.jobs.start([], [], True, groups=changes.plan(todo, list(STEPS)))
            for n in ready:
                self.job_of[n] = getattr(job, "id", None)
        except RuntimeError:          # a job started meanwhile: not a try
            for n in ready:
                t, _, w = self.tries[n]
                self.tries[n] = (t - 1, 0, w)

    def state(self):
        """[{"name", "flashed", "state", "detail", "detail_code", "detail_params",
        "job"}] for every AP waiting to be set up after a flash."""
        flashed = self._flashed()
        status = {s["name"]: s for s in self.monitor.get().get("devices", [])}
        current = self.jobs.current
        busy = bool(current and current.status == "running")
        now = time.time()
        SETTLE, _, RETRY_AFTER, MAX_TRIES = timers()
        out = []
        for name, when in sorted(flashed.items(), key=lambda x: x[1]):
            s = status.get(name) or {}
            tries, last, for_flash = self.tries.get(name, (0, 0, when))
            if for_flash != when:
                tries, last = 0, 0
            job = self.job_of.get(name) if tries else None
            if not self.enabled():
                state, detail, why = "off", "automatic setup is off (Settings): use Apply changes", coded("auto_off")
            elif busy and job and current.id == job:
                state, detail, why = "applying", f"setting it up now (try {tries} of {MAX_TRIES})", \
                    coded("auto_applying", tries=tries, max=MAX_TRIES)
            elif not s.get("online"):
                state, detail, why = ("waiting", "rebooting with the new firmware", coded("auto_rebooting")) \
                    if s.get("reflashing") else ("waiting", "waiting for it to come back", coded("auto_waiting"))
            elif (s.get("uptime") or 0) < SETTLE:
                left = int(SETTLE - s["uptime"])
                state, detail, why = "settling", f"back, first-boot setup finishing (about {left} s)", \
                    coded("auto_settling", seconds=left)
            elif tries >= MAX_TRIES:
                state, detail, why = "gave up", f"{tries} tries failed: see the job log, then use Apply changes", \
                    coded("auto_gave_up", tries=tries)
            elif tries and now - last < RETRY_AFTER:
                left = int(RETRY_AFTER - (now - last))
                state, detail, why = "retry", f"the last try failed: trying again in {left} s", \
                    coded("auto_retry", seconds=left)
            elif busy:
                state, detail, why = "queued", "after the job that's running now", coded("auto_after_job")
            else:
                state, detail, why = "queued", "starting in a few seconds", coded("auto_starting")
            out.append({"name": name, "flashed": when, "state": state, "detail": detail,
                        "detail_code": why["code"], "detail_params": why["params"], "job": job})
        return out
