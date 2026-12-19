# Maintenance

## Backups

Everything that is yours is in `data/`. The easiest backup is **Settings >
Server > Backup and restore > Export**: a `.tar.gz` of all of `data/` (the
built firmware too), taken safely while HomeSDN runs. **Import** restores one:
HomeSDN restarts by itself with it.

By hand, while HomeSDN is stopped:

```sh
systemctl stop homesdn
tar czf homesdn-data-$(date +%F).tar.gz -C /opt/homesdn data
systemctl start homesdn
```

To restore, stop HomeSDN, put `data/` back next to `server/`, and start it again.

Either way the backup holds the wifi passwords and SSH keys: keep it private.
`data/images/` (built firmware) doesn't need backing up, since images can be
built again: you can leave it out of a backup made by hand.

Saving `network.json` from the web UI also keeps the previous version as
`data/network.json.bak`.

**Moving HomeSDN to another machine**: Export on the old one, install the new
one, and Import there (*Or restore a backup* on its setup page): it restarts
by itself. The APs keep trusting it: the server's SSH key comes along.

## Upgrading

Stop HomeSDN, unpack the new version, move `data/` into it, start it
([Installation](installation.md#upgrading)). When the new version reads
another format of `data/`, it converts it as it starts (below).

### Data versions

Every file in `data/` has the version of its format: `"data_version"` in each
JSON file, SQLite's `user_version` in `history.db`. HomeSDN reads only the
versions it was made for.

**When it starts**, before anything reads `data/`, HomeSDN converts every file
from an older version (or with none) to the version it reads, one version at a
time, and says so:

```
data/ converted to this version's formats: sessions.json 1 -> 2 (the files as they were: .../data/upgrade-backups/20261209-020038)
```

The files as they were are kept in `data/upgrade-backups/<time>/` (left out of
an export; delete it when all is well).

**Only forward.** A file from a **newer** HomeSDN can't be converted back: it
doesn't start then, and says which file. Run that version, or restore a backup
made before the upgrade. Nothing is converted unless every file can be.

**An imported backup** from an older version is converted the same way when
HomeSDN restarts with it; one from a newer version is refused when you import
it, before anything is replaced.

**By hand** (to see what would change, or for another folder), with HomeSDN
stopped:

```sh
python3 server/upgrade_data.py --check      # what would be converted (changes nothing)
python3 server/upgrade_data.py              # convert data/
python3 server/upgrade_data.py --data DIR   # another data folder (e.g. an unpacked export)
```

The command line scripts (`apply.py`, `channel_plan.py`, ...) don't convert:
they check the files they read, and say to start the server (or run the tool)
when one is older. After an upgrade, builds made by
the old version may show as *outdated* when the first-boot setup changed: build
again before the next flash.

## Packaging

`package.py` (in a git checkout) makes a release:

```sh
python3 package.py              # build/homesdn-<version>-<commit>.tar.gz
python3 package.py --dir OUT    # the same files in the folder OUT (e.g. for a Docker image)
```

- It takes the files git tracks, and new files git doesn't ignore; never
  `data/`, `build/` or Python caches.
- It writes into the **packaged** `server/project.toml` the commit, its
  date, the branch, and whether there were uncommitted changes (`modified`). The footer of a
  packaged HomeSDN shows them. Your checkout's `project.toml` isn't changed.
- `build/` is ignored by git.

Commit before packaging, or the package is marked *modified*.

### Versions and releases

`server/project.toml` says which version this is:

| Field | What |
|---|---|
| `version` | the version number, e.g. `0.2.0` |
| `release_name` | the release's name, shown after it: *0.2.0 (Sigma)* |
| `tagline` | what it is, in a line: *Access point management for small networks*, under the name on the login and setup pages and in the footer |
| `development` | `true` while that version is being worked on: the footer says *development snapshot* and a package's name ends in `-dev` (`homesdn-0.2.0-dev-...`). `false` for the release |
| `first_year`, `last_year` | the copyright's years, in the footer: *© 2026* while they're the same, *© 2026-2027* once `last_year` is bigger. Raise `last_year` for a release in a new year |
| `openwrt_min`, `openwrt_min_why` | the oldest OpenWrt the APs may run and images are built for (`"25.12"`), and why: the footers and the start message say *built for OpenWrt 25.12* (it may change in future versions); the Firmware page greys out older versions and refuses to build them ([Firmware: OpenWrt versions](firmware.md#openwrt-versions)) |

To release: set `development = false` (and `last_year` to this year), commit, tag the commit (`v0.2.0`),
package it. Then start the next version: a new `version` (and
`release_name`), `development = true` again.

## Publishing the documentation

`docs/` is a static website: `index.html` (the viewer), `docs.js`, `docs.css`,
`index.json` (the pages and their order) and `documentation/*.md`. Any static
host serves it as it is, at the root or under a sub-path:

- **GitHub Pages**: Settings > Pages > *Deploy from a branch*, folder `/docs`.
  `docs/.nojekyll` keeps GitHub from turning the Markdown into HTML pages (the
  viewer reads the Markdown itself).
- **Any web server**: copy the folder, e.g. to nginx's root.
- **To look at it locally**: `python3 -m http.server -d docs`, then
  `http://127.0.0.1:8000`, or open `docs/index.html` straight from the disk.
  Browsers don't let a page opened as a file read the other files, so for that
  it uses `docs/docs-bundle.js`: every page packed into one script. Packages
  have it; in a git checkout make it with `python3 docs/build.py` (and again
  after editing the docs; git ignores it). Over HTTP the viewer reads the files
  themselves, so a server always shows the current ones.

HomeSDN serves the same folder at `/docs/` and shows it in Help / Documentation.

## Troubleshooting

**The page can't be reached.** HomeSDN listens on `127.0.0.1` only by default:
reach it through a reverse proxy
([HTTPS with a reverse proxy](installation.md#https-with-a-reverse-proxy)), or
set the addresses in Settings > Server (or `./start --ip4 0.0.0.0:8080`) and
restart. The start message shows every address it listens on.

**Saving fails with "request from another site" behind a proxy.** The proxy
doesn't pass the `Host` header: in nginx add `proxy_set_header Host $host;`.

**An AP shows offline.** Can the HomeSDN machine reach its address on the
control plane (`ping`, `ssh root@...`)? The Devices page says why: *no answer
(timed out)*, *unreachable (no route)*, *SSH not answering (booting?)*, *login
refused*, *SSH host key changed*, or the error itself.

- *Login refused: the server's SSH key isn't on this AP*. Turn on
  Settings > Server > *Also use this PC's SSH keys* if your key is on this
  machine, or add the server's public key (Settings > Server) to the AP's
  `/etc/dropbear/authorized_keys` by hand.
- *Host key changed*: the AP was reset or reflashed outside HomeSDN, or something
  else answers on its address. If you know it's the AP: Devices > **Forget key**
  (admins), or `python3 server/network/known_hosts.py forget <address>`.

**A flashed AP doesn't come back.** It gets its address by DHCP on the control
plane: is the reservation in the router right, and is the control VLAN carried
the way the image expects (tagged / untagged on the VLANs page)? Its host key
changes with the flash; HomeSDN accepts the new one once.

**A new AP doesn't show under Discovered.** Only images built by this HomeSDN
(after discovery was added) announce themselves; others need **Add AP** with
their address. The server must be on the control plane's network (multicast
doesn't cross a router; in Docker, host networking). The Devices page says when
port 5353 is in use by something else, or when APs of another HomeSDN are
ignored. **Search now** asks again; the server's output says why an AP that
announced itself couldn't be checked. On the AP, `cat /etc/config/umdns` shows
the interface it announces on.

**Apply fails on one AP.** The Output shows its steps and the error. With no
pending changes, the other APs are still updated and the failed one stays
pending. Pending changes are all or nothing: every AP goes back and they stay
pending ([Pending changes](how-it-works.md#applying)). An AP whose changes
failed or cut it off goes back to its previous settings
([Rollback](how-it-works.md#rollback)): the Output says *back with its
previous settings*. When it says *not answering after the rollback time*,
check its power and cable; restarting it also brings the previous settings
back.

**Saving is refused.** The message says what's wrong (and the field is outlined
in red): fix it, or Discard.

**A build fails.** The Output shows the build server's answer. Check that the
device type is right (✓ on the Devices page), that the packages exist for that
OpenWrt version, and that the build server is reachable.

**Where are the logs?** What HomeSDN prints goes to its terminal (or
`journalctl -u homesdn` as a service). Each apply, build or flash keeps its own
output in the web UI while the server runs.
