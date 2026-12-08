# How it works

## The big picture

```
 browser --HTTP--> web-ui/web.py --calls--> server/service.py (Server) --SSH--> the APs
                   (the web interface)      (everything HomeSDN can do)        (OpenWrt)
                                                     |
                                                     v
                                                  data/  (your network, users, history, ...)
```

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
| `server/config/` | the first-boot setup that goes into the images, the package lists |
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
get them from your router: reserve them there, so they don't change), and its
firewall zone must accept input, or HomeSDN would lock itself out. HomeSDN
refuses a configuration that breaks these rules.

## Applying

**Apply** makes the APs match `network.json`, in **steps**, each a script in
`server/network/`:

| Step | What it sets on the AP |
|---|---|
| hostname | the AP's name |
| vlans | the switch / bridge VLANs, the AP's addresses, the firewall zones (restarts the network if changed) |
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
| `roaming` | usteer settings; the roaming calculator |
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

