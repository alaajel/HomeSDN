# User manual

The web UI has six groups in the navbar; groups with several pages show them
in a second row. Each page has its own address (`/overview`, `/vlans`, ...), so
you can bookmark them, and Back / Forward work. You only see the pages your
permissions allow.

```
Overview  |  Network  |  Apply  |  Firmware  |  Settings  |  Help / Documentation
```

On the right of the navbar:

- **Apply changes**: shown when something is waiting to be applied (see
  [Apply](#apply)). Grey when only flashed APs are waiting: the server sets those
  up by itself.
- **⚙ auto setup: ...**: flashed APs the server is setting up again (hover for each
  one's state).
- **☀ / ☾**: light or dark mode (kept in this browser).
- **Change password**, **Log out**.

The footer shows the version, the commit it was built from, the copyright and the
license.

Edits on the Network pages are kept in the page until you **Save** (the bar at
the bottom); **Discard** throws them away. Saving writes `network.json`; nothing
reaches the APs until you **Apply**.

---

## Overview

### Overview

*Open it: Overview > Overview.*

The live state of every AP, refreshed every second (choose the interval, or
*paused*, at the top right; **Refresh now** reads them at once).

- **The tiles**: APs online, clients, clients per band.
- **Cards**: one card per AP: model, uptime, its build marker, a tab per wifi
  network (SSID) with its clients: MAC, signal (bars: what the AP hears;
  next to the small screen icon: what the device reports, when it does), band,
  speed, data used,
  connected time. Click a client for everything known about it, including
  **also hears**: the signal of the other APs it hears.
- **Tree**: the whole network as a diagram: Network > APs > SSIDs > devices,
  live. A device's block moves to its new AP when it roams and fades out when it
  leaves. Click a device for its details card (again to close it).
  **Size**: small, medium, large, or **fit to screen** (as big as fits in the
  window, no scrolling).
- **Find a client**: type part of a MAC address to show only the APs that have it
  and its details.
- **Hide navbar / Show navbar**: hides the navbar (and footer) on this page, for
  a screen on the wall. The same button brings it back.

### History

*Open it: Overview > History.*

Client moves between APs and bands, recorded by the server from the APs' logs
(kept 90 days by default).

- **Period**, **Client** (a MAC), **Started by**: anyone / usteer (usteer asked
  the client to move just before) / client (it moved by itself) / usteer, not
  followed (usteer asked, the client stayed).
- **Live**: how often new moves are fetched.
- **Moves**: time, client, from, to, kind (another AP or another band), who
  started it, how (802.11r fast transition, or a full reconnect).
- **Clients**: per client, how often it moved and how many of those usteer
  started or were fast transitions.

---

## Network

### Wi-Fi networks

*Open it: Network > Wi-Fi networks.*

- **Global Wi-Fi settings** (top): 802.11r fast roaming, FT over DS, generate FT
  keys locally, 802.11k neighbour reports, 802.11v BSS transition, time
  advertisement and time zone. Every network set to **Global** uses them.
- **The table**, one row per network:

| Column | |
|---|---|
| Name | internal name (letters, digits, `_`); also the OpenWrt interface name |
| SSID | the name devices see |
| Band | 2.4, 5 or 6 GHz (6 GHz needs WPA3 or OWE) |
| VLAN | the VLAN it's bridged to |
| Security | the encryption, named as in OpenWrt: WPA2-PSK, WPA-PSK/WPA2-PSK Mixed Mode, WPA-PSK, WPA3-SAE, WPA2-PSK/WPA3-SAE Mixed Mode, OWE (encrypted, no password) or No Encryption. Under it the **cipher**: *auto* (OpenWrt picks CCMP, i.e. AES), or forced CCMP, CCMP-256, GCMP, GCMP-256, TKIP, or TKIP and CCMP (TKIP not with WPA3 or OWE). A value written in the raw JSON that isn't in the list shows as *(custom)* |
| Password | 👁 shows it |
| On | off: kept but not broadcast |
| usteer | steered by usteer between bands and APs |
| Isolated | clients can't reach each other through the AP |
| APs | All, or only the ticked ones |
| Options | Global or Custom; **More options** shows the network's own 802.11 options and its **cron jobs** (e.g. turn it off at night; they run as root on the APs, so only an admin can change them) |

Two enabled networks with the **same SSID on the same band on the same AP** are
refused (the red outline and message say which).

Before saving, the page also checks each network and outlines the field in red,
with the reason above the table:

- **Name**: letters, digits and `_`, and no two networks with the same one;
- **SSID**: not empty, at most 32 bytes (a letter like `é` takes two);
- **Password**: 8 to 63 characters (or 64 hex digits) for WPA-PSK, WPA2-PSK and
  the mixed modes, not empty for WPA3-SAE. A wrong one wouldn't stop the save
  otherwise, but the AP wouldn't start that network;
- **6 GHz**: only WPA3-SAE or OWE.

Users without the `wifi` permission aren't stopped by these: they can't change
the networks.

### VLANs

*Open it: Network > VLANs.*

- **Control plane** (dropdown): the VLAN the APs are managed on. Changing it asks
  first: every AP needs an address on it, and new firmware is built for it.
- **The table**, one row per VLAN:

| Column | |
|---|---|
| ID | 1-4094; *control* marks the control plane |
| Description | shown in the Wi-Fi VLAN lists |
| Mode | the APs' mode on it by default (each AP can pick its own on the Devices page). **static**: the APs can have an address of their own on it. **dhcp**: they get one from the router. **none**: only bridged, on every AP. The control plane is static or dhcp |
| Network, Gateway | the network with its prefix (`192.168.0.0/24`) and the gateway: required on static, optional on dhcp (needed there only for APs set to static). Under it: the APs' addresses on it |
| Firewall | the zone its interface is in on the APs |
| LAN untagged | the LAN ports carry it without a tag (one VLAN at most) |
| WAN tagged | the uplink carries it tagged; off: untagged (one VLAN at most) |
| Used by | wifi networks, usteer, APs with an address on it |

A VLAN used by a wifi network or usteer can't be deleted; the control plane is
locked. Switching a VLAN to none removes its network, gateway, firewall zone,
and the APs' addresses and modes on it (after asking). Switching it from static
to dhcp removes the addresses of the APs that follow the VLAN's mode (not on the
control plane, and not of APs set to static themselves).

- **Firewall zones**: the APs get exactly these zones (OpenWrt's own lan / wan
  zones are replaced). Per zone: **Input** (traffic to the AP itself: SSH, ping,
  usteer), **Output**, **Forward**: ACCEPT, REJECT or DROP. The control plane's
  zone must accept input.

### Devices

*Open it: Network > Devices.*

- **Discovered**: APs flashed with firmware built here that announce themselves
  on the network and aren't managed yet (checked with the server's SSH key
  first): address, model and build, MAC, uptime, when last heard. Give one a
  **Name** and **Adopt** it: it's added on the control plane by DHCP at its
  current address (reserve it in your router) and set up by itself. ✕ hides it
  until the server restarts. An AP that stops answering (switched off,
  unplugged) leaves the list after the next search, about a minute. **Search now** asks the network at once. *What
  discovery did* lists what was found, adopted, and APs followed to a new DHCP
  address ([Firmware: Discovery](firmware.md#discovery)).
- **Access points**: one row per AP:
  - **Name**: becomes its hostname: letters, digits, `-` and `_` (up to 63), and
    no two APs with the same one. A wrong name, or a missing or wrong address,
    is outlined in red and explained in the box above the table.
  - **Addresses**: one line per static or dhcp VLAN; **VLAN n ★** is the
    control plane (required: HomeSDN connects there). Each line has the AP's
    mode there, **static** or **dhcp** (*(default)* marks the VLAN's own), and
    its address:
    - **static**: its own address; empty on another VLAN than the control plane:
      no address there, the AP only bridges it.
    - **dhcp**: from the router. On the control plane, enter the address the
      router gives it (reserve it there); elsewhere there's none to enter.
  - **Type**: its OpenWrt device id, with ✓ / ✗ (is it in OpenWrt's list) and
    **Detect** (read it from the AP).
  - **Status**, **Model / OpenWrt** (and its build marker), **Uptime**,
    **Settings saved** (flash, or RAM: lost on reboot).
  - **Reboot**, ✕ (stop managing it).

  With only the `reboot` permission the list is read-only: Reboot is all you can
  use there.
- **Router**: managing the main router will come later.

### Channels

*Open it: Network > Channels.*

- **Wireless country**: sets the allowed channels and power on every radio. A
  new setup has none: pick yours (it's the law where you are). It also goes
  into the firmware's first-boot script.
- **Plan channels**: finds which APs cover the same area (from the signal each AP
  hears from the same devices: nothing is scanned) and picks channels and widths
  so neighbours don't share one. Choose the samples, the channels per band, *only my
  devices*, *keep widths*, *use channels with radar*. Review the plan, then
  **Save plan** (saved to `network.json`, ready to apply) or **Only fill in the
  table** (to adjust it first).
- **Radios per AP**: channel (or auto), width and transmit power per AP and
  band. Empty: left as it is on the AP. The check column says when a value isn't
  allowed for that radio or country. **Re-read radios** asks the APs again. An
  AP that is offline isn't asked (it shows *not reachable*, with what it last
  said, if anything), so the page doesn't wait for it.

### Roaming

*Open it: Network > Roaming.*

usteer's settings, the same on every AP: when a client is asked to look for a
better AP, when it's moved, by how much better the other AP must be, band
steering to 5 GHz, intervals, the VLAN usteer talks on, logging. The *Default*
column shows the saved default copy (**Reset to defaults** goes back to it).

**Calculate best values** reads, from all APs together, the signal each hears
from your connected devices (nothing changes, clients aren't disturbed) and
suggests values for your house.

### Advanced

*Open it: Network > Advanced.*

The whole `network.json` as text, for what the other pages don't cover. It's
checked before it's saved (the same checks as everywhere); the previous file is
kept as `network.json.bak`. Admins only. An AP's address for HomeSDN (its
*host*) isn't in it: it's always its address on the control plane (`addresses`).

---

## Apply

*Open it: the Apply page.*

- **After flashing**: flashed (and newly adopted) APs the server is setting up,
  and where each is (waiting, settling, queued, applying, retry, gave up), with a
  link to the job's log. Its timers are settings (Settings > Server > *After flashing*).
- **Changes since the last apply**: per AP, the steps waiting and why.
  **Apply changes** runs exactly those (your unsaved edits are saved first).
- **Or choose yourself**: pick steps and APs and **Apply selected**; it runs them
  whether they changed or not (nothing restarts where nothing changes).
- **Only when every AP is reachable**: off (default): offline APs are skipped
  and stay pending. On: nothing is done if any AP is offline.
- **Output**: the job's log, live.

One job runs at a time (apply, build or flash).

---

## Firmware

*Open it: the Firmware page.*

See [Firmware](firmware.md) for the whole process.

- **Version**, **package groups**: what to build.
- **The APs**: type, what's running now, **On the AP** (its build marker: latest
  build, an older one, or none), **Ready to flash** (the build a flash would use,
  ✓ when it matches the current settings), **Build**, **Flash...**.
- **Flash all...**: every AP, one after the other (you type *flash all* to confirm).
- **Build for another device**: any OpenWrt device, e.g. a new AP still on its
  stock firmware.
- **Output**: the log of the build or flash running now, with a progress bar.
- **Downloads**: the built images, with the file a flash uploads and the factory
  files; deleted after a day (Settings).
- **Package groups**: the packages in the images (editable; *required* groups are
  always in). The default has two required groups: `unwanted` (what a dumb AP
  doesn't need, removed) and `base-ap` (full wpad, usteer, umdns).
- **SSH keys put on the APs**: your public keys, built into every image next
  to the server's own (always there). Without one of yours, builds still work,
  but only HomeSDN can log in to the APs.

---

## Settings

### Server

*Open it: Settings > Server.*

The server settings (`data/settings.json`), with their defaults, in groups: Web
interface, Logins, AP status, History and roaming, Firmware builds, After
flashing, Discovery, SSH. A setting that only matters for another one is shown
under it, indented, and greyed out while that one is off (e.g. the setup timers
under *Set up flashed APs by themselves*). Most take effect as soon as you save.
Only the listen addresses need a restart: changed, they're marked
**Restart required** (in red) until the server restarts. A number field can't
be saved empty. Behind a reverse proxy, put its address in **Trusted reverse
proxies** (Logins), so too many wrong passwords lock out only that client and
not everyone ([Installation](installation.md#tell-homesdn-about-the-proxy)). See
[Configuration reference](configuration.md#datasettingsjson).

**The server's SSH key**: its fingerprint and public key. It goes into every
image, and the server adds it to every AP it can reach that lacks it; **Check all
APs now** does that right away.

**Backup and restore**:

- **Export** downloads all of `data/` as a `.tar.gz`
  (`homesdn-data-<date>-<time>.tar.gz`): your network (with the wifi
  passwords), settings, users, the SSH keys (the server's private key too), the
  history and the built firmware. Keep the file private.
- **Import** takes such a file. Its files replace the ones in `data/` (what it
  doesn't have stays), and the server **restarts by itself** to use them (the
  page waits and comes back). While an apply, build or flash runs it can't
  restart: the import then waits until the next restart.

**Restart server** (next to Save) starts the server again: same program, same
options, the page waits and comes back by itself (you stay logged in). It
applies a waiting import and the settings marked *Restart required*; the page
offers it after saving those. Not while an apply, build or flash runs.

### Users

*Open it: Settings > Users.*

Add users with a password and permissions, change their permissions or
password, remove them. The last user can't be removed (without users anyone
could set the server up again). Permissions are explained in
[How it works](how-it-works.md#logins-and-permissions).

---

## Help / Documentation

This manual, inside the web UI: the pages on the left, links between them
work, and each page has its own address (`/help#firmware`,
`/help#configuration/vlans` for a heading).

It's the documentation site of the version you're running, the `docs/` folder:
`index.json` lists the pages in order (id, title, Markdown file in
`docs/documentation/`), and `index.html` shows them. It's also at `/docs/` on
its own, and works from any web server, e.g. `python3 -m http.server -d docs`.
To add a page: put its `.md` file in `docs/documentation/` and add it to
`index.json`.
