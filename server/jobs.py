# SPDX-License-Identifier: AGPL-3.0-only

"""Runs the network/ scripts' steps (through runner.py: every AP at once,
each with its own steps) in the background and keeps their output, and each
AP's state, so the GUI can show it live."""
import contextlib
import itertools
import sys
import threading
import time
import traceback

import paths
import apply as apply_script
import progress
import changes
import wifi_partial
from runner import _run_device, all_or_nothing, connect, load_network, run_each, select_devices
from ssh_manager import SSHSessionManager
from problem import Busy, Problem, coded

# step name -> function, in the same order apply.py runs them
STEPS = {fn.__module__: fn for fn in apply_script.STEPS}


class _ThreadOutput:
    """sys.stdout for the whole server: what a job's thread prints goes into
    that job's log, everything else (the status monitor, the history tracker,
    ...) to the terminal as usual. Threads a job starts (the scripts update
    the APs in parallel) count as the job's too."""

    def __init__(self, real):
        self.real = real
        self.targets = {}          # thread ident -> job

    def target(self):
        return self.targets.get(threading.get_ident())

    def write(self, text):
        return (self.target() or self.real).write(text)

    def flush(self):
        t = self.target()
        (t or self.real).flush()

    def __getattr__(self, name):           # encoding, isatty, ... of the terminal
        return getattr(self.real, name)

    @contextlib.contextmanager
    def to(self, job):
        """Send this thread's output (and its new threads') to job."""
        me = threading.get_ident()
        self.targets[me] = job
        try:
            yield
        finally:
            self.targets.pop(me, None)


OUTPUT = None


def _install_output():
    """Put the thread-aware stdout in place (once), and let new threads
    inherit the job output of the thread that created them."""
    global OUTPUT
    if OUTPUT is not None:
        return
    OUTPUT = _ThreadOutput(sys.stdout)
    sys.stdout = OUTPUT
    init, run = threading.Thread.__init__, threading.Thread.run

    def thread_init(self, *a, **kw):
        init(self, *a, **kw)
        self._job_output = OUTPUT.target()

    def thread_run(self):
        job = getattr(self, "_job_output", None)
        if job is None:
            return run(self)
        with OUTPUT.to(job):
            return run(self)

    threading.Thread.__init__ = thread_init
    threading.Thread.run = thread_run


class Job:
    def __init__(self, job_id, steps, devices, skip_unreachable, groups=None):
        self.id = job_id
        self.steps = steps
        self.devices = devices
        # [{"steps": [...], "devices": [...]}]: which steps on which APs (all of them at once)
        self.groups = groups or [{"steps": steps, "devices": devices}]
        # {AP name: {"state": waiting / running / ok / failed / unreachable / undone, "error"}}: the page's tabs
        self.aps = {}
        self.skip_unreachable = skip_unreachable
        self.status = "running"
        self.exit_code = None
        self.started = time.time()
        self.finished = None
        self._chunks = []
        self._lock = threading.Lock()
        self.progress = None        # {"label", "code", "params", "value" 0..1, "busy", "failed"} for firmware jobs
        self.task_name = None       # a task's {"code", "params"} (its title is in steps)

    # file-like, used as stdout while the scripts run
    def write(self, text):
        with self._lock:
            self._chunks.append(text)
        return len(text)

    def flush(self):
        pass

    def log(self):
        with self._lock:
            return "".join(self._chunks)

    def to_dict(self, offset=0):
        log = self.log()
        return {
            "id": self.id, "steps": self.steps, "devices": self.devices, "groups": self.groups,
            "skip_unreachable": self.skip_unreachable,
            "status": self.status, "exit_code": self.exit_code,
            "started": self.started, "finished": self.finished,
            "log": log[offset:], "offset": len(log), "progress": self.progress, "task": self.task_name,
            "aps": {n: dict(s) for n, s in list(self.aps.items())},
        }

    def ap_state(self, name, state, error=None):
        self.aps[name] = {"state": state, **({"error": str(error) or type(error).__name__} if error else {})}


class JobRunner:
    """One job at a time. What it prints goes into its log (only its own
    threads' output: see _ThreadOutput)."""

    def __init__(self, on_finish=None):
        _install_output()
        self.jobs = {}
        self.current = None
        self._ids = itertools.count(1)
        self._lock = threading.Lock()
        self.on_finish = on_finish

    def start(self, steps, devices, skip_unreachable=False, groups=None):
        """Run steps on devices, or (groups) different steps on different devices."""
        if groups:
            # the steps involved, for display and the check below ("wifi:<name>" counts as wifi)
            steps = [s for s in STEPS if any(s == x.split(":")[0] for g in groups for x in g["steps"])]
            devices = [d for g in groups for d in g["devices"]]
        unknown = [s for s in steps if s not in STEPS]
        if unknown or not steps:
            raise Problem("steps_unknown", f"unknown or no steps: {unknown or steps}", steps=unknown or steps)
        with self._lock:
            if self.current and self.current.status == "running":
                raise Busy("job_running", "another job is still running")
            job = Job(next(self._ids), steps, devices, skip_unreachable, groups)
            self.jobs[job.id] = job
            self.current = job
        threading.Thread(target=self._run, args=(job,), daemon=True).start()
        return job

    def start_task(self, title, devices, fn, code=None, **params):
        """Run fn() in the background like an apply job (one job at a time),
        with its output in the job's log. fn returns True when it worked.
        code, params: the title for the page to say in the user's language."""
        with self._lock:
            if self.current and self.current.status == "running":
                raise Busy("job_running", "another job is still running")
            job = Job(next(self._ids), [title], list(devices), False)
            job.task = fn
            job.task_name = coded(code, **params) if code else None
            self.jobs[job.id] = job
            self.current = job
        threading.Thread(target=self._run, args=(job,), daemon=True).start()
        return job

    def start_commit(self, network, old, groups, on_success):
        """Apply edits that aren't in network.json yet (pending.py) all or
        nothing: groups ({"steps", "devices"}) for the APs they change, with
        network (the edited config). Only when every one of them kept the
        changes is on_success() called (it writes network.json); otherwise
        they all go back and network.json stays (old: as it is)."""
        steps = [s for s in STEPS if any(s == x.split(":")[0] for g in groups for x in g["steps"])]
        with self._lock:
            if self.current and self.current.status == "running":
                raise Busy("job_running", "another job is still running")
            job = Job(next(self._ids), steps, [d for g in groups for d in g["devices"]], False, groups)
            job.commit = (network, old, on_success)
            self.jobs[job.id] = job
            self.current = job
        threading.Thread(target=self._run, args=(job,), daemon=True).start()
        return job

    def _run(self, job):
        if getattr(job, "commit", None):
            ok = False
            with OUTPUT.to(job):
                try:
                    ok = self._commit(job, *job.commit)
                except Exception:
                    job.write(traceback.format_exc())
            job.exit_code = 0 if ok else 1
            job.status = "ok" if ok else "failed"
            job.finished = time.time()
            if self.on_finish:
                self.on_finish(job)
            return
        if getattr(job, "task", None):
            ok = False
            job.progress = {"label": "starting", **coded("progress_starting"), "value": 0.0, "busy": True}
            progress.set_sink(lambda label, value, busy, code, params: setattr(
                job, "progress", {"label": label, **coded(code, **params), "value": round(value, 4), "busy": busy}))
            with OUTPUT.to(job):
                try:
                    ok = job.task()
                except Exception as e:
                    print(f"Error: {e}")
                finally:
                    progress.set_sink(None)
            if ok:
                job.progress = {"label": "done", **coded("progress_done"), "value": 1.0, "busy": False}
            elif job.progress:       # where it stopped (its code stays), "failed": true
                job.progress = {**job.progress, "label": f"failed: {job.progress['label']}", "busy": False, "failed": True}
            job.exit_code = 0 if ok else 1
            job.status = "ok" if ok else "failed"
            job.finished = time.time()
            if self.on_finish:
                self.on_finish(job)
            return
        code = 2
        with OUTPUT.to(job):
            try:
                code = self._run_all(job)
            except Exception:
                job.write(traceback.format_exc())
        job.exit_code = code
        job.status = "ok" if code == 0 else "failed"
        job.finished = time.time()
        if self.on_finish:
            self.on_finish(job)

    def _commit(self, job, network, old, on_success):
        """The edits on every AP they change, all or nothing (start_commit)."""
        steps = {n: g["steps"] for g in job.groups for n in g["devices"]}
        devices = {d["name"]: d for d in network["access-points"]}
        targets = [devices[n] for n in steps]
        print(f"applying the pending changes to {', '.join(steps)}: all of them keep them, or none does")
        manager = SSHSessionManager()
        for name in steps:
            job.ap_state(name, "waiting")
        try:
            unreachable = {}
            if connect(manager, targets, unreachable=unreachable) is None:
                for name, e in unreachable.items():
                    job.ap_state(name, "unreachable", e)
                print("Nothing was changed: the changes stay pending. Every AP they change must be "
                      "reachable to apply them.")
                return False
            for name in steps:
                job.ap_state(name, "running")
            errors, kept, failed = all_or_nothing([(devices[n], _step_functions(steps[n])) for n in steps],
                                          network, manager)
            for name in steps:
                # one failed: every AP is back on its old settings (all or nothing)
                job.ap_state(name, "failed" if name in failed else "undone" if errors else "ok", errors.get(name))
            if errors and kept:
                # failed while being confirmed, after the others were: they get the old settings again
                print(f"{', '.join(kept)} kept the changes before {', '.join(errors)} failed: "
                      "applying the previous settings to them again")
                before = {d["name"]: d for d in old["access-points"]}
                for name in kept:
                    if name in before:
                        try:
                            _run_device(_step_functions(steps[name]), old, before[name], manager)
                        except Exception as e:
                            print(f"[{name}]: ERROR {e}")
            if errors:
                others = [n for n in errors if n not in failed]
                print(f"done: {', '.join(failed)} failed, so the changes were undone on every AP"
                      + (f" ({', '.join(others)} too)" if others else "")
                      + ". network.json wasn't changed; the changes stay pending: fix them and apply again")
                return False
        finally:
            manager.close_all()
        on_success()
        for g in job.groups:
            changes.record(network, g["devices"], g["steps"])
        print(f"done: every AP kept the changes ({', '.join(steps)}); saved to network.json")
        return True

    def _run_all(self, job):
        """Every AP at once, each with its own steps (job.groups): APs that
        need different steps don't wait for each other. Then remember what
        was applied to which APs. Returns an exit code (0: all done)."""
        try:
            network = load_network(paths.CONFIG_PATH)   # the config this run uses
            todo = {}                                     # AP name -> its steps, in order
            for g in job.groups:
                for d in select_devices(network, g["devices"]):
                    todo.setdefault(d["name"], [])
                    todo[d["name"]] += [s for s in g["steps"] if s not in todo[d["name"]]]
        except (OSError, ValueError) as e:
            print(f"Error: {e}")
            return 2
        by_name = {d["name"]: d for d in network["access-points"]}
        for name in todo:
            job.ap_state(name, "waiting")
        if len(job.groups) > 1:
            print("each AP gets its own steps, all at the same time:")
            for name, steps in todo.items():
                print(f"  {name:<15} {', '.join(steps)}")
        devices = [by_name[n] for n in todo]
        manager = SSHSessionManager()
        try:
            failed = {}
            reachable = connect(manager, devices, job.skip_unreachable, failed)
            if reachable is None:
                for name, e in failed.items():
                    job.ap_state(name, "unreachable", e)
                return 1
            skipped = [d["name"] for d in devices if d not in reachable]
            for name in skipped:
                job.ap_state(name, "unreachable", failed.get(name))
            errors = run_each([(d, _step_functions(todo[d["name"]])) for d in reachable], network, manager,
                              report=job.ap_state)
        finally:
            manager.close_all()
        ok = [d["name"] for d in reachable if d["name"] not in errors]
        for name in ok:
            changes.record(network, [name], todo[name])
        print(f"done: {len(ok)} updated, {len(errors)} failed, {len(skipped)} unreachable")
        for name, e in errors.items():
            print(f"  failed:      {name}: {e}")
        for name in skipped:
            print(f"  unreachable: {name}")
        return 1 if errors or skipped else 0

    def get(self, job_id):
        return self.jobs.get(job_id)


def _step_functions(names):
    """Step names ("vlans", "wifi:<network>", ...) -> the step functions (the
    wifi networks as one step)."""
    steps = []
    wifi_names = [s[5:] for s in names if s.startswith("wifi:")]
    for s in names:
        if s.startswith("wifi:"):
            if s[5:] == wifi_names[0]:          # one step for all the changed networks
                steps.append(wifi_partial.make_step(wifi_names))
        else:
            steps.append(STEPS[s])
    return steps
