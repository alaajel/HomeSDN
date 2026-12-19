# Apply steps

**Apply** makes the APs match `network.json` in steps, each a script in
`server/network/`. The scripts are the same whether the server runs them (a
job) or someone runs them from the command line
([Command line](command-line.md#applying-to-the-aps)).

| Step | Script | Sets on the AP |
|---|---|---|
| `hostname` | `hostname.py` | the AP's name |
| `vlans` | `vlans.py` | switch / bridge VLANs on the ports (the VLANs' rules, or the AP's custom `ports`), the AP's addresses, discovery |
| `firewall` | `firewall.py` | the firewall zones, each with its VLANs' interfaces (after `vlans`: they exist then); other zones go, with the forwardings, rules and redirects that use them |
| `wifi` | `wifi.py` | the wifi networks (one section per band) |
| `radios` | `radios.py` | country, channel, width, transmit power |
| `usteer` | `usteer.py` | band steering and roaming |
| `crontab` | `crontab.py` | the wifi networks' cron jobs |

The list, in the order they run, is `STEPS` in `server/network/apply.py`.

## A step

A step is a function:

```python
def apply(device, ssh, network, info=None):
    ...
```

| Argument | Is |
|---|---|
| `device` | the AP from `network.json` (`name`, `host`, `addresses`, ...) |
| `ssh` | an open SSH connection to it (paramiko) |
| `network` | the whole `network.json` (read with `runner.load_network()`) |
| `info` | what `device_info.get_device_info()` found on the AP (ports, switch type, which radio is which band); read on demand when `None` |

What it must do:

- **Read first, change only what differs.** Read the AP's current settings,
  change only what's different, so a second run changes nothing.
- **Reload only what changed.** With `uci_util`: take a `snapshot()` before,
  make the changes, then `commit_if_changed()`: it commits and reloads only
  when something changed, and drops the no-op changes otherwise.
- **Quote every value** that goes into a command with `q()`.
- **Print what it does**, starting with `[<AP name>]`: it's the job's log the
  user reads.
- **Raise on failure** with a message for the user; the runner reports it for
  that AP and carries on with the others.

At the end of the script, so it also runs on its own:

```python
if __name__ == "__main__":
    import sys
    from runner import run_steps
    sys.exit(run_steps([apply], description=__doc__))
```

## runner.py

Loads `network.json`, connects, and runs steps on the APs in parallel.

| Function | Does |
|---|---|
| `run_steps(steps, argv=None, description=None)` | the command line: `[device names...] [--skip-unreachable] [--jobs N] [--config FILE]`; returns an exit code |
| `load_network(path)` | `network.json`, read through `data_format` (the version is checked), with each AP's `host` filled in |
| `ensure_config(path)` | makes `data/network.json` from the defaults (`defaults.py`) when it's missing |
| `select_devices(network, names)` | all APs, or the named ones (an unknown name is an error) |
| `connect(manager, devices, skip_unreachable)` | connects to every AP first; the reachable ones, or `None` if one failed and not skipping |
| `run_on_devices(steps, network, devices, manager, jobs=0)` | every step on every AP, `jobs` APs at a time (0: all at once); `{AP name: error}` |
| `run_each(device_steps, network, manager, jobs=0, report=None)` | each AP its own steps (`[(device, [steps])]`), all at once: APs that need different steps don't wait for each other (the server's apply jobs); `report(name, state, error)` gets `running`, then `ok` or `failed`; `{AP name: error}` |
| `connect(manager, devices, skip_unreachable=False, unreachable=None)` | connects to all first; the reachable ones, or `None` when one failed (without `skip_unreachable`); `unreachable` (a dict) gets `{name: error}` |
| `all_or_nothing(device_steps, network, manager)` | each AP its own steps, all at once: every AP is checked (`Guard.verify()`), then all are confirmed, or all undone when one failed; `(errors, kept, failed)`. Applying pending changes uses it (`jobs.start_commit()`) |

The output of APs running in parallel is kept apart line by line
(`_DeviceOutput`), so the log stays readable.

Each AP's steps are wrapped in a rollback (`rollback.py`): prepared before the
first step, confirmed after the last, undone when a step raises.

## rollback.py

An apply that cuts an AP off is undone by the AP. The AP side is
`server/config/ap/homesdn-rollback`, a procd init script that `install(ssh)`
copies to `/etc/init.d/` (only when it differs) and enables. Its commands:

| Command | Does |
|---|---|
| `prepare SECONDS` | saves `/etc/config`, `/etc/umdns/homesdn.json`, `/etc/crontabs/root` and whether usteer is enabled (`/etc/homesdn-rollback/`, on flash) and starts the watchdog; when a rollback is already pending (an apply that was never confirmed), keeps the older saved settings |
| `same` | `same` when nothing changed since `prepare`, else `changed` and what did (`changed network firewall`: uci configs by name, `crontabs/root`, `umdns/homesdn.json`, `usteer`) |
| `check` | `ok` when the changes can be confirmed (`umdns stopped` when discovery ran before and doesn't now) |
| `confirm` | `check`, then drops the saved settings (`confirmed`) |
| `rollback` | the watchdog puts the saved settings back now |
| `state` | `rollback-pending`, `rolled-back TIME` or `none` |

The watchdog runs as a plain `sh` (not through `rc.common`, which holds the
service's lock while a command runs). It puts the settings back when
`/tmp/homesdn-rollback/alive` isn't touched for `SECONDS`, then sends a
`config.change` event for every uci config that differed (what
`reload_config` does) and restarts the network, firewall, umdns, cron and
usteer. At boot (`START=11`, before the network), settings that were never
confirmed (`/etc/homesdn-rollback/rollback-pending` still there, e.g. the AP was switched
off during an apply) are put back. A restore deletes `/etc/homesdn-rollback/`
only when it's done, so one cut short is done again at the next boot.

| Function | Does |
|---|---|
| `seconds()` | `apply.rollback_s` from `data/settings.json` (0: off) |
| `prepare(device, manager)` | installs it and saves the settings; a `Guard`, or `None` when off. Raises `rollback_prepare` when the AP can't save its settings (nothing was changed) |
| `Guard.confirm()` | `verify()` then `commit()` |
| `Guard.verify()` | after the steps: when something changed that could cut the AP off (anything not in `SAFE`: `wireless`, `system`, `usteer`, `umdns`, the crontab and the discovery file; or the AP didn't name what), waits (`SETTLE`, 15 s, when `network` or `wireless` changed: they go on in the background after their reload returns; `SETTLE_QUICK`, 3 s, for the rest), reconnects from scratch and asks the AP (`check`). Only `SAFE` ones, or nothing: asks over the connection it has, at once (the full check if that connection is gone). Undoes when the AP doesn't say `ok`. The AP still keeps its saved settings |
| `Guard.commit()` / `Guard.undo(why)` | the AP drops its saved settings (`confirm`) / puts them back |
| `Guard.fail(error)` | a step raised: undoes now (or waits for the AP to do it) |

While a rollback is pending, a thread touches `alive` every `ALIVE_EVERY` s over its own
channel. An undo waits for the AP to be back and raises `ap_rolled_back`
(previous settings back) or `ap_rollback_unknown` (not answering); either way
the AP is listed as failed, so its changes stay pending.

## uci_util.py

| Function | Does |
|---|---|
| `q(value)` | a value as one shell word, safe for any text (quotes, `$`, `;`) |
| `run(ssh, cmd, timeout=180)` | runs a command, returns its output; raises on a timeout |
| `run_script(ssh, cmds)` | several commands as one script (one round trip) |
| `snapshot(ssh, config)` | a uci config as it is now, uncommitted changes included |
| `parse_uci_show(text)` | `uci show` output as `{section: {"_type": type, option: value}}` |
| `commit_if_changed(device, ssh, config, before, reload_cmd)` | commits and runs `reload_cmd` when the config differs from `before`, else reverts; `True` when it changed |

## ssh_manager.py

`SSHSessionManager` keeps one connection per AP, shared by the status
monitor, jobs and the rest: `get_session(host)` (reconnects if it dropped),
`connect_all(devices)`, `close_session(host)`, `close_all()`. It logs in with
the server's key and checks the AP's host key against `data/ssh/known_hosts`
(`known_hosts.py`).

## What needs applying

`server/changes.py` decides which steps are pending for which AP (the
*Apply changes* button). After a step runs, `record()` keeps a fingerprint of
exactly the part of `network.json` that step used for that AP
(`step_inputs()`) in `applied.json`. A step is pending when its fingerprint
differs, it never ran, or the AP looks reset or was flashed. Wifi is tracked
per band of each network (`wifi:<section>`), so one changed network only
re-applies that one ([Core modules > changes](core-modules.md#changespy)).

## Adding a step

1. Write the script in `server/network/` with its `apply()` (above).
2. Add it to `STEPS` in `server/network/apply.py`, where it should run.
3. In `server/changes.py`: what it reads, in `step_inputs()`, and why it's
   pending, in `REASONS`.
4. Its name on the Apply page: `STEP_LABELS` in `web-ui/static/js/core.js`.
5. Describe it in [How it works](how-it-works.md#applying) and the
   [User manual](user-manual.md#apply).
