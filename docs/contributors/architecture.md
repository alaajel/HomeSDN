# Architecture

## The parts

![The browser or an app talks HTTP to a way in (web-ui/web.py), which calls the Server (server/service.py); the Server uses the running parts, which reach the APs over SSH, and reads and writes data/ only through server/network/data_format.py](images/architecture.svg)

| Part | Where | Role |
|---|---|---|
| The server | `server/service.py` | the `Server` class: one method per action, each checking the permission. The only API ([Server API](server-api.md)) |
| A way in | `web-ui/web.py` | turns HTTP requests into `Server` calls and the answers into JSON; the login cookie; no logic of its own ([Web interface](web-interface.md)) |
| The page | `web-ui/static/` | HTML, CSS and JavaScript; talks only to `/api/...` |
| The AP scripts | `server/network/` | one script per Apply step, SSH, and shared modules; each also runs on its own ([Apply steps](apply-steps.md)) |
| Firmware | `server/firmware/` | building images and flashing, also usable on their own |
| The data | `data/` | the user's files, only through `data_format.py` ([Data files](data-files.md)) |

The rule that keeps this simple: **logic lives in `server/`**. A way in only
translates, and never opens files in `data/`. A permission is checked in the
`Server` method, never only in the way in. Every error and status a person
reads has a code beside its English (`server/network/problem.py`,
[Core modules](core-modules.md#problempy)), so a page could show it in another
language (the web page shows the English for now).

## Starting

`./start` runs `server/server.py`, which does, in this order:

1. **A waiting import** (Settings > Server > Backup and restore > Import) is copied
   into `data/` (`backup.apply_pending()`): first, before any file is opened.
2. **The data versions**: `upgrade_data.upgrade()` converts every older file
   in `data/` to the version this HomeSDN reads (forward only, keeping the old
   files). A file from a newer HomeSDN, or one that can't be converted, stops
   the start with a message, and nothing is converted.
3. **The settings** are read (`settings.load()`), the server's SSH key made if
   missing, the web interface's addresses bound (a busy one fails now).
4. **The running parts** start, each a thread: the status monitor, the job
   runner, the image cleaner, the automatic setup, the history tracker,
   beacon requests, discovery.
5. **The `Server` object** is made with them, and the web interface serves it.

## The running parts

| Part | Module | Does |
|---|---|---|
| Status monitor | `server/status.py` (`StatusMonitor`) | reads every AP over SSH every second (`status_interval_s`), each on its own (one reading at a time per AP, shown as soon as it's there: a slow AP keeps its last reading, with `"slow": seconds`, and doesn't hold up the others); offline ones are retried every 15 s |
| Job runner | `server/jobs.py` (`JobRunner`) | one job at a time (apply, build, flash); what a job prints is its log |
| History tracker | `server/tracker.py` (`Tracker`) | follows each AP's log (`logread -f`), records moves in `history.db` |
| Automatic setup | `server/auto_setup.py` (`AutoSetup`) | applies everything to a flashed or adopted AP once it's back |
| Discovery | `server/discovery.py` (`Discovery`) | finds new APs by multicast, follows adopted DHCP ones |
| Beacon requests | `server/beacon.py` (`BeaconRequester`) | asks devices without 802.11k link measurement for signal reports |
| Image cleaner | `server/firmware_api.py` (`ImageCleaner`) | deletes old built images |
| Logins | `server/auth.py` (`Auth`) | users, sessions, lockouts |
| Terminals | `server/terminal.py` (`Terminals`) | shells on the APs (Devices > Terminal), each its own SSH connection and a thread reading it; closes the ones nobody reads |

They share one SSH connection per AP (`network/ssh_manager.py`,
`SSHSessionManager`, owned by the status monitor); only a terminal opens one
of its own (`SSHSessionManager.connect`), which it closes when it ends.

## The ways in

`web-ui/web.py` is the only way in today. Another (a command line, a unix
socket) would make its own requests into the same `Server` methods, with the
same `user` argument and exceptions ([Server API](server-api.md#conventions)),
and needs nothing else from the web interface.

The scripts in `server/network/` and `server/firmware/` are also run directly
from the command line ([Command line](command-line.md)); they share the
modules, not the `Server` object, and check the data versions too.
