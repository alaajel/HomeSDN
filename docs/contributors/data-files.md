# Data files

Everything that is the user's is in `data/`. Every file there has a **data
version** (the version of its format), and every read and write goes through
`server/network/data_format.py`. Never open a file in `data/` directly: the
version check would be skipped.

How this looks to users: [Maintenance > Data versions](maintenance.md#data-versions).

## The files

| Object in `data_format` | File | Version | Contents under | Mode |
|---|---|---|---|---|
| `NETWORK` | `network.json` | 6 | the top level | 600 |
| `PENDING` | `network.pending.json` | 6 | the top level: `base` (network.json the edits were made on), `config` (as saved), `by`, `time` | 600 |
| `SETTINGS` | `settings.json` | 1 | the top level | 644 |
| `USERS` | `users.json` | 2 | `"users"` | 600 |
| `SESSIONS` | `sessions.json` | 2 | `"sessions"` | 600 |
| `APPLIED` | `applied.json` | 2 | `"aps"` | 644 |
| `FLASHED` | `flashed.json` | 1 | `"aps"` | 644 |
| `EXPECT_NEW_KEY` | `ssh/known_hosts.expect-new.json` | 1 | `"hosts"` | 644 |
| `PACKAGES` | `build-packages-AP.json` (when edited) | 1 | `"groups"` | 644 |
| `BUILD` | `images/*/*/build.json` (one per build) | 1 | the top level | 644 |
| `HISTORY` | `history.db` (SQLite) | 1 | `PRAGMA user_version` | |

A file whose contents are a mapping of names (sessions, APs, hosts) keeps
them under a key, so a name can never be `data_version`. Files that are in
someone else's format aren't versioned: `ssh/known_hosts` and the SSH keys
(OpenSSH's), the built images.

A JSON file on disk:

```json
{
    "data_version": 2,
    "sessions": {
        "<sha256 of the token>": { "user": "admin", "fp": "...", "created": 1765300000, "expires": 1765900000,
                                   "last": 1765310000, "address": "192.0.2.10", "agent": "Mozilla/5.0 ..." }
    }
}
```

## data_format.py

```python
from data_format import NETWORK, SESSIONS, DataVersionError

network = NETWORK.read()                    # the contents, without "data_version"
NETWORK.write(network)                      # written with the current version
sessions = SESSIONS.read(missing={})        # {} when the file doesn't exist
```

| Name | Does |
|---|---|
| `KEY` | `"data_version"` |
| `DATA_DIR` | the `data/` folder |
| `JsonFile(rel, version, wrap=None, mode=0o644, indent=4)` | one kind of JSON file; `wrap`: the key holding the contents |
| `JsonFile.read(path=None, missing=...)` | the contents, without `data_version`. Raises `DataVersionError` for another version, `ValueError` for a file that isn't valid, `FileNotFoundError` when it's missing (unless `missing` is given: then that) |
| `JsonFile.write(body, path=None)` | writes the contents with the current version, atomically (a temporary file, then renamed). An existing file keeps its permissions; a new one gets `mode`. A `data_version` in `body` is ignored |
| `JsonFile.path(data_dir=None)`, `.paths(data_dir=None)` | the file's path; the ones that exist (several for a pattern like `BUILD`) |
| `JsonFile.version_of(path)` | the version a file says it has (`None`: none) |
| `SqliteFile(rel, version)` | an SQLite database; its version is `user_version` |
| `SqliteFile.check_open(db, path=None)` | for the code that opens it, before creating tables: a new database gets the version, an existing one must have it |
| `FILES` | every kind of file, with the version this HomeSDN reads |
| `check(data_dir=None)` | `[(path, found, wanted)]` for the files with another version (`found` `None`: no version) |
| `problems(data_dir=None)` | `check()` as messages for the user |
| `describe(path, found, wanted)` | one such message (what's wrong, and what to do) |
| `refuse_key(body, name)` | raises `ValueError` when contents sent to be saved carry a `data_version` (the API and the web UI) |
| `write_json(path, raw, mode, indent)` | the atomic write behind `write()` |
| `DataVersionError` | a `ValueError`: the file is in another format |

Readers that may skip a broken file (`applied.json`, `sessions.json`, the
build records, ...) still let `DataVersionError` through: a file in another
format is never taken for a broken or missing one.

## Who checks

- **The server**, when it starts (`server/server.py`): it calls
  `upgrade_data.upgrade()`, which converts the older files; a newer file (or a
  missing converter) stops the start with the messages.
- **Every read**, through `read()`: the command line scripts too. They don't
  convert: an older file is refused, with a message to start the server or run
  the tool.
- **An import** (Settings > Server > Backup and restore): `backup.stage_import()` runs
  `upgrade_data.plan()` on the export's files: an older export is accepted (the
  restart converts it), one that can't be converted is refused before anything
  is replaced.
- **The API**: `save_config()` and `save_settings()` refuse a `data_version`
  sent with the contents (`refuse_key`).

## server/upgrade_data.py

Converts `data/` to the versions this HomeSDN reads. The server calls
`upgrade()` when it starts; it's also a command (with HomeSDN stopped). It
uses `FILES` from `data_format.py`.

| Name | Does |
|---|---|
| `CONVERTERS` | `{kind: {n: converter}}`: the converter from version `n` to `n + 1` of that kind of file; `0` is a file from before data versions |
| `plan(data_dir)` | `[(kind, path, from, to)]` to convert; raises `DataVersionError` for a newer file or a missing converter (nothing is converted then) |
| `convert(kind, path, start, wanted)` | runs the converters one version at a time and writes the file |
| `upgrade(data_dir=None, log=print)` | the one function the server calls: plans, copies the files as they were to `data/upgrade-backups/<time>/`, converts, checks again; returns `[(file, from, to)]`, raises `DataVersionError` (nothing converted) when it can't |
| `main(argv)` | the command: `--check`, `--data DIR`; calls `upgrade()` |

A JSON converter gets the whole file (a dict, `data_version` included) and
returns the next version's; `data_version` is set by `convert()`. An SQLite
converter gets the connection and changes the database; `user_version` is set
afterwards, in the same transaction.

## Changing a format

1. Raise the file's version in `data_format.py` (its object in `FILES`).
2. Change its readers and writers to the new format.
3. Add the converter from the old version to `CONVERTERS` in
   `server/upgrade_data.py`. For example (a made-up change):

   ```python
   def _settings_1(raw):
       """Version 1 -> 2: login.max_fails is now login.lockout.fails."""
       raw["login"]["lockout"] = {"fails": raw["login"].pop("max_fails", 5)}
       return raw

   CONVERTERS = {
       df.SETTINGS: {0: _as_is, 1: _settings_1},
       ...
   }
   ```

4. Try it on a copy: `python3 server/upgrade_data.py --data <a copy of data/>`.
5. Document the new format (the [Configuration reference](configuration.md)
   for `network.json` and `settings.json`) and mention it in the release
   notes: users' `data/` is converted when the new version starts.

A **new file** in `data/` gets its own object in `data_format.py` at version
1, added to `FILES`; with no old files to convert, it needs no converter.

Converters are never removed: someone may upgrade from an old version
straight to the newest, through every step.

## Version history

| File | Version | Change |
|---|---|---|
| every file | 1 | the first data versions; before them files had none (converter `0`: the version is added; `sessions`, `applied`, `flashed` and the expected host keys move their entries under a key) |
| `applied.json` | 2 | the firewall zones are a step of their own (`firewall`, no longer in `vlans`'s fingerprint); converter `_applied_1` (it also reads `network.json`: a converter marked `_wants_path` gets the file's path) gives an AP whose `vlans` matches `network.json` both fingerprints, so it doesn't look changed |
| `network.json` | 2 | `firewall-forwardings` (from one firewall zone to another, for a router: the APs don't use it); converter `_network_1` adds an empty one, the zones stay as they are |
| `network.pending.json` | 2 | its `base` and `config` are `network.json` 2; converter `_pending_1` converts both |
| `network.json` | 3 | a wifi network may have `owe-transition` (OWE transition mode); the converter (`_as_is`) changes nothing: none have it yet |
| `network.pending.json` | 3 | its copies are `network.json` 3 (as is) |
| `network.json` | 4 | a radio's `txpower` may be `"auto"` (no fixed power: the radio picks) or `"max"` (the most allowed on its channel, worked out when it's applied), besides a number; `""` stays valid, the same as `"auto"`. The converter (`_as_is`) changes nothing: none have them yet, and `""` isn't rewritten, so no `applied.json` fingerprint changes |
| `network.pending.json` | 4 | its copies are `network.json` 4 (as is) |
| `network.json` | 5 | an AP may have `ports`, a custom port config (`{port: {VLAN id: "u" or "t"}}`; the WAN port always follows the rules, every VLAN) instead of the VLANs' `lan-untagged` / `wan-is-tagged` rules; the converter (`_as_is`) changes nothing: none have one yet. The `vlans` fingerprint (`changes.step_inputs`) has `ports` only when an AP has one, so `applied.json` stays as it is |
| `network.pending.json` | 5 | its copies are `network.json` 5 (as is) |
| `network.json` | 6 | an AP with a custom port config may have `own-vlans` (`{VLAN id: {"description"}}`), VLANs only it has: bridged, tagged on its WAN port, its LAN ports as `ports` says; the converter (`_as_is`) changes nothing: none have them yet. The `vlans` fingerprint has them only when an AP does |
| `network.pending.json` | 6 | its copies are `network.json` 6 (as is) |
| `sessions.json` | 2 | each session also has `address`, `agent` (the browser or app) and `last` (last used), for the sessions lists; converter `_sessions_1` fills them in (empty, and `last` = when it started) |
| `users.json` | 2 | each user also has `preferences` (`{name: value}`, chosen by the pages and apps, e.g. a language); converter `_users_1` gives each user an empty one |
