# Server API

`server/service.py` holds the `Server` class: everything HomeSDN can do, one
plain method per action, for any way in. The web interface only turns HTTP
requests into these calls; each method below names its request, and the
requests' bodies and answers are in
[Web interface and API](web-interface.md#the-http-api).

## The object

Made once, in `server/server.py`, with the running parts:

```python
Server(auth, monitor, jobs, tracker, auto_setup=None, beacon=None, discovery=None)
```

| Argument | Is |
|---|---|
| `auth` | `auth.Auth`: users, sessions, permissions |
| `monitor` | `status.StatusMonitor`: the APs' status, and the SSH connections (`monitor.manager`) |
| `jobs` | `jobs.JobRunner`: apply, build and flash jobs |
| `tracker` | `tracker.Tracker`: the client move history |
| `auto_setup` | `auto_setup.AutoSetup`: setting flashed and adopted APs up again (optional) |
| `beacon` | `beacon.BeaconRequester`: told about new settings (optional) |
| `discovery` | `discovery.Discovery`: finding new APs (optional; without it the discovery methods say it isn't running) |

## Conventions

**`user`**, the first argument of every method that acts for someone:

| `user` | Means |
|---|---|
| a name | that logged-in user |
| `""` | login is off (started with `--no-login` and no users yet): every permission is allowed |
| `None` | not logged in: only the login, setup, `me` and public methods work |

**Answers**: plain data (dicts, lists, strings, numbers), ready to be sent as
JSON. A few return a file path or a tuple for the way in to send.

**Errors**: a method raises one of these; the web interface turns each into an
HTTP status. Messages are in English and say what's wrong and what to do. Each
error also has a `.code` and `.params` (`server/network/problem.py`), so a page
can say it in the user's language: raise `Problem("wifi_password_length",
"wifi home: the password needs ...", wifi="home")` rather than a bare
`ValueError` (`Problem` is one). `Problem.several(problems, heading)` is one
error for a list of them (`.items`); `Busy(code, message)` is the
`RuntimeError` for a running job. A request value of the wrong type gets a
code too: `_number()` (`number_invalid`) and `_names()` (`names_invalid`) in
`service.py`, `check_shape()` for `network.json` (`config_type_*`). An error
from outside (`OpenWrtError`, `FlashError`) can carry a code the same way; an
AP that can't be reached gets the offline code (`status.offline_reason()`) as
its `reason` param.

**Statuses** in an answer that worked are the same idea: a text a person reads
(why an AP is offline, why it needs applying, a job's progress, a discovery
event) has its English, and a code with its values beside it, made by
`problem.coded(code, **params)` (`{"code", "params"}`): a field `x` gets
`x_code` and `x_params`, a list of texts a list of codes. A status that's one
value (a job's `status`, an automatic setup's `state`) is a code by itself:
one word, snake_case (`gave_up`). When you add a text to an answer, add its
code, and its message to the language files
([Web interface > Languages](web-interface.md#languages)).

| Raises | When | HTTP |
|---|---|---|
| `Forbidden` | the user lacks the permission (`.perms`: the permissions that would do) | 403 |
| `NotFound` | no such job, session, image, page, or found AP | 404 |
| `Unavailable` | something outside didn't answer: OpenWrt's servers, or discovery isn't running | 502 |
| `LoginFailed` | a login or setup refused; `.reason`: `locked` (too many wrong passwords), `wrong`, `closed` (no setup now) | 429, 401, 403 |
| `Problem` (a `ValueError`) | a bad request: a value that isn't allowed, an unknown AP or user, nothing to do | 400 |
| `Busy` (a `RuntimeError`) | another job is running | 400 |

**Permissions** are checked inside each method, never only in the way in:
`self.need(user, "a", "b")` raises `Forbidden` unless the user has one of
them; `self.can(user, "a")` answers yes or no. The permissions:
[How it works](how-it-works.md#logins-and-permissions).

**Jobs**: long work (apply, build, flash, installing the server's key) runs in
the background, one job at a time. The method starts it and returns
`job.to_dict()` (`id`, `status`, `log`, ...); it raises `Busy` when another
job runs. The log is read with `job()`; its lines stay English. A task's title
(`task`: `task_build`, `task_flash`, ...) and a build or flash's `progress`
(`progress_uploading`, ...) have codes.

**Sessions** are named by an `id`: the first 16 characters of the hash the
server keeps of the session's token. It identifies a session to list or end
it, and can't be turned back into a login.

## For the way in

Not actions: what a way in needs to know to handle a request. No `user`.

#### `user_of(token)`

Who a session token belongs to. **Returns** a user name, `""` (login off), or
`None` (no token, or one that isn't a live session; an expired one is ended).
Using a session counts as activity: it extends its idle limit.

#### `needs_setup()`

**Returns** `True` while there are no users (and the server wasn't started with
`--no-login`): only `setup()` and `setup_import()` work then.

#### `login_on()`

**Returns** `True` when there are users, so a login is needed.

#### `session_seconds()`

**Returns** how long a session can last at most, in seconds: the login
cookie's lifetime. With no limit (settings `sessions.idle_hours` 0): ten years.

#### `access_summary()`

**Returns** `{"users": n, "no_login": bool}`, for the message the server prints
when it starts.

## Logins and you

#### `me(user)`

Who is asking. **Needs** nothing (works without a login). **Returns**
`{"login", "setup", "min_password", "user", "permissions", "all_permissions", "preferences"}`:
whether a login is needed, whether setup is, the shortest password, the user,
their permissions (all of them with login off), every permission with what
it allows, and the user's preferences (`{}` without a user). **HTTP** `GET /api/me`.

#### `login(address, username, password, agent="")`

Logs in. **Needs** nothing.
- `address`: the client's address (wrong passwords lock that address out);
  `agent`: the browser or app (its User-Agent), shown in the sessions list.
- **Returns** a new session token (a string).
- **Raises** `LoginFailed("locked")` after too many wrong passwords from that
  address (the message says how long to wait); `LoginFailed("wrong")` for a
  wrong name or password, after a one second pause.
- **HTTP** `POST /api/login` (the token goes into the cookie).

#### `setup(address, username, password, agent="")`

The first run: makes the first user, an admin, and logs them in. **Needs** no
users yet.
- **Returns** the new session token.
- **Raises** `LoginFailed("closed")` when there are users already;
  `ValueError` for a name or password that isn't allowed.
- **HTTP** `POST /api/setup`.

#### `setup_import(address, fileobj)`

The first run, from a backup instead: stages an export (an open file) and
restarts the server with it. **Needs** no users yet.
- **Returns** `{"files": [...], "restarting": True}`.
- **Raises** `LoginFailed("closed")` when there are users; `ValueError` for a
  file that isn't an export, or one from a newer HomeSDN.
- **HTTP** `POST /api/setup/import`.

#### `logout(token)`

Ends that session (nothing when it isn't one). **HTTP** `POST /api/logout`.

#### `change_password(user, token, current, new)`

The user's own password. **Needs** a login. The other sessions of the user end;
`token`'s stays. **Raises** `ValueError` with login off, for a wrong current
password, or a new one that's too short. **HTTP** `POST /api/me/password`.

#### `set_preference(user, name, value)`

One of the user's own preferences, kept in `users.json` for a page or app
(the web interface's `web-ui-language`). The server doesn't know what they
mean and keeps any it's given: it only checks the form (a name of lower case
letters, digits, `.` and `-`, up to 64; a value of one line, up to 200
characters; at most 50). `""` removes it. **Needs** a login. **Raises**
`Forbidden` when not logged in, `Problem` for a name or value that isn't
allowed. **HTTP** `POST /api/me/preferences`.

### Sessions

#### `sessions(user, token)`

The user's own sessions. **Needs** a login. **Returns**
`{"sessions": [{"id", "user", "created", "last", "expires", "address", "agent", "current"}]}`,
last used first; `current`: `token`'s. With login off: `{"sessions": []}`.
**Raises** `Forbidden` when not logged in. **HTTP** `GET /api/sessions`.

#### `all_sessions(user, token)`

Every user's sessions, the same way. **Needs** `admin`. **HTTP**
`GET /api/sessions/all`.

#### `end_session(user, token, session_id)`

Logs one session out. **Needs** a login; another user's session: `admin`.
- **Returns** `{"ended": True, "you": bool}`; `you`: it was `token`'s own.
- **Raises** `Forbidden`; `NotFound` when there's no such session (it may have
  ended already).
- **HTTP** `DELETE /api/sessions/<id>`.

#### `end_other_sessions(user, token)`

Logs out every session of the user but `token`'s. **Needs** a login. **Returns**
`{"ended": n}`. **HTTP** `POST /api/sessions/end-others`.

### Users

All need `admin`. The checks are `auth`'s: they raise `ValueError` for a name
that isn't allowed (letters, digits, `.`, `_`, `-`, up to 32), a password that's
too short, an unknown permission, or an unknown user.

#### `users(user)`

**Returns** `{"users": [{"name", "permissions", "created"}], "permissions": {name: what it allows}}`.
**HTTP** `GET /api/users`.

#### `add_user(user, name, password, permissions)`

A new user. **Raises** `ValueError` also when the name is taken. **HTTP**
`POST /api/users`.

#### `update_user(user, name, permissions=None, password=None)`

New permissions, a new password, or both (`None`: unchanged). A new password
ends that user's sessions. **Raises** `ValueError` also when it would leave no
admin. **HTTP** `PUT /api/users/<name>`.

#### `remove_user(user, name)`

Removes a user; their sessions end. **Raises** `ValueError` for the only user
(without users the login is off and anyone could set the server up again) or
the last admin. **HTTP** `DELETE /api/users/<name>`.

## The network

#### `config(user)`

`network.json` with the pending changes on it (`pending.merged()`). **Needs**
any permission. **Returns** the contents (no `data_version`), each AP with `host` (its control-plane address, worked out);
without `wifi` every password is `"********"`. **Raises** `Forbidden` for a
user with no permissions. **HTTP** `GET /api/config`.

#### `save_config(user, new)`

Saves a whole new `network.json` as **pending changes** (`pending.store()`):
`network.json` is written by `apply(changed=True)`.
0. Each part must have the right type (`check_shape()`, `SHAPE` in
   `network_config.py`): a wrong one is refused first with `config_type_*` and
   its `path`.
1. `host` is worked out again from `addresses`; an AP that moved by DHCP since
   the page loaded keeps its new address.
2. `"********"` passwords are put back; a new AP type must be an OpenWrt device.
3. The permissions it needs come from what differs
   (`network_config.required_permissions()`).
4. It's checked (`validate_config()`) and kept in
   `data/network.pending.json` with the `network.json` it was made on.

- **Needs** what the change touches: `vlans`, `wifi`, `access-points`,
  `channels`, `roaming`, cron jobs `admin`.
- **Raises** `Forbidden` naming the permissions missing; `ValueError` for the
  first rule it breaks (or a `data_version` in it).
- **HTTP** `PUT /api/config`.

## Status and history

#### `status(user)`

Every AP's last status, from the status monitor (it isn't read now). **Needs**
`overview`, `access-points` or `reboot`. **Returns** `{"updated", "devices": [...]}`.
**HTTP** `GET /api/status`.

#### `refresh_status(user)`

The same, read from every AP now, offline ones too. **Needs** `overview`.
**HTTP** `POST /api/status/refresh`.

#### `history(user, hours=None, mac="", since=None, by="")`

Client moves. **Needs** `history`.
- `hours`: how far back (default 24, between 1 and 2160); `mac`: all or part of
  one; `by`: `usteer`, `client`, `ignored` (usteer requests not followed), else
  all; `since`: a time, for only what's newer.
- **Returns** `{"moves" (at most 1000), "total", "summary", "clients", "trackers", "now"}`;
  with `since`: `{"moves", "now", "trackers", "incremental": True}`. Each move's
  APs are named. A usteer request's `result` has `result_code`
  (`rejected_no_better_ap`, `accepted_stayed`, ...); a tracker that's down,
  `error_code`.
- **HTTP** `GET /api/history`.

## The APs

#### `radios(user, refresh=False)`

What each AP's radios can do, for the Channels page. **Needs** `channels`.
**Returns** `{"devices": {AP: {"caps": {band: ...}, "age"} or {"error", "error_code", "error_params"}}, "countries": [...]}`;
read from the APs at most every `radio_info_cache_s` (unless `refresh`); an
offline AP keeps what was last read. **HTTP** `GET /api/radios`.

#### `ap_bands(user)`

The bands each AP has a radio for (from its wireless config, cached the same
way), for the Wi-Fi page's warning. **Needs** `wifi`. **Returns**
`{AP: ["2_4G", "5G", ...] or None}` (`None`: not known). **HTTP** `GET /api/ap-bands`.

#### `reboot(user, name)`

Reboots an AP (in the background, so the answer comes first). **Needs**
`reboot`. **Raises** `Problem` for an unknown AP (`device_unknown`), while an
apply runs, or when the AP can't be reached (`ap_unreachable`, with the offline
code as `reason`). **HTTP** `POST /api/devices/reboot`.

#### `device_ports(user, name)`

An AP's ports, read from it now (its `/etc/board.json`, and each port's link:
`swconfig ... get link`, or `/sys/class/net/<port>/carrier` and `speed`), for a
custom port config. **Needs** `vlans`. **Returns** `{"name", "switch"` (`swconfig`,
`dsa` or `nic`), `"device"` (the swconfig switch, or `""`), `"ports": [{"name",
"role"` (`wan` or `lan`), `"link"` (true, false or null), `"speed"` (Mbit/s or
null)`}]}`, wan first; a swconfig CPU port isn't listed. **Raises** `Problem`
for an unknown AP, one that can't be reached (`ap_unreachable`), or one whose
ports can't be read (`ap_ports_unreadable`). **HTTP** `GET /api/devices/ports?name=`.

#### `forget_host_key(user, name)`

Forgets an AP's SSH host key, so its next one is accepted (after replacing or
reflashing it by hand). **Needs** `admin`: a new key could be an impostor's.
**Raises** `ValueError` for an unknown AP. **HTTP** `POST /api/devices/forget-key`.

#### Terminals: `terminal_open`, `terminal_read`, `terminal_write`, `terminal_resize`, `terminal_close`

A shell on an AP, for Devices > Terminal (`server/terminal.py`). Each terminal
is its own SSH connection (`SSHSessionManager.connect`, not the shared one, so
it and the status monitor never cut each other off) with a pseudo-terminal and
root's shell. **Needs** `admin` (it's root on the AP), on every call. A
terminal is its opener's: anyone else gets `NotFound` (`terminal_unknown`), as
for one that was closed.

- `terminal_open(user, name, cols=80, rows=24)` → `{"id", "name", "host"}`.
  **Raises** `Problem` for an unknown AP (`ap_unknown`), a bad size
  (`terminal_size_invalid`), too many open (`terminal_limit`: 4 per user,
  `terminal_limit_all`: 16 in all), or an AP that can't be reached
  (`ap_unreachable`, with the offline code as `reason`).
- `terminal_read(user, id, offset=0)`: what the shell printed after byte
  `offset`, waiting up to 20 s for something new → `{"data"` (base64),
  `"offset"` (ask from there next), `"closed"`, `"exit_status"}`. The last
  1 MB is kept; a read further behind starts where that does.
- `terminal_write(user, id, data, binary=False)`: what's typed (text, up to
  64 K characters: `terminal_input_too_long`); `binary`: bytes as characters
  0-255 (xterm.js's `onBinary`).
- `terminal_resize(user, id, cols, rows)`, `terminal_close(user, id)`.

A terminal nobody has read for 60 s is closed (the tab was closed, the
computer slept), and a restart closes them all. Opening and closing is printed
(who, which AP, how long). **HTTP** `/api/terminals` ([Web interface](web-interface.md#the-aps)).

#### `detect(user, name=None, host=None)`

An AP's model and OpenWrt device type, over SSH: a saved AP by `name`, or any
address by `host`. **Needs** `firmware` or `access-points`. **Returns**
`{"type", "model"}`. **Raises** `Problem` for an unknown AP, one that isn't
OpenWrt (`ap_not_openwrt`), or one that can't be read (`ap_model_unreadable`,
with the offline code as `reason`). **HTTP** `POST /api/firmware/detect`.

### Discovery

All need `access-points`, and raise `Unavailable` when discovery isn't running
(except `discovered()`, which then says it's off).

#### `discovered(user)`

**Returns** `{"enabled", "listening", "pending": [APs found], "events": [{"time", "text", "code", "params"}], "ignored", "foreign", "server_id"}`;
each event's code: `found_new`, `found_moved_key`, `found_adopted`, ...
**HTTP** `GET /api/discovery`.

#### `discovery_scan(user)`

Asks the network now. **HTTP** `POST /api/discovery/scan`.

#### `adopt(user, address, name=None)`

Manages a found AP: checked again over SSH, added to `network.json`, then set
up by itself. **Returns** the new AP. **Raises** `NotFound` when it isn't found
there any more; `ValueError` when it can't be reached. **HTTP**
`POST /api/discovery/adopt`.

#### `ignore_discovered(user, address=None, reset=False)`

Hides a found AP until the server restarts; `reset`: shows them all again.
**Raises** `NotFound` for an address with nothing found. **HTTP**
`POST /api/discovery/ignore`.

## Roaming and channels

`plan_channels()` reads every reachable AP for a while (about a second per
sample) and saves nothing; it **raises** `ValueError` when no AP can be
reached.

#### `firewall_defaults(user)`

The firewall of a new install (`network/defaults.py`): `{"firewall-zones",
"firewall-forwardings"}`. **Needs** `vlans`. **HTTP** `GET /api/firewall/defaults`.

#### `import_from_router(user, address, username="root", password=None, port=22, config=None)`

Reads an OpenWrt router over SSH (read only: `uci show network`, `firewall`,
`dhcp`; `network/router_import.py`) and works out the VLANs, firewall zones and
forwardings from it, onto `config` (the page's edits; `None`: `network.json`
with the pending changes). **Needs** `vlans`. The password is used for this
connection only, never stored or logged; the router's host key is checked like
an AP's. **Returns** `{"router": {"vlans", "zones", "forwardings", "skipped"},
"suggested": config with it put in, "changes": [{"part", "key", "kind",
"fields"}], "problems": what the suggested config still needs}`; saves nothing.
**Raises** `Problem` (`router_unreachable`, `router_login_refused`,
`router_host_key_changed`, `router_not_openwrt`, ...). **HTTP**
`POST /api/router/import`.

#### `usteer_defaults(user)`

usteer's default settings, talking on the control plane. **Needs** `roaming`.
**HTTP** `GET /api/usteer/defaults`.

#### `plan_channels(user, samples=10, channels_2g="1,6,11", channels_5g="all", channels_6g="all", keep_width=False, own_only=False, ignore_radar=False)`

A channel and width plan. **Needs** `channels`.
- `samples`: 1 to 60; `channels_*`: the channels to choose from; `keep_width`:
  don't change widths; `own_only`: only count the clients of these APs;
  `ignore_radar`: also use channels where radar was seen.
- **Returns** `{"bands", "suggested", "changes", "change_codes", "aps", "missing"}`;
  `suggested` is the whole `network.json` with the plan (passwords hidden
  without `wifi`), `changes` what it fills in (in words, codes in
  `change_codes`), `missing` the APs not read.
- **HTTP** `POST /api/channels/plan`.

## Apply

#### `pending_changes(user)`

What needs applying. **Needs** `apply`. **Returns**
`{"changes": {AP: {step: reason}}, "reasons": {AP: {step: {"code", "params"}}}, "plan": [{"steps", "devices"}], "auto_setup": [...]}`.
`reasons` are the reasons as codes (`change_not_applied`, `change_vlans`,
`change_reset`, ...). `auto_setup`: the flashed APs the server sets up by
itself, each `{"name", "flashed", "state", "detail", "detail_code",
"detail_params", "job"}`; `state` is `off`, `waiting`, `settling`, `queued`,
`applying`, `retry` or `gave_up`. **HTTP** `GET /api/changes`.

#### `steps(user)`

**Needs** `apply`. **Returns** `{"steps": [...], "current_job": id or None}`.
**HTTP** `GET /api/steps`.

#### `apply(user, changed=False, steps=None, devices=None, skip_unreachable=None)`

Starts an apply job. **Needs** `apply`.
- `changed`: what changed since the last apply, each AP with only its steps;
  otherwise `steps` on `devices` (`[]`: every AP, with `network.json` as it
  is). A step can be `wifi:<network>`: only that wifi network (its band
  sections, `wifi_partial`), not the whole `wifi` step; an unknown one raises
  `wifi_unknown`. With pending changes, `changed` applies those instead
  (`jobs.start_commit()`): on the APs they change (`_affected()`: a step whose
  fingerprint they change), all or nothing (`runner.all_or_nothing()`), then
  writes them to `network.json` (what was applied follows renamed and removed
  APs). Nothing for an AP: written at once (`{"id": None, "saved": True}`).
  Rollback off (`apply.rollback_s` 0): written first, then applied as before. `skip_unreachable`:
  offline APs are skipped and stay pending (`None`: yes); `False`: stop.
- **Returns** the job.
- **Raises** `Problem` when nothing changed, for unknown steps or APs, or
  `steps` / `devices` that aren't lists of names (`names_invalid`); `Busy`
  when a job runs.
- **HTTP** `POST /api/jobs`.

#### `pending_edits(user)` / `revert_edit(user, key)` / `discard_edits(user)`

The pending changes: `{"pending", "by", "time", "diff"` (`pending.describe()`:
`path`, `key`, `kind` added / removed / changed, `old`, `new`, or `secret`),
`"aps"`, `"reasons"}`. `revert_edit` undoes one of them (`key`: its `"key"`),
saved like any edit (`save_config`: permissions, and the config must still be
valid without it; `pending_key_invalid`, `pending_change_gone` when it isn't
pending). Discarding (all of them) needs every permission the changes need.
**HTTP** `GET /api/pending`, `POST /api/pending/revert` `{"key"}`,
`DELETE /api/pending`.

#### `job(user, job_id, offset=0)`

A job, with its log from `offset` (the answer's `offset` is where to go on
from). **Needs** `apply` or `firmware`. **Raises** `NotFound`. **HTTP**
`GET /api/jobs/<id>`.

## Firmware

`version` is an OpenWrt version (`25.12.6`, `SNAPSHOT`, ...) or `None` for the
current stable one; it raises `ValueError` when it isn't one, `Unavailable`
when OpenWrt's servers can't be asked. `groups`: the optional package groups
(the required ones are always in).

#### `firmware(user, groups=())`

Everything the Firmware page shows. **Needs** `firmware`. **Returns** the
versions, package groups, built images (each with `matches`, `mismatch` and
its `mismatch_codes`, and `kept`), the APs and their types, the SSH keys, and
`current_job` (a build or flash running). OpenWrt's servers not answering:
`error` with `error_code` (`openwrt_unreadable`, `openwrt_http`, ...). **HTTP** `GET /api/firmware`.

#### `firmware_file(user, profile, build_id, file_name)`

**Needs** `firmware`. **Returns** the path of one file of a build, to send.
**Raises** `NotFound` (deleted, or not a file of that build). **HTTP**
`GET /api/firmware/download`.

#### `firmware_profiles(user, version="")`

OpenWrt's device types. **Needs** `firmware` or `access-points`. **Returns**
`{"version", "profiles": [{"id", "target", "title"}]}`. **Raises**
`Unavailable`. **HTTP** `GET /api/firmware/profiles`.

#### `build(user, profiles, version=None, groups=())`

A job: builds images for these device types. **Needs** `firmware`. **Raises**
`ValueError` with no device type. **HTTP** `POST /api/firmware/build`.

#### `flash(user, name, version=None, groups=(), build=False)`

A job: flashes one AP (building a matching image first when there's none, or
always with `build`). It **wipes** the AP; it comes back by DHCP and is set up
again by itself. **Needs** `firmware`. **Raises** `ValueError` for an unknown
AP. **HTTP** `POST /api/firmware/flash`.

#### `flash_all(user, confirm, version=None, groups=())`

A job: flashes every AP, one after the other. **Needs** `firmware`, and
`confirm` must be `"flash all"`. **HTTP** `POST /api/firmware/flash-all`.

#### `save_packages(user, groups)`

The edited package groups (`{name: {"description", "required", "packages": [...]}}`).
**Needs** `firmware`. **Returns** them as saved. **Raises** `ValueError` for a
name or package that isn't allowed. **HTTP** `PUT /api/firmware/packages`.

#### `reset_packages(user)`

Back to the default list. **Needs** `firmware`. **HTTP** `DELETE /api/firmware/packages`.

### SSH keys

The public keys put into the images. Adding and removing need `admin`: a key
gives root on every AP flashed afterwards.

#### `ssh_keys(user)`

**Needs** `firmware` or `admin`. **Returns** `{"keys": [{"file", "type", "comment", "fingerprint"}], "can_edit"}`.
**HTTP** `GET /api/ssh-keys`.

#### `add_ssh_key(user, name, key)`

**Returns** the file name it's kept in. **Raises** `ValueError` for a name that
isn't allowed, a private key, or anything but one public key line. **HTTP**
`POST /api/ssh-keys`.

#### `delete_ssh_key(user, name)`

**Raises** `ValueError` for no such key. **HTTP** `DELETE /api/ssh-keys/<name>`.

#### `install_server_key(user)`

A job: the server's own key onto every AP that lacks it. **Needs** `admin`.
**HTTP** `POST /api/ssh/install-server-key`.

## The server

#### `settings(user)`

**Needs** `admin`. **Returns** `{"settings", "defaults", "limits", "restart_needed", "restart_pending", "running", "server_key", "import_pending"}`.
**HTTP** `GET /api/settings`.

#### `save_settings(user, new, check_listen=None)`

Checks, saves and starts using new settings (most of them at once).
**Needs** `admin`. `check_listen`: the way in's own check of the `listen`
addresses. **Returns** the restart-only options that changed. **Raises**
`ValueError` naming the option that's wrong (or a `data_version` in them).
**HTTP** `PUT /api/settings`.

#### `reset_settings(user)`

Back to the defaults (the server's id stays). **Needs** `admin`. **HTTP**
`DELETE /api/settings`.

#### `export_data(user)`

**Needs** `admin`. **Returns** `(file name, path)` of a temporary `.tar.gz` of
all of `data/`; the way in sends it and deletes it. **HTTP** `GET /api/data/export`.

#### `import_data(user, fileobj)`

Stages an export (an open file); the server restarts to use it (after a running
job, it waits for a restart). An export from an older HomeSDN is converted then.
**Needs** `admin`. **Returns** `{"files", "restarting", "why", "why_code", "why_params"}`. **Raises**
`ValueError` for a file that isn't an export, or one from a newer HomeSDN.
**HTTP** `POST /api/data/import`.

#### `restart(user)`

Starts the server again in a moment (after the answer): the process replaces
itself with a fresh one, same command and options. **Needs** `admin`.
**Returns** `{"restarting": True}`. **Raises** `RuntimeError` while a job runs.
**HTTP** `POST /api/server/restart`.

#### `about(user)`

**Needs** a login. **Returns** the name, tagline, version, release name, whether it's a
development snapshot, the commit, branch, date,
Python version, license, copyright (and its parts, `years` and
`copyright_holder`), authors and source address. **HTTP**
`GET /api/about`.

#### `project()`

**Returns** `{"name", "tagline", "license", "license_name", "openwrt_min",
"openwrt_min_why"}`; anyone (the login page shows it). **HTTP** `GET /api/project`.

#### `doc_file(rel)`

A file of the documentation site (`docs/`): **returns** `(bytes, content type)`;
only `.html`, `.js`, `.css`, `.json` and `.md` files inside `docs/`. **Raises**
`NotFound`. Anyone. **HTTP** `GET /docs/...`.

#### `license_text()`

The license. Anyone. **HTTP** `GET /license`.

## Inside the class

Helpers for writing methods; not called by a way in.

| Helper | Does |
|---|---|
| `can(user, perm)` | the user has this permission (`admin` and `""` have all; `None` none) |
| `need(user, *perms)` | raises `Forbidden` unless the user has one of them |
| `_ap(name, what="AP")` | the AP of that name from `network.json`; `ValueError` when there's none |
| `_sessions(network)` | SSH sessions to the reachable APs (offline ones left out); `ValueError` when none |
| `_offline()` | `{host: why}` of the APs the status monitor found offline (not tried again: each would wait for its timeout) |
| `_radio_caps(refresh)`, `_country_list()` | the cached radio capabilities and countries behind `radios()` |
| `_discovery()` | the discovery part; `Unavailable` when it isn't running |
| `_version(version)` | the version given (checked: `25.12.6`, `SNAPSHOT`, ...), or the current stable one |
| `_restart(who)` | the restart behind `restart()` and the imports; `RuntimeError` during a job |
| `_use_settings(user, new)` | saves settings and hands the new values to the running parts (status interval, history, beacon requests) |

In the module:

| Function | Does |
|---|---|
| `_who(user)` | how a user shows in the server's log: the name, or `local user` when login is off |
| `_reexec()` | replaces the process with a fresh run of the same command (the restart) |

## Adding an action

1. **A method on `Server`**: check the permission first (`self.need(user, ...)`),
   do the work (or start a job), return plain data, and raise the errors
   above with a message for the user.
2. **A request in `web-ui/web.py`**: a line in the GET `reads` table, or a
   case in `_post`, `_put` or `_delete`, passing the request's fields to the
   method. Nothing else: no checks, no logic.
3. **The page** (`web-ui/static/app.js`): call it with `api(method, url, body)`;
   an error comes back as an exception with the server's message (show it with
   `toast(message, true)`).
4. **The docs**: an entry here and in [the HTTP API](web-interface.md#the-http-api),
   what it does in the [User manual](user-manual.md), and a new permission in
   [How it works](how-it-works.md#logins-and-permissions).
