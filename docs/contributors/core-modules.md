# Core modules

The modules in `server/` that the `Server` class builds on. Each reads and
writes its files through `data_format` ([Data files](data-files.md)).

## problem.py

`server/network/problem.py`: errors and statuses with a code, so a page can say
them in the user's language. The English stays (the logs, the command line,
API users, and the page when it doesn't know a code).

| Name | Is |
|---|---|
| `Problem(code, message, **params)` | a `ValueError` (400 on the web) with `.code` and `.params` |
| `Problem.several(problems, heading)` | one error for a list of them (`.items`, each with its code) |
| `Busy(code, message, **params)` | a `RuntimeError` for something running (a job) |
| `coded(code, **params)` | `{"code", "params"}`, for a status inside an answer (next to its text) |

A code is snake_case, says what happened (`wifi_password_length`,
`offline_timeout`), and keeps its meaning: a different meaning gets a new
code. Its params are the values the message shows, as data (names, numbers);
never English words. Each code needs its message in the page's language files
([Web interface > Languages](web-interface.md#languages)).

## auth.py

Users (`data/users.json`), sessions (`data/sessions.json`) and permissions.
Passwords are stored as scrypt hashes; a session token is random, and only
its hash is kept.

| Function | Does |
|---|---|
| `PERMISSIONS` | `{permission: what it allows}`; `admin` means all of them |
| `load_users()`, `save_users(users)` | `{name: {"hash", "permissions", "created"}}` |
| `list_users()` | `[{"name", "permissions", "created"}]`, no hashes |
| `add_user(name, password, permissions)` | a new user (name and password checked) |
| `first_admin(name, password)` | the first-run admin, only while there are no users |
| `set_password(name, password)`, `set_permissions(name, permissions)`, `remove_user(name)` | |
| `permissions_of(name)` | the user's permissions (a set; `admin`: all) |
| `allowed(name, perm)` | the user may do `perm` (`""`, login off: everything) |
| `parse_permissions(value)` | `"wifi, apply"` or a list, checked, as a sorted list |
| `hash_password(password)`, `check_password(password, stored)` | scrypt |
| `session_id(key)`, `token_session_id(token)` | the id a session is shown and ended by: the start of its stored hash |
| `min_password()` | the shortest password allowed (settings `login.min_password`) |
| `main(argv)` | the command line: users, passwords ([Command line](command-line.md#users)) |

**`Auth`**, one object in the server, thread safe:

| Method | Does |
|---|---|
| `login(address, name, password, agent="")` | a session token, or `None`; counts wrong passwords per address |
| `locked_for(address)` | seconds this address still has to wait (too many wrong passwords) |
| `start_session(name, address="", agent="")` | a new token for that user, remembering where it logged in from |
| `session_list(user=None)` | the live sessions of one user, or all: `id`, `user`, `created`, `last`, `expires`, `address`, `agent` |
| `session_user(sid)` | whose session that id is |
| `end_session(sid)` | logs out the session with that id |
| `end_user_sessions(user, keep_token=None)` | logs out every session of a user but one |
| `user_of(token)` | the user (`""` login off, `None` not logged in) |
| `user(token)` | the user of a valid session, extending it |
| `can(user, perm)` | the user may do `perm` |
| `logout(token)`, `refresh(token)` | ends a session; keeps one going after a password change |
| `needs_setup()`, `enabled()` | no users yet; a login is needed |
| `idle_seconds()`, `max_seconds()` | the session limits (settings `sessions.*`; `None`: no limit) |

A session ends when it's idle too long, too old, its user is removed, or the
user's password changes (each session keeps a fingerprint of the password
hash).

## settings.py

`data/settings.json`: defaults, limits and checks.

| Name | Does |
|---|---|
| `DEFAULTS` | every option and its default |
| `LIMITS` | `{"option.path": (lowest, highest)}` for the numbers |
| `RESTART_NEEDED` | the options only used after a restart (the listen addresses) |
| `load()` | the settings (read once; the file is made with the defaults if missing); missing options get their default |
| `get(*keys)` | one value: `get("sessions", "idle_hours")` |
| `validate(given, check_listen=None)` | checks new settings, returns the full set; an unknown option or a wrong type is an error |
| `save(new)` | writes them and uses them from now on (the server's id is kept); returns the restart-only options that changed |
| `running()`, `restart_pending()` | the restart-only values in use, and the ones saved since the start |

A new option: add it to `DEFAULTS` (and `LIMITS` for a number), read it with
`get()` where it's used (each time, so a change counts at once), show it on the
Settings page (`SETTINGS_GROUPS` in `app.js`), and document it in the
[Configuration reference](configuration.md#datasettingsjson).

## network_config.py

`data/network.json` for the server: read, check, save, and who may change what.

| Function | Does |
|---|---|
| `read_config()` | `network.json`, with each AP's `host` filled in |
| `check_shape(network)` | each part has the right type (`SHAPE`: an object, a list, text, ...); raises `Problem` `config_type_*` with the part's `path` |
| `validate_config(network)` | every rule `network.json` must follow; raises `Problem` (a `ValueError`) with the reason and its code |
| `write_config(network)` | checks, copies the wifi defaults into the networks that use them, keeps the old file as `network.json.bak`, writes |
| `required_permissions(old, new)` | which permissions a change needs (`vlans`, `wifi`, `channels`, ...); cron jobs need `admin` |
| `redact(network)`, `unredact(new, old)` | hides the wifi passwords (for users without `wifi`), and puts them back on save |
| `check_ap_types(new, old)` | an AP's type, once set, can't be changed or cleared (`ap_type_locked`; the AP found by name, or by address when renamed); a new one must be an OpenWrt device (when OpenWrt's servers answer) |
| `same_ssid_same_band(wifis)` | two enabled networks with the same SSID on one band of one AP |
| `validate_usteer(steer)` | usteer's option names and values |

A new rule: in `validate_config()`, a `Problem` with a new code and a message
that says what to fix; the page shows the same problem before saving when it
can. A new key: its type in `SHAPE` too.

## changes.py

What needs applying (the *Apply changes* button).

| Function | Does |
|---|---|
| `step_inputs(step, device, network)` | the part of `network.json` a step uses for one AP |
| `fingerprint(step, device, network)` | a hash of that |
| `record(network, device_names, steps)` | after an apply: these steps are done on these APs, with this config |
| `detect(network, steps, status, codes=None)` | `{AP name: {step: reason}}` for everything pending; `codes` (a dict) gets the same as `{"code", "params"}` |
| `plan(changes, steps)` | groups the APs that need the same steps into jobs |
| `load_applied()` | `data/applied.json`: `{AP name: {step: {"fp", "time"}}}` |
| `follow_names(old, new)` | a renamed AP keeps its record, a removed one loses it |
| `mark_adopted(name)` | an adopted AP: everything is to be set up |
| `wifi_steps(device, network)` | the AP's wifi entries, `wifi:<section>` per band of each network |

## network/openwrt_support.py

The OpenWrt versions HomeSDN works with. The minimum is `openwrt_min` in
`server/project.toml` (`"25.12"`: OWE transition mode's `owe_transition` option
is the newest thing HomeSDN uses), with `openwrt_min_why`; read each time, and
`MIN_VERSION` / `MIN_WHY` here when it isn't there. A feature that needs a newer
OpenWrt raises it.

| Function | Does |
|---|---|
| `parse(version)` | `(major, minor, patch)` from `"25.12.6"` or an AP's `"OpenWrt 25.12.6 r..."`; `"snapshot"`; `None` |
| `minimum()` | `(version, why)` from `project.toml` |
| `at_least(version, minimum)` | `True` / `False`, `None` when not known |
| `supported(version)`, `is_snapshot(version)` | too old or a SNAPSHOT: `False` (an unstable release, changing every day: only stable releases, `SNAPSHOT_WHY`) |
| `info()` | for the Firmware page (`firmware()`'s `"support"`): `{"min_version", "min_why"}` |

`service._version()` refuses a build or flash of a SNAPSHOT
(`openwrt_snapshot`) or below the minimum (`openwrt_too_old`).

## pending.py

Saved edits that aren't in `network.json` yet: `data/network.pending.json`
(`{"base", "config", "by", "time"}`). The edits are `diff(base, config)`, put
onto `network.json` as it is now (`merged()`), so what the server changed
meanwhile stays. Lists of named objects (`access-points`, `wifi-networks`) are
compared by name; other lists as a whole.

| Function | Does |
|---|---|
| `load()` | the file's data, or `None` |
| `store(base, config, who)` | keeps the edits (nothing pending when they're the same) |
| `clear()` | drops them |
| `merged(current, data=None)` | `current` with the edits on it |
| `diff(old, new)` / `patch(current, edits)` | `[(path, old, new)]` / applied to a copy (an object removed meanwhile isn't brought back) |
| `describe(current, new)` | the edits for the page: `[{"path", "key", "kind", "old", "new"}]`, passwords only `"secret": true`; `key` is the exact path (a named object as `{"name": n}`) |
| `get(root, path)` / `revert(current, new, path)` / `path_from(key)` | the value at a path / `new` with that one change undone / a `key` from the page back to a path |

## jobs.py

**`JobRunner`** runs one job at a time in the background:

| Method | Does |
|---|---|
| `start(steps, devices, skip_unreachable, groups=None)` | an apply job: steps on APs, or (`groups`) different steps on different APs, every AP at once with its own steps (`runner.run_each()`); records what was applied to each AP that finished |
| `start_commit(network, old, groups, on_success)` | applies pending changes all or nothing (`runner.all_or_nothing()`); every AP in `groups` must be reachable; `on_success()` (writes `network.json`) only when every AP kept them, then records what was applied |
| `start_task(title, devices, fn, code=None, **params)` | any other work (build, flash) as a job: `fn()` runs in the background and returns `True` when it went well; `code`, `params`: its title for the page (`task`) |
| `get(job_id)`, `current` | a job; the one running or last run |

A **`Job`** has `id`, `steps`, `devices`, `status` (`running`, `ok`, `failed`),
`aps` (each AP's state in an apply: `ap_state(name, state, error)`),
`progress` (for firmware jobs: `{"label", "code", "params", "value", "busy"}`,
with `"failed": true` where it stopped; the firmware code reports it with
`progress.report(label, fraction, code=..., **params)`), its log, and
`to_dict(offset)` (what the page reads). What a job's thread prints (and
the threads it starts) goes into its log; everything else goes to the
terminal.

## status.py

**`StatusMonitor`** reads every AP in the background and keeps the last
result:

| Method | Does |
|---|---|
| `get()` | `{"updated", "devices": [...]}`: each AP's model, OpenWrt version, uptime, radios and clients, usteer's state, its markers, or why it's offline |
| `refresh(force=False)` | reads now (`force`: offline APs too) |
| `poke()` | read again soon (after a save or a job) |
| `manager` | the shared `SSHSessionManager` |

| Function | Does |
|---|---|
| `parse_status(text)` | the output of the one script each read runs on an AP |
| `parse_stations(text)` | `iw dev X station dump` per client |
| `offline_reason(e)` | why an AP can't be reached: `(in plain words, the whole error, code)`; the codes: `offline_timeout`, `offline_no_route`, `offline_ssh_refused`, `offline_login_refused`, `offline_host_key`, `offline_other` |
| `band_of(freq)` | the band of a frequency |
