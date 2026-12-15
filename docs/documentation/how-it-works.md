# How it works

## The big picture

![The browser talks HTTP to the web interface (web-ui/web.py), which calls the server (server/service.py); the server configures the APs over SSH and keeps everything in data/](images/how-it-works.svg)

- **The APs run OpenWrt** and are configured with OpenWrt's own tools (`uci`,
  `wifi`, the network and firewall services) over **SSH**. HomeSDN installs
  nothing on them except its SSH key, the file that announces the AP for
  discovery (`/etc/umdns/homesdn.json`) and, when it builds their firmware, a
  first-boot setup script.
- **`data/network.json` describes the whole network**: the APs, VLANs, wifi
  networks, channels, roaming settings. The web UI edits it; **Apply** makes the
  APs match it.
- **The server** (`server/`) does all the work: it reads the APs' status, keeps
  the history, runs apply and firmware jobs, checks permissions.
- **The web interface** (`web-ui/`) is only the HTTP side: the page, and its
  requests turned into calls to the server. Other ways in (a command line, a
  unix socket) can use the same server object later.

## The folders

| Folder | What |
|---|---|
| `start` | starts `server/server.py` |
| `server/server.py` | starts the server's parts, then the web interface |
| `server/service.py` | the `Server`: one method per action (with its permission check) |
| `server/auth.py` | users, logins, sessions, permissions |
| `server/settings.py` | the server's settings (`data/settings.json`): defaults, limits, checks |
| `server/network_config.py` | reading, checking and saving `network.json`, and which permission a change needs |
| `server/backup.py` | export and import of `data/` |
| `server/status.py` | reads every AP's status in the background |
| `server/tracker.py` | follows the APs' logs: who moved where (the History) |
| `server/jobs.py`, `server/changes.py` | apply jobs, and what changed since the last apply |
| `server/wifi_partial.py` | the wifi step for only the networks that changed |
| `server/auto_setup.py` | sets flashed (and adopted) APs up again once they're back |
| `server/discovery.py` | finds new APs by multicast (mDNS) to adopt, follows adopted DHCP ones to a new address |
| `server/beacon.py` | asks devices without 802.11k link measurement for beacon reports |
| `server/network/` | the scripts that configure an AP (one per step), SSH, `network.json` defaults |
| `server/firmware/` | building images (OpenWrt's build server) and flashing |
| `server/firmware_api.py` | the firmware page's side of it: what's built, build and flash jobs |
| `server/config/` | what runs on the APs: the first-boot setup that goes into the images, the rollback service (`ap/`); the package lists |
| `server/project.toml`, `server/version.py` | name, version, license, the commit a package was made from |
| `server/paths.py` | where `data/` and the other folders are |
| `server/network/data_format.py` | the files in `data/`, the version of each, reading and writing them |
| `server/upgrade_data.py` | converts `data/` to this version's formats (the server calls it when it starts; also a command) |
| `web-ui/web.py` | the HTTP side: routes, login cookie, listening |
| `web-ui/static/` | the page: HTML, JavaScript, CSS |
| `data/` | yours: made on the first start, never in the package |

## The control plane

One VLAN is the **control plane** (VLAN 1 unless you change it). It is where:

- every AP has the address HomeSDN connects to (the *host* of the AP),
- HomeSDN reaches the APs by SSH,
- new APs come up after a flash (by DHCP).

It must be **static** (the APs get the addresses you give them) or **DHCP** (they
get them from your router: reserve them there, so they don't change), and it
needs a firewall zone. HomeSDN refuses a configuration that breaks these rules.
Its zone's policies are up to you: one that blocks SSH (input REJECT or DROP)
locks HomeSDN out, and the apply is rolled back (see [Rollback](#rollback)).

## Applying

**Saving** in the web interface doesn't write `network.json`: the edits are
kept as **pending changes** (`data/network.pending.json`, the config they were
made on and the config as saved). What differs between the two is put on top
of `network.json` as it is now, so what the server changed meanwhile (an
adopted AP, a DHCP address that moved) stays. **Applying** them runs the steps
on every AP they change at once, all or nothing (see [Rollback](#rollback)):
only when every one of those APs took them, and can still be reached, are they
written to `network.json`. Otherwise every AP goes back to its previous
settings, `network.json` stays as it was, and the changes stay pending.

**Apply** makes the APs match `network.json`, in **steps**, each a script in
`server/network/`:

| Step | What it sets on the AP |
|---|---|
| hostname | the AP's name |
| vlans | the switch / bridge VLANs, the AP's addresses, discovery (restarts the network if changed) |
| firewall | the firewall zones and which VLANs are in them (only reloads the firewall) |
| wifi | the wifi networks meant for this AP (one sub-step per network) |
| radios | country, channel, width and transmit power of each radio |
| usteer | band steering and roaming settings |
| crontab | the cron jobs of its wifi networks |

Each step reads the AP's current settings, changes only what differs, and
reloads only the services it changed: nothing restarts when nothing changed.

**What needs applying** is worked out by the server: after each apply it keeps a
fingerprint of exactly the part of `network.json` each step used for each AP
(`data/applied.json`). A step is pending for an AP when its fingerprint changed,
when it was never applied, or when the AP looks reset (its hostname isn't its
name) or was flashed. **Apply changes** runs only the pending steps, only on
those APs.

**Offline APs** are skipped and stay pending (unless you ask to stop when any AP
is unreachable); apply them again when they're back.

### Rollback

A wrong setting can cut an AP off: a firewall zone that blocks SSH, a VLAN
that takes the control plane away, a wrong address. Then the server can't
reach it to fix it, and discovery can't find it. So every apply can be undone
by the **AP itself**:

1. Before changing anything, the server installs a small service on the AP
   (`/etc/init.d/homesdn-rollback`, from `server/config/ap/`). The AP saves
   its settings (`/etc/config`, the discovery file, the crontab, whether
   usteer runs) and starts a watchdog.
2. While the steps run, the server tells the AP every few seconds that it's
   still there.
3. When they're done and something changed that could cut the AP off (its
   network or firewall), the server waits for the network to settle (15 s
   after a network change, 3 s after a firewall change), then connects again
   with a **new** connection (the way it reaches the AP from now on) and
   confirms. When only things that can't cut it off changed (wifi networks,
   channels, its name, roaming, cron jobs, discovery) or nothing did, it
   confirms at once over the connection it has. The saved settings are dropped.

The AP puts the saved settings back and restarts its network on its own
(the saved copy is deleted after that; until then, a power cut in the middle
just puts it back again at the next boot):

- when it hasn't heard from the server for `apply.rollback_s` seconds (90 by
  default, Settings > Server > *Applying*), including when the server stops in
  the middle;
- when it restarts before the changes were confirmed (switched off, a power
  cut): the saved copy is on flash with a *rollback-pending* mark, which the AP checks
  at boot, before its network starts. It starts with the saved settings;
- when discovery (umdns) ran before and doesn't any more.

A step that fails while the AP still answers is also undone at once: an
apply is all of it, or none of it, on each AP. Applying pending changes goes
further: all of it or none of it on **every** AP they change. Each AP is
checked after its steps, but only confirmed once all of them were; when one
fails, the others are told to go back too. The Output says what happened
(*back with its previous settings*); the AP's changes stay pending: fix the
settings and apply again. The AP's system log has it too
(`logread | grep homesdn-rollback`).

A change that moves an AP to an address the server doesn't know yet can't be
confirmed, so it's undone. Change addresses in `network.json` first, or set
`apply.rollback_s` to 0 for that apply.

## Status, history and roaming

- **Status**: the server reads every AP over SSH every second (configurable):
  model, OpenWrt version, uptime, radios, every connected client with its signal,
  speed and data used, and usteer's view. An AP that doesn't answer is tried
  again every 15 s, so it doesn't slow the others down.
- **History**: the server follows each AP's hostapd log live (`logread -f`) and
  records every client that connects, leaves or roams, whether usteer asked it to
  (802.11v) and whether it used fast transition (802.11r). It's kept in
  `data/history.db` (90 days by default).
- **Beacon requests**: for clients that don't report the signal they hear
  themselves (802.11k link measurement), the APs ask them now and then (802.11k
  beacon reports), so the "also hears" information is complete.

## Discovery and adoption

Images built here announce the AP by **multicast** (mDNS) on the control plane,
with the id of the HomeSDN that built them. The server listens and asks now and
then; APs of another HomeSDN are ignored. Every AP heard is checked over SSH with
the server's own key. A new one is listed under Network > Devices >
**Discovered** until someone **adopts** it (it's added to `network.json` on the
control plane by DHCP, then set up by itself, like after a flash). An adopted AP
that gets its control-plane address by DHCP is followed when it shows up at
another address with the same SSH host key. Details:
[Firmware: Discovery](firmware.md#discovery).

## SSH and keys

- HomeSDN has its **own SSH key** (`data/ssh/id_ed25519`, made on the first
  start) and only logs in with it (your PC's keys too, if you allow it in the
  settings). It adds itself to any AP that lacks it, once per AP.
- The **APs' host keys** are recorded the first time (`data/ssh/known_hosts`).
  A changed host key is refused, except right after HomeSDN flashed that AP
  (once, within an hour by default: `firmware.new_key_hours`).
- **Your public keys** (Firmware > SSH keys) go into every image HomeSDN builds,
  so you can still log in to the APs yourself.

## Firmware

HomeSDN builds images on OpenWrt's own build server (the one the OpenWrt
Firmware Selector uses), with the packages an AP needs and a **first-boot
script**: SSH keys, the control-plane VLAN, the firewall zone, the wireless
country and time zone, wifi off until configured. After a flash the AP comes up on the control plane by DHCP, and
HomeSDN sets it up again by itself. Details: [Firmware](firmware.md).

## Logins and permissions

- Users and their permissions are in `data/users.json`; passwords are stored as
  scrypt hashes.
- A login is a random session token in a cookie (`HttpOnly`, `SameSite=Strict`);
  the server keeps only its hash, with an expiry (24 h idle, 7 days at most by
  default). Changing a password or removing a user ends its sessions. Each
  user sees their sessions on their Profile and can end them; an admin sees
  and can end everyone's (Settings > Users).
- Too many wrong passwords from one address lock it out for a while.
- Every action checks a **permission** in the server:

| Permission | Allows |
|---|---|
| `admin` | everything, including users and settings |
| `overview` | the Overview: APs, clients, status |
| `history` | the History |
| `wifi` | wifi networks: edit them and see their passwords (their cron jobs: `admin` only, they run as root on the APs) |
| `access-points` | add / remove / edit APs; adopt discovered ones |
| `vlans` | VLANs and firewall zones |
| `channels` | channels, width, power, country; the channel planner |
| `roaming` | usteer settings (roaming, band steering) |
| `apply` | push changes to the APs |
| `reboot` | reboot APs |
| `firmware` | build images and flash APs (flashing wipes an AP) |

The web UI only shows the pages a user may open.

## Security

- **Only this machine by default**: the web UI listens on `127.0.0.1` unless you
  change it, because it shows wifi passwords. To use it from the network, put it
  behind a reverse proxy with **HTTPS**, e.g. Caddy: HomeSDN leaves HTTPS to the
  proxy on purpose ([why, and how](installation.md#https-with-a-reverse-proxy)).
- **Logins**: give each person their own user with only the permissions they
  need. Wifi passwords are only sent to users with the `wifi` permission.
- **Requests from other sites** that would change something are refused (the
  browser's `Origin` must be HomeSDN's own), and the session cookie is
  `SameSite=Strict`, so another page can't act for you.
- **The APs**: SSH by key only; the server's key and yours are on them. Their
  host keys are pinned, so an impostor on an AP's address is refused.
- **`data/`** holds the wifi passwords, the server's SSH key and the users: keep
  it (and its backups) readable only by the user running HomeSDN. HomeSDN makes
  the sensitive files private (`600`, `700`).
- **The AGPL**: if you run a modified HomeSDN for other people, offer them its
  source code (set `source_url` so the footer links to it).

