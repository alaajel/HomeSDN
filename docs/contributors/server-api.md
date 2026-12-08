# Server API

`server/service.py` holds the `Server` class: everything HomeSDN can do, one
plain method per action, for any way in. The web interface
([Web interface](web-interface.md)) only turns requests into these calls; the
requests themselves, with their bodies and answers, are in
[HTTP API](http-api.md).

The object is made once, in `server/server.py`, with the running parts:

```python
Server(auth, monitor, jobs, tracker, auto_setup=None, beacon=None, discovery=None)
```

| Argument | Is |
|---|---|
| `auth` | `auth.Auth`: users, sessions, permissions |
| `monitor` | `status.StatusMonitor`: the APs' status, and the SSH connections (`monitor.manager`) |
| `jobs` | `jobs.JobRunner`: apply, build and flash jobs |
| `tracker` | `tracker.Tracker`: the client move history |
| `auto_setup`, `beacon`, `discovery` | the automatic setup, beacon requests and discovery (optional) |


## Conventions

Every method that acts for someone takes **`user`** first:

| `user` | Means |
|---|---|
| a name | that logged-in user |
| `""` | login is off (started with `--no-login` and no users yet): everything is allowed |
| `None` | not logged in: only login, setup and `me` work |

A method returns plain data (dicts, lists, strings) or raises one of these;
the web interface turns each into an HTTP status:

| Raises | When | HTTP |
|---|---|---|
| `Forbidden` | the user lacks the permission (`.perms`: what it needs) | 403 |
| `NotFound` | no such AP, job, image, ... | 404 |
| `Unavailable` | an outside service didn't answer (OpenWrt's servers) | 502 |
| `LoginFailed` | a login or setup was refused; `.reason`: `locked` (too many wrong passwords), `wrong`, `closed` (no setup now) | 429, 401, 403 |
| `ValueError` | a bad request; the message says why, in words for the user | 400 |
| `RuntimeError` | another job is running | 400 |

Messages are shown to the user as they are: write them for a person, saying
what's wrong and what to do.

A **session** is named by an `id`: the first 16 characters of the hash the
server keeps of its token. It identifies the session in the lists and to end
it, but can't be turned back into a login.

**Permissions** are checked inside each method with `self.need(user, "perm",
...)` (any one of them is enough) or `self.can(user, "perm")`. Never only in
the way in: the method is the boundary. The permissions are listed in
[How it works](how-it-works.md#logins-and-permissions).

**Jobs**: long work (apply, build, flash) runs as a job in the background.
The method starts it and returns the job (`id`, `status`, ...); the log is
read with `job()`. Only one job runs at a time.

## The methods

*Needs*: the permissions, any one of them. *Web*: the request in
`web-ui/web.py` that calls it.

**For the way in** (no user):

| Method | Does | Web |
|---|---|---|
| `user_of(token)` | who a session token belongs to (`user` above) | every request, from the cookie |
| `needs_setup()` | no users yet: only creating the first admin works | |
| `login_on()` | there are users, so a login is needed | |
| `session_seconds()` | the longest a session lasts (the cookie's lifetime) | |
| `access_summary()` | users and login state, for the start message | |

**Logins and users:**

| Method | Needs | Does | Web |
|---|---|---|---|
| `me(user)` | | who is asking, their permissions, the password rules | `GET /api/me` |
| `login(address, username, password, agent)` | | a session token, or `LoginFailed`; wrong passwords lock the address out for a while. `agent`: the browser or app (its User-Agent), shown in the sessions | `POST /api/login` |
| `setup(address, username, password, agent)` | no users yet | creates the first admin, returns its token | `POST /api/setup` |
| `setup_import(address, fileobj)` | no users yet | restores an export instead, then restarts | `POST /api/setup/import` |
| `logout(token)` | | ends the session | `POST /api/logout` |
| `change_password(user, token, current, new)` | logged in | the user's own password; other sessions of theirs end | `POST /api/me/password` |
| `sessions(user, token)` | logged in | the user's own sessions; `current`: the one asking (Profile) | `GET /api/sessions` |
| `all_sessions(user, token)` | `admin` | every user's sessions (the Users page) | `GET /api/sessions/all` |
| `end_session(user, token, session_id)` | logged in; another user's: `admin` | logs that session out | `DELETE /api/sessions/<id>` |
| `end_other_sessions(user, token)` | logged in | logs out every session of yours but this one | `POST /api/sessions/end-others` |
| `users(user)` | `admin` | the users and the permission list | `GET /api/users` |
| `add_user(user, name, password, permissions)` | `admin` | | `POST /api/users` |
| `update_user(user, name, permissions, password)` | `admin` | either or both | `PUT /api/users/<name>` |
| `remove_user(user, name)` | `admin` | not the only user | `DELETE /api/users/<name>` |

**The network** (`network.json`):

| Method | Needs | Does | Web |
|---|---|---|---|
| `config(user)` | any permission | `network.json`; without `wifi` the passwords are hidden | `GET /api/config` |
| `save_config(user, new)` | what the change touches | checks and saves it; the permissions come from what differs (`required_permissions` in `server/network_config.py`); hidden passwords are put back | `PUT /api/config` |

**Status and history:**

| Method | Needs | Does | Web |
|---|---|---|---|
| `status(user)` | `overview`, `access-points` or `reboot` | every AP's status and clients (the status monitor's last read) | `GET /api/status` |
| `refresh_status(user)` | `overview` | reads every AP now | `POST /api/status/refresh` |
| `history(user, hours, mac, since, by)` | `history` | client moves; `since`: only newer ones (the page adds them to what it has) | `GET /api/history` |

**The APs:**

| Method | Needs | Does | Web |
|---|---|---|---|
| `radios(user, refresh)` | `channels` | each AP's radio capabilities (cached) and the countries | `GET /api/radios` |
| `ap_bands(user)` | `wifi` | the bands each AP has a radio for | `GET /api/ap-bands` |
| `reboot(user, name)` | `reboot` | not during an apply | `POST /api/devices/reboot` |
| `forget_host_key(user, name)` | `admin` | accepts the AP's next SSH host key | `POST /api/devices/forget-key` |
| `detect(user, name, host)` | `firmware` or `access-points` | an AP's model and OpenWrt device type | `POST /api/firmware/detect` |
| `discovered(user)` | `access-points` | APs found on the network, not managed yet | `GET /api/discovery` |
| `discovery_scan(user)` | `access-points` | asks the network now | `POST /api/discovery/scan` |
| `adopt(user, address, name)` | `access-points` | adds a found AP; it's set up by itself | `POST /api/discovery/adopt` |
| `ignore_discovered(user, address, reset)` | `access-points` | hides one, or shows all again | `POST /api/discovery/ignore` |

**Roaming and channels:**

| Method | Needs | Does | Web |
|---|---|---|---|
| `usteer_defaults(user)` | `roaming` | usteer's default settings | `GET /api/usteer/defaults` |
| `tune_usteer(user, samples)` | `roaming` | suggested usteer values from the clients' signals | `POST /api/usteer/tune` |
| `plan_channels(user, samples, channels_2g, channels_5g, channels_6g, keep_width, own_only, ignore_radar)` | `channels` | a channel plan | `POST /api/channels/plan` |

**Apply and jobs:**

| Method | Needs | Does | Web |
|---|---|---|---|
| `pending_changes(user)` | `apply` | what needs applying, per AP and step, and the plan | `GET /api/changes` |
| `steps(user)` | `apply` | the steps, and the job running now | `GET /api/steps` |
| `apply(user, changed, steps, devices, skip_unreachable)` | `apply` | starts a job: what changed, or these steps on these APs | `POST /api/jobs` |
| `job(user, job_id, offset)` | `apply` or `firmware` | a job and its log from `offset` | `GET /api/jobs/<id>` |

**Firmware and SSH keys:**

| Method | Needs | Does | Web |
|---|---|---|---|
| `firmware(user, groups)` | `firmware` | versions, package groups, built images and whether each matches | `GET /api/firmware` |
| `firmware_file(user, profile, build_id, file_name)` | `firmware` | the path of a built file, to download | `GET /api/firmware/download` |
| `firmware_profiles(user, version)` | `firmware` or `access-points` | OpenWrt's device types | `GET /api/firmware/profiles` |
| `build(user, profiles, version, groups)` | `firmware` | a job: build images | `POST /api/firmware/build` |
| `flash(user, name, version, groups, build)` | `firmware` | a job: flash one AP (wipes it) | `POST /api/firmware/flash` |
| `flash_all(user, confirm, version, groups)` | `firmware` | a job: flash every AP; `confirm` must be `flash all` | `POST /api/firmware/flash-all` |
| `save_packages(user, groups)` | `firmware` | the edited package groups | `PUT /api/firmware/packages` |
| `reset_packages(user)` | `firmware` | back to the default list | `DELETE /api/firmware/packages` |
| `ssh_keys(user)` | `firmware` or `admin` | the keys put into images (`can_edit` for admins) | `GET /api/ssh-keys` |
| `add_ssh_key(user, name, key)` | `admin` | | `POST /api/ssh-keys` |
| `delete_ssh_key(user, name)` | `admin` | | `DELETE /api/ssh-keys/<name>` |
| `install_server_key(user)` | `admin` | a job: the server's key onto every AP | `POST /api/ssh/install-server-key` |

**The server and its data:**

| Method | Needs | Does | Web |
|---|---|---|---|
| `settings(user)` | `admin` | the settings, defaults, limits, what needs a restart | `GET /api/settings` |
| `save_settings(user, new, check_listen)` | `admin` | checks, saves and uses them; returns what only changes after a restart | `PUT /api/settings` |
| `reset_settings(user)` | `admin` | back to the defaults | `DELETE /api/settings` |
| `export_data(user)` | `admin` | a `.tar.gz` of `data/` | `GET /api/data/export` |
| `import_data(user, fileobj)` | `admin` | stages an export (one from a newer HomeSDN is refused), then restarts; the restart converts an older one | `POST /api/data/import` |
| `restart(user)` | `admin` | the process starts again with the same options (not during a job) | `POST /api/server/restart` |

**Anyone** (no login needed, also on the login page):

| Method | Does | Web |
|---|---|---|
| `about(user)` | name, version, commit, Python, copyright (logged in) | `GET /api/about` |
| `project()` | the name and license | `GET /api/project` |
| `doc_file(rel)` | a file of this documentation | `GET /docs/...` |
| `license_text()` | the license | `GET /license` |

## Adding an action

1. **A method on `Server`** in `server/service.py`: check the permission
   first (`self.need(user, ...)`), do the work (or start a job), return plain
   data, and raise the exceptions above with a message for the user.
2. **A request in `web-ui/web.py`**: a line in the GET `reads` table, or a
   case in `_post`, `_put` or `_delete`, passing the request's fields to the
   method. Nothing else: no checks, no logic.
3. **The page** (`web-ui/static/app.js`): call it with `api(method, url, body)`;
   an error comes back as an exception with the server's message (show it with
   `toast(message, true)`).
4. **The docs**: the [User manual](user-manual.md) for what it does, this page
   for the method, and a new permission also in
   [How it works](how-it-works.md#logins-and-permissions).

## Helpers inside the class

For writing methods; not called by a way in.

| Helper | Does |
|---|---|
| `can(user, perm)` | the user has this permission (`admin` has all; `""` has all) |
| `need(user, *perms)` | raises `Forbidden` unless the user has one of them |
| `_ap(name, what="AP")` | the AP of that name from `network.json`, or `NotFound` |
| `_sessions(network)` | SSH sessions to the reachable APs (offline ones left out) |
| `_offline()` | `{host: why}` of the APs the status monitor found offline (not tried again: each would wait for its timeout) |
| `_radio_caps(refresh)`, `_country_list()` | the cached radio capabilities and countries behind `radios()` |
| `_version(version)` | the version given (checked: `25.12.6`, `SNAPSHOT`, ...), or the current stable one |
| `_restart(who)` | the restart behind `restart()` and the imports: refused during a job |

And in the module:

| Function | Does |
|---|---|
| `_who(user)` | how a user shows in the server's log: the name, or `local user` when login is off |
| `_reexec()` | replaces the process with a fresh run of the same command (the restart) |
