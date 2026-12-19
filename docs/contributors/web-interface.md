# Web interface

Two parts: `web-ui/web.py`, which serves the **HTTP API** and the page, and
`web-ui/static/`, the page itself. Neither has logic of its own: every request
calls one method of the `Server` class, which decides ([Server API](server-api.md)).

- [The HTTP API](#the-http-api): every `/api/...` request, what it needs,
  takes and answers. The page uses only this, and an app uses it the same way.
- [Inside web-ui/web.py](#inside-web-uiwebpy): how a request is handled.
- [The page](#web-uistatic): `index.html`, `js/` (the script, one file per page), `style.css`.

## The HTTP API

The API isn't versioned yet: an address or an answer can change between
releases, along with the page.

### Basics

- **Base**: the address HomeSDN listens on, e.g. `http://127.0.0.1:8080`.
  Behind a reverse proxy, its HTTPS address.
- **JSON**: requests with a body send JSON (`Content-Type: application/json`),
  at most 10 MB. Answers are JSON (`Cache-Control: no-store`), except the file
  downloads.
- **Reads** are `GET`; **changes** are `POST`, `PUT` or `DELETE`.
- **Logging in**: `POST /api/login` sets the session cookie `owrt_session`;
  send it with every request. There are no API keys: an app logs in like the
  page, and its session shows in the user's Profile.
- **Other sites**: a `POST`, `PUT` or `DELETE` whose `Origin` header names
  another site is refused (403). An app that sends no `Origin` is fine.
- **Permissions**: each request needs a permission (below); the server checks
  it, whatever sends the request.

```sh
B=http://127.0.0.1:8080
curl -s -c cookies -H "Content-Type: application/json" -X POST $B/api/login \
     -d '{"username":"admin","password":"..."}'
curl -s -b cookies $B/api/changes
curl -s -b cookies -H "Content-Type: application/json" -X POST $B/api/jobs -d '{"changed": true}'
```

### Errors

An error is `{"error": "<message>", "code": "<code>", "params": {...}}`. The
message is in English, written for a person. The code and its params would let
a page say it in another language (the web page shows the English for now): `{"error": "wifi home: the password needs 8
to 63 characters (or 64 hex digits)", "code": "wifi_password_length", "params":
{"wifi": "home"}}`. The codes are in `server/network/problem.py` (and below,
where each error is raised); an error without a code (rare: an unexpected one)
only has its message. Several problems found at once (saving `network.json`)
also have `"items"`, a list of `{"error", "code", "params"}`, one per problem.
A request the HTTP server itself can't take (a method like `PATCH`, a URL too
long, a request it can't read) is answered the same way, in JSON:
`method_unsupported`, `url_too_long`, `request_malformed`, ... with
`{"status", "method"}`.

A problem or a status reported inside an answer that worked (an AP that's
offline, why an AP needs applying, a job's progress) works the same way: the
English text, and next to it a code and its values (`server/network/problem.py`
`coded()`). A field `x` has `x_code` and `x_params` beside it (`error_code`,
`why_code`, `detail_code`, `result_code`); a list of texts has a list of
`{"code", "params"}` (`mismatch_codes`); `reasons` in `/api/changes` has the
shape of `changes`. A page shows the text when it doesn't know the code.
An error about an AP it couldn't reach (`ap_unreachable`, `ap_model_unreadable`)
has the offline code as its `reason` param.

| Status | When |
|---|---|
| 400 | a bad request (a value that isn't allowed, a missing field, another job running); the message says why |
| 401 | not logged in (code `login_required`, `"setup": false`), a wrong password (`login_wrong`), or no users yet (code `setup_required`, `"setup": true`: create the first admin) |
| 403 | no permission for this, a request from another site, or setup is closed |
| 404 | no such address, AP, job, user, session or file |
| 429 | too many wrong passwords from this address: wait (the message says how long) |
| 502 | OpenWrt's servers (versions, device list, builds) didn't answer |
| 500 | a server error (the message has it) |

### Jobs

Long work (apply, build, flash, installing the server's key) runs as a
**job**, one at a time. The request starts it and answers with the job; follow
its log with `GET /api/jobs/<id>?offset=<n>` until `status` isn't `running`:

```json
{
  "id": 7, "status": "running", "exit_code": null,
  "steps": ["wifi"], "devices": ["ap-office"], "groups": [{"steps": ["wifi"], "devices": ["ap-office"]}],
  "skip_unreachable": true,
  "started": 1765300000.0, "finished": null,
  "log": "...the log from offset on...", "offset": 2048,
  "progress": {"label": "ap-office: uploading", "code": "progress_uploading", "params": {"host": "..."},
               "value": 0.4, "busy": false},
  "task": {"code": "task_flash", "params": {"ap": "ap-office"}},
  "aps": {"ap-office": {"state": "ok"}, "ap-bedroom": {"state": "failed", "error": "..."}}
}
```

`status`: `running`, `ok` or `failed`. `offset`: pass it back to get only
what's new. `progress`: firmware jobs only, else `null`; with `"failed": true`
when the job failed there (its code stays). `task`: a build, flash or key
install's title as a code (its English is in `steps`), else `null`. `aps`
(apply jobs): each AP's state, `waiting`, `running`, `ok`, `failed`,
`unreachable` or `undone` (all or nothing: back on its old settings because
another failed), with `error`; the page shows a tab per AP, with that AP's
lines of the log (the ones that start with `[its name]`).

### Logins and you

| Request | Needs | Body or query | Answer |
|---|---|---|---|
| `POST /api/login` | | `{"username", "password"}` | `{"ok": true}` and the session cookie; 401 wrong, 429 locked out |
| `POST /api/logout` | | | `{"ok": true}`; the cookie is cleared |
| `GET /api/me` | | | who is asking (below); works without a login |
| `POST /api/me/password` | logged in | `{"current", "new"}` | `{"ok": true}`; your other sessions end |
| `POST /api/me/preferences` | logged in | `{"name", "value"}` | `{"ok": true}`; `""` as the value removes it |
| `POST /api/setup` | no users yet | `{"username", "password"}` | the first admin is made: `{"ok": true}` and the cookie |
| `POST /api/setup/import` | no users yet | an export (`.tar.gz`) as the body (`Content-Type: application/gzip`, at most 2 GiB) | `{"files": [...], "restarting": true}`: the server restarts with it |

`GET /api/me`:

```json
{"login": true, "setup": false, "min_password": 8, "user": "admin",
 "permissions": ["admin", "apply", "..."], "all_permissions": {"admin": "everything, ...", "...": "..."},
 "preferences": {"web-ui-language": "ar"}}
```

`preferences`: what the user chose, kept with them in `users.json`, so it
follows them to every browser. The server doesn't know what they mean: a page
or app picks its own names and values, and only reads its own (the web page
doesn't use any yet; `web-ui-language` is the name kept for its language). A name is lower case letters, digits, `.` and
`-` (up to 64, starting with a letter), a value one line of up to 200
characters, at most 50 per user. Without a login (or with login off) it's `{}`.

`user`: the name; `""` when login is off (no users, started with
`--no-login`: everything is allowed); `null` when not logged in.

#### Sessions

| Request | Needs | Body | Answer |
|---|---|---|---|
| `GET /api/sessions` | logged in | | `{"sessions": [session, ...]}`: yours |
| `GET /api/sessions/all` | `admin` | | `{"sessions": [...]}`: everyone's |
| `DELETE /api/sessions/<id>` | logged in; someone else's: `admin` | | `{"ended": true, "you": false}` (`you`: it was the one asking); 404 no such session |
| `POST /api/sessions/end-others` | logged in | | `{"ended": 2}`: how many of yours were logged out |

A session:

```json
{"id": "3f9a0c1d2e4b5a69", "user": "admin", "created": 1765300000.0, "last": 1765310000.0,
 "expires": 1765396400.0, "address": "192.0.2.10", "agent": "Mozilla/5.0 ...", "current": true}
```

`id`: the start of the hash the server keeps of the session's token; it can't
be used to log in. `expires`: when it ends if it isn't used again (`null`: no
limit). `current`: the session asking.

#### Users

| Request | Needs | Body | Answer |
|---|---|---|---|
| `GET /api/users` | `admin` | | `{"users": [{"name", "permissions", "created"}], "permissions": {name: what it allows}}` |
| `POST /api/users` | `admin` | `{"name", "password", "permissions": [...]}` | `{"ok": true}` |
| `PUT /api/users/<name>` | `admin` | `{"permissions": [...]}` and/or `{"password"}` | `{"ok": true}`; a new password ends their sessions |
| `DELETE /api/users/<name>` | `admin` | | `{"ok": true}`; not the only user |

### The network (network.json)

| Request | Needs | Body | Answer |
|---|---|---|---|
| `GET /api/config` | any permission | | `network.json` with the pending changes on it (what the tabs edit; see the [Configuration reference](configuration.md)); without `wifi` the passwords are `"********"`. Each AP also has `host` (its control-plane address; not saved) |
| `PUT /api/config` | what the change touches | the whole `network.json` (as from `GET`) | `{"ok": true}`: kept as pending changes (`network.json` is written by Apply); 400 with the rule it breaks; 403 with the permission a part of the change needs |
| `GET /api/pending` | any permission | | `{"pending", "by", "time", "diff": [{"path", "kind", "old", "new"} or "secret": true], "aps": {AP: {step: reason}}, "reasons"}` |
| `DELETE /api/pending` | every permission the changes need | | `{"ok": true}`: the pending changes dropped |

`PUT /api/config` takes the whole file: read it, change it, send it back. A part
of the wrong type (a number for a name, text for a list) is refused first, with
its place in the file: `config_type_object`, `config_type_list`,
`config_type_text`, `config_type_bool` or `config_type_value`, and `{"path":
"wifi-networks[0].devices[1]"}` (`SHAPE` in `server/network_config.py`).
`"********"` passwords are kept as they are; `host` is ignored (it follows
`addresses`); a `data_version` is refused. The permissions needed come from
what differs: VLANs and zones (VLANs and Firewall pages) `vlans`, wifi networks `wifi`, APs
`access-points`, radios and country `channels`, usteer `roaming`, cron jobs
`admin`.

### Status and history

| Request | Needs | Query | Answer |
|---|---|---|---|
| `GET /api/status` | `overview`, `access-points` or `reboot` | | every AP's last status (below) |
| `POST /api/status/refresh` | `overview` | | the same, read from the APs now |
| `GET /api/history` | `history` | `hours` (default 24, at most 2160), `mac` (all or part of one), `by` (`usteer`, `client`, `ignored`), `since` (a time: only newer, for following live) | the moves (below) |

`GET /api/status`:

```json
{"updated": 1765300000.0, "devices": [
  {"name": "ap-office", "host": "192.0.2.7", "online": true, "error": null,
   "model": "...", "release": "OpenWrt 25.12.6 ...", "hostname": "ap-office", "uptime": 86400.0,
   "build_id": "...", "setup_id": "...", "storage": "...",
   "usteer": {"installed": true, "enabled": true, "running": true, "exit_code": null},
   "radios": [{"iface": "phy0-ap0", "ssid": "MyWiFi", "band": "5 GHz", "channel": 36, "state": "ENABLED",
               "clients": [{"mac": "...", "signal": -55, "tx_bytes": 0, "rx_bytes": 0, "connected_s": 120, "...": "..."}]}]}
]}
```

An AP that can't be reached has `"online": false`, `error` (why, in words),
`error_code` (`offline_timeout`, `offline_no_route`, `offline_ssh_refused`,
`offline_login_refused`, `offline_host_key`, or `offline_other` with the error
as `error_params.detail`) and `error_detail` (the whole error); `reflashing:
true` while it's being flashed.

`GET /api/history`: `{"moves": [...] (at most 1000), "total", "summary": {"moves", "usteer", "client", "ft", "full", "ap", "band", "ignored"}, "clients": [{"mac", "moves", "usteer", "ft", "last"}], "trackers": [...], "now"}`.
With `since`: only `{"moves", "now", "trackers", "incremental": true}`.
A usteer request the client turned down or ignored has `result` (in words) and
`result_code` (`accepted`, `accepted_stayed`, `rejected`,
`rejected_no_better_ap`, `rejected_no_candidate`, `rejected_other` with the
status as `result_params.status`); a tracker that's down has `error` and
`error_code` (the offline codes above).

### The APs

| Request | Needs | Body or query | Answer |
|---|---|---|---|
| `GET /api/radios` | `channels` | `?refresh` to read them again | `{"devices": {AP: {"caps": {band: {...}}, "age"} or {"error", "error_code", "error_params"}}, "countries": [...]}` |
| `GET /api/ap-bands` | `wifi` | | `{AP: ["2_4G", "5G"] or null}` (`null`: not known, offline) |
| `POST /api/devices/reboot` | `reboot` | `{"name"}` | `{"ok": true}`; not during an apply |
| `POST /api/devices/forget-key` | `admin` | `{"name"}` | `{"ok": true}`: its next SSH host key is accepted |
| `GET /api/devices/ports` | `vlans` | `?name=` (a saved AP) | `{"name", "switch", "device", "ports": [{"name", "role", "link", "speed"}]}`: its ports, read from it now |
| `POST /api/terminals` | `admin` | `{"name", "cols", "rows"}` | `{"id", "name", "host"}`: a shell on that AP |
| `GET /api/terminals/<id>` | `admin` | `?offset=` (bytes already read) | `{"data"` (base64), `"offset", "closed", "exit_status"}`; waits up to 20 s for output |
| `POST /api/terminals/<id>/input` | `admin` | `{"data", "binary"}` | `{"ok": true}`; send one at a time, so keys stay in order |
| `POST /api/terminals/<id>/resize` | `admin` | `{"cols", "rows"}` | `{"ok": true}` |
| `DELETE /api/terminals/<id>` | `admin` | | `{"ok": true}`: ends the shell (also when not read for 60 s) |
| `POST /api/firmware/detect` | `firmware` or `access-points` | `{"name"}` (a saved AP) or `{"host"}` (any address) | `{"type", "model"}` |

#### Discovery

| Request | Needs | Body | Answer |
|---|---|---|---|
| `GET /api/discovery` | `access-points` | | `{"enabled", "listening", "pending": [found APs], "events": [{"time", "text", "code", "params"}], "ignored", "foreign", "server_id"}` |
| `POST /api/discovery/scan` | `access-points` | | `{"ok": true}`: asks the network now |
| `POST /api/discovery/adopt` | `access-points` | `{"address", "name"}` | `{"ok": true, "ap": {the new AP}}`; 404 not found there any more |
| `POST /api/discovery/ignore` | `access-points` | `{"address"}`, or `{"reset": true}` to show all again | `{"ok": true}` |

### Roaming and channels

| Request | Needs | Body | Answer |
|---|---|---|---|
| `GET /api/usteer/defaults` | `roaming` | | usteer's default settings |
| `POST /api/router/import` | `vlans` | `{"address", "username": "root", "port": 22, "password" (optional, not stored), "config": the page's edits (optional)}` | `{"router": {"vlans", "zones", "forwardings", "skipped"}, "suggested", "changes", "problems"}`: the router read (read only), and the network with it put in; nothing is saved |
| `GET /api/firewall/defaults` | `vlans` | | `{"firewall-zones", "firewall-forwardings"}` of a new install (OpenWrt's `lan`, `wan`, `lan → wan`) |
| `POST /api/channels/plan` | `channels` | `{"samples": 10, "channels_2g": "1,6,11", "channels_5g": "all", "channels_6g": "all", "keep_width": false, "own_only": false, "ignore_radar": false}` | `{"bands": {band: {"rows", "conflicts", "width", "score", ...}}, "suggested": network.json with the plan, "changes": [what it fills in, in words], "change_codes": [...], "aps", "missing"}` |

The plan takes about a second per sample (it reads every AP). Nothing is
saved: to use it, save its `suggested` (the whole `network.json`) with
`PUT /api/config`.

### Apply

| Request | Needs | Body or query | Answer |
|---|---|---|---|
| `GET /api/changes` | `apply` | | `{"changes": {AP: {step: reason}}, "reasons": {AP: {step: {"code", "params"}}}, "plan": [{"steps", "devices"}], "auto_setup": [{"name", "flashed", "state", "detail", "detail_code", "detail_params", "job"}]}` |
| `GET /api/steps` | `apply` | | `{"steps": [...], "current_job": id or null}` |
| `POST /api/jobs` | `apply` | `{"changed": true}` (what changed), or `{"steps": [...], "devices": [...]}` (`[]`: all; a step can be `wifi:<network>`, only that wifi network); `"skip_unreachable"` (default `true`) | a job (see [Jobs](#jobs)); 400 nothing changed, or another job runs. With pending changes, `changed` applies them all or nothing (every AP they change must be reachable); when no AP uses them they're written at once: `{"id": null, "saved": true}` |
| `GET /api/jobs/<id>` | `apply` or `firmware` | `?offset=` | the job and its log from `offset` |

Steps: `hostname`, `vlans`, `firewall`, `wifi`, `radios`, `usteer`, `crontab`; in
`changes` also `wifi:<section>`, one per band of a network.

### Firmware

| Request | Needs | Body or query | Answer |
|---|---|---|---|
| `GET /api/firmware` | `firmware` | `?groups=a,b` (the optional package groups chosen) | versions, package groups, built images (`matches`, `kept`, `mismatch`, `mismatch_codes`), the APs' types, the SSH keys, `current_job` |
| `GET /api/firmware/profiles` | `firmware` or `access-points` | `?version=` (default: the stable one) | `{"version", "profiles": [{"id", "target", "title"}]}` |
| `POST /api/firmware/build` | `firmware` | `{"profiles": [...], "version", "groups": [...]}` | a job |
| `POST /api/firmware/flash` | `firmware` | `{"name", "version", "groups", "build": false}` | a job; it **wipes** the AP |
| `POST /api/firmware/flash-all` | `firmware` | `{"confirm": "flash all", "version", "groups"}` | a job: every AP, one after the other |
| `GET /api/firmware/download` | `firmware` | `?profile=&id=&file=` | the file |
| `PUT /api/firmware/packages` | `firmware` | `{"groups": {name: {"description", "required", "packages": [...]}}}` | `{"ok": true, "groups": {...}}` |
| `DELETE /api/firmware/packages` | `firmware` | | `{"ok": true}`: back to the default list |

#### SSH keys

| Request | Needs | Body | Answer |
|---|---|---|---|
| `GET /api/ssh-keys` | `firmware` or `admin` | | `{"keys": [{"file", "type", "comment", "fingerprint"}], "can_edit"}` |
| `POST /api/ssh-keys` | `admin` | `{"name", "key"}` (a public key line) | `{"ok": true, "file"}` |
| `DELETE /api/ssh-keys/<file>` | `admin` | | `{"ok": true}` |
| `POST /api/ssh/install-server-key` | `admin` | | a job: the server's key onto every AP |

### The server

| Request | Needs | Body | Answer |
|---|---|---|---|
| `GET /api/settings` | `admin` | | `{"settings", "defaults", "limits", "restart_needed", "restart_pending", "running", "server_key", "import_pending"}` |
| `PUT /api/settings` | `admin` | `{"settings": {...all of them...}}` | `{"ok": true, "restart": [options that need a restart]}`; 400 with the option that's wrong |
| `DELETE /api/settings` | `admin` | | the same: back to the defaults |
| `POST /api/server/restart` | `admin` | | `{"restarting": true}`; 400 during a job |
| `GET /api/data/export` | `admin` | | all of `data/` as a `.tar.gz` (it has the wifi passwords and keys) |
| `POST /api/data/import` | `admin` | an export as the body (`Content-Type: application/gzip`, at most 2 GiB) | `{"files", "restarting"}`, and `why` (`why_code`, `why_params`) when it waits for a job; one from a newer HomeSDN is refused (400) |
| `GET /api/about` | logged in | | `{"name", "tagline", "version", "release_name", "development", "commit", "branch", "date", "modified", "python", "license", "license_name", "copyright" (and its "years", "copyright_holder"), "authors", "source_url", "openwrt_min", "openwrt_min_why"}` |
| `GET /api/project` | | | `{"name", "tagline", "license", "license_name", "openwrt_min", "openwrt_min_why"}`; works without a login |
| `GET /license` | | | the license text |
| `GET /docs/...` | | | this documentation |

### Other addresses

- `/` and each page's name (`/overview`, `/wifi`, `/profile`, ... in `TABS`):
  the page, `index.html`; it opens the page named in the address.
- `/static/...`: the page's files. `/docs/...`: this documentation.
- `/login`, `/setup`: the login and first-run pages.
- Without a login only these answer: the login and setup pages and their
  files (`PUBLIC_GET`), `/license`, `/api/project`, `/api/me` and `/docs/...`.

## Inside web-ui/web.py

Python's own `http.server` (a `ThreadingHTTPServer`, one thread per request),
no framework. `server/server.py` calls, in order:

| Function | Does |
|---|---|
| `bind(listen)` | opens the listening sockets (from settings `listen`, or `--ip4` / `--ip6`); fails early on a bad or busy address |
| `init(api)` | gives the handler the `Server` object |
| `serve(servers)` | answers requests until the process ends |
| `parse_listen(value, v6, default_port)`, `addresses(listen)` | the listen addresses, checked |
| `_check_listen(listen)` | handed to `save_settings()`, so new addresses are checked the same way before they're saved |

### A request

`Handler` answers every request:

1. `do_GET` / `do_POST` / `do_PUT` / `do_DELETE` hand it to `_guard`, which turns
   the server's exceptions into HTTP statuses
   ([Errors](#errors)) and anything else into a 500 with the error.
2. A changing request (POST, PUT, DELETE) goes through `_changing` first: it's
   refused when it comes from another site (`_same_origin`: the browser's
   `Origin` must be this server's `Host`), and needs a login except for login,
   setup and logout.
3. `_user()` finds who is asking: the session token from the cookie, given to
   `Server.user_of()`. Not logged in: `_deny` answers 401 for `/api/...`, or
   sends a page to the login (or setup) page.
4. `_do_get`, `_post`, `_put`, `_delete` call the `Server` method for the path
   and send its answer as JSON (`_send`, `_ok`).

| Helper | Does |
|---|---|
| `_send(code, body, ctype, headers)` | an answer; a dict becomes JSON; never cached (`Cache-Control: no-store`) |
| `_ok(**extra)` | `{"ok": true, ...}` |
| `_send_file(path, name, ctype)` | a file, as a download when `name` is given |
| `_static(rel)` | a file of `web-ui/static/` (nothing outside it) |
| `_obj()`, `_body()` | the JSON body (an object / anything), at most 10 MB |
| `_upload()` | a file sent as the body (an import), streamed to a temporary file |
| `_query()` | `q("name")`: a value from the query string |
| `_token()`, `_user()` | the session token from the cookie, and its user |
| `_agent()` | the User-Agent of the browser or app, given at login for the sessions list |
| `_client()` | the client's address; behind a trusted reverse proxy (settings `login.trusted_proxies`) the last `X-Forwarded-For` entry |
| `_session_cookie(token, max_age)`, `_send_session(token)` | the login cookie (below) |

### The login cookie

The server makes the session (`Server.login()` returns a random token, and
keeps only its hash). `_send_session` puts the token in the cookie
`owrt_session`: `HttpOnly` (scripts can't read it), `SameSite=Strict` (other
sites' requests don't carry it), `Path=/`, and a `Max-Age` of the longest a
session lasts. On each request the token goes back to the server
(`user_of()`), which checks it.

## web-ui/static/

| File | Is |
|---|---|
| `index.html` | the page: the navbar and one `<section id="tab-...">` per page |
| `js/` | what the page does: one plain script per page or feature (below) |
| `style.css` | the look, light and dark, and the phone layout |
| `theme.js` | the light / dark switch, run before the page is drawn |
| `login.html`, `login.js`, `setup.html`, `setup.js` | the login and first-run pages |
| `dependencies/xterm/` | [xterm.js](https://xtermjs.org/) (MIT, not ours: see `web-ui/UI-DEPENDENCIES.md`), the terminal in Devices > Terminal; loaded only when one is opened |

No framework and no build step: edit, reload.

### js/

The page's script, in parts. They're plain scripts (not modules), loaded by
`index.html` in this order, and they share their names: a function or `const`
of one part is used by the others. While a part loads it may use only what the
parts before it define; what later parts define, only inside functions that
run later (a click, an update). `main.js` is last: it starts the page.

| File | Has |
|---|---|
| `core.js` | `$`, `esc`, `api`, `toast`, `me` / `can`, `saved` / `draft`, the constants every page uses (bands, `STEP_LABELS`, ...) |
| `users.js` | the password dialog, Profile, the Users tab, Log out |
| `tabs.js` | the tabs and sub-tabs, the address (`/vlans`, ...): `showTab` |
| `overview.js` | the Overview's cards, the client search, the status updates |
| `tree.js` | the Overview's tree (layout, zoom, pan, dragging); hiding the navbar |
| `history.js` | Overview > History |
| `edit.js` | editing `network.json`: `updateDirty`, `options`, `renderAll`, `save`, Save / Discard |
| `wifi.js`, `vlans.js`, `firewall.js`, `devices.js`, `ports.js`, `terminal.js`, `discovery.js`, `channels.js`, `roaming.js`, `import.js` | the Network pages (`ports.js`: custom port configs; `terminal.js`: Devices > Terminal; `discovery.js`: APs found to adopt) |
| `apply.js`, `pending.js` | Apply, and Pending changes |
| `firmware.js` | the Firmware page |
| `settings.js` | Settings > Server, backup and restore, restarting the server |
| `page.js` | light / dark, the footer, Help |
| `main.js` | starts the page: loads the config and the status (last) |

A new part goes in `index.html` at its place in the order, starts with the
SPDX line and `"use strict";`, and says in its first comment what it has.

The page loads `network.json` once (`saved`) and edits a copy (`draft`); **Save**
sends `draft`, **Discard** copies `saved` back. The status and the history are
read again every few seconds.

| Function or value | Does |
|---|---|
| `$(selector)` | `document.querySelector` |
| `api(method, url, body)` | a request to the server; returns the JSON answer, or throws an `Error` with the server's message (a missing login goes to the login page) |
| `toast(message, bad)` | a short message at the top; `bad`: an error |
| `esc(text)` | text made safe to put into HTML: use it for everything that comes from the server or the user |
| `me`, `can(perm)` | who is logged in, and whether they have a permission (only to show or hide things: the server checks again) |
| `saved`, `draft` | `network.json` with the pending changes (as `GET /api/config` gives it), and as being edited |
| `pendingEdits` | `GET /api/pending`: the Pending changes tab, its count, the navbar's Apply changes |
| `updateDirty()` | shows the save bar when `draft` differs from `saved` |
| `renderAll()` | draws every page from `draft` again |
| `showTab(name)` | opens a page (and puts its name in the address) |
| `options(list, value)`, `withCurrent(list, value)` | a `<select>`'s options; a value that isn't in the list is shown as it is, not replaced |

Each page has its `render...()` function (`renderWifi`, `renderVlans`,
`renderDevices`, ...) and an input handler on its table that changes `draft`
and calls `updateDirty()`. A problem the server would refuse is shown before
saving (outlined in red, explained above the table), with the same rules as
the server.

### Writing for the page

- Everything from the server or the user goes through `esc()` before it's
  put into HTML.
- Hide what a user may not do (`can()`), but don't rely on it: the server
  refuses it anyway.
- Say errors in plain words with `toast(message, true)`; the server's
  messages are already written for the user.
- Check the page at a phone's width (390 px): the tables turn into cards there
  (`table.stack`, `data-label` on each cell).
- How a page is laid out and behaves (its header and "How … works", tables
  that fit 1000 px, settings in cards, defaults, updates that don't take the
  focus away): `.agents/rules.md`, "The page", which every page follows.
