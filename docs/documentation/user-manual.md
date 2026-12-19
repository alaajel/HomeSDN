# User manual

Every page of the web UI: where it is, who can open it, what it shows and what
you can do on it.

## The pages at a glance

| Page | Where | Permission | What it's for |
|---|---|---|---|
| [Overview](#overview) | Overview > Overview | `overview` | the APs and their clients, live |
| [History](#history) | Overview > History | `history` | client moves between APs and bands |
| [Wi-Fi networks](#wi-fi-networks) | Network > Wi-Fi networks | `wifi` | the wifi networks and their options |
| [VLANs](#vlans) | Network > VLANs | `vlans` | the VLANs |
| [Firewall](#firewall) | Network > Firewall | `vlans` | the firewall zones, and the control plane's zone |
| [Devices](#devices) | Network > Devices | `access-points` or `reboot` | the APs: addresses, type, status; new APs to adopt |
| [Channels](#channels) | Network > Channels | `channels` | country, channels, widths, transmit power |
| [Roaming](#roaming) | Network > Roaming | `roaming` | usteer's roaming and band steering settings |
| [Import from router](#import-from-router) | Network > Import from router | `vlans` | VLANs, firewall zones and forwardings read from your router |
| [Apply](#apply) | Apply | `apply` | pushing the saved settings to the APs |
| [Firmware](#firmware) | Firmware | `firmware` | building images and flashing APs |
| [Server settings](#server-settings) | Settings > Server | `admin` | the server's settings, its SSH key, backups |
| [Users](#users) | Settings > Users | `admin` | logins, permissions, everyone's sessions |
| [Profile](#profile) | your name, at the top right | anyone logged in | your password and your sessions |
| [Help](#help) | Help / Documentation | anyone | this documentation |

You only see the pages your permissions allow. The permissions are explained in
[How it works](how-it-works.md#logins-and-permissions).

---

## Finding your way

### The navbar

The top row has six groups:

```
Overview  |  Network  |  Apply  |  Firmware  |  Settings  |  Help / Documentation
```

A group with more than one page shows its pages in a second row. Clicking a
group opens the page you last used in it. Every page has its own address
(`/overview`, `/vlans`, ...), so you can bookmark it, and Back and Forward work.

On the right of the navbar:

| Item | What it does |
|---|---|
| **Apply changes** | shown when something is waiting to be applied, with the number of APs. It saves your edits first, then applies (see [Apply](#apply)). Grey when only flashed APs are waiting: the server sets those up by itself |
| **⚙ auto setup: ...** | flashed APs the server is setting up again. Hover over it for each AP's state |
| **☀ / ☾** | light or dark mode, kept in this browser |
| 👤 *your name* | who is logged in; opens your [Profile](#profile) (password, sessions) |
| **Log out** | ends this login |

The footer shows what HomeSDN is (*Access point management for small networks*), the version and its release name (e.g. *0.2.0 (Sigma)*), and
*development snapshot* when it isn't the release itself but work on that
version; then *built for OpenWrt 25.12* (the OpenWrt this version is built for,
on the APs and in the images; it may change in future versions: hover it for
why), the commit it was built from, the copyright and the license. The login
and setup pages say *built for OpenWrt 25.12* too.

### Saving and applying

Changes on the Network pages happen in two steps:

1. **Save**: edits stay in the page until you press **Save** in the bar at the
   bottom (**Discard** throws them away). Saving keeps them as **pending
   changes** on the server (`data/network.pending.json`): they survive a reload,
   and the other users see them too. `network.json` isn't changed yet. The page
   checks the edits first and refuses to save while something is wrong
   (outlined in red, with the reason).
2. **Review**: [Pending changes](#pending-changes) lists every saved change
   (old → new) and the APs it changes. **Apply changes** in the navbar opens it.
3. **Apply**: nothing reaches the APs, and nothing is written to
   `network.json`, until you apply. The pending changes go to every AP they
   change, all or nothing: only when every one of them took them (and the server
   can still reach it) are they written to `network.json`. When one fails, every
   AP goes back to its previous settings ([Rollback](how-it-works.md#rollback))
   and the changes stay pending.

Leaving the page with unsaved edits asks first.

---

## Overview

*Overview > Overview. Needs `overview`.*

The live state of every AP and every connected client.

### What you see

- **The tiles**: APs online, clients, and clients per band.
- **Cards** (the default view): one card per AP with its model, uptime and
  build marker, and a tab per wifi network (SSID) plus **All**. An AP that's
  slow to answer (busy, e.g. restarting its wifi during an apply) shows its
  last reading with *no answer for N s*; the others keep updating. Each tab
  lists the clients:

| Column | |
|---|---|
| MAC | the client's MAC address; click it to find the client |
| SSID | the network it's on (in the *All* tab) |
| Band | 2.4G, 5G or 6G |
| Generation | the client's Wi-Fi generation as an icon: a Wi-Fi fan with its number, 4, 5, 6, 6E (Wi-Fi 6 on 6 GHz), 7 (and 8, once OpenWrt reports it); an L for older (legacy) a/b/g clients, and a question mark for a generation the page
doesn't know yet (a newer one the server reports before the page is updated). Hover it for the name. The tree shows it in each device's block too |
| Signal | bars and dBm: how the AP hears the client. Next to the small screen icon: what the client reports hearing, when it supports 802.11k |
| Speed now | traffic to and from the client right now |
| Link | the speed of the radio link, both ways |
| Data | data sent and received since it connected |
| Connected | how long it has been connected |

- **Tree**: the whole network as a diagram: Network > APs > SSIDs > devices,
  live, in a box that fills the window. The Network block is in the middle and
  the APs are around it (spread to the sides on a wide screen), each with its
  SSIDs and their devices growing away from the middle (above it, upside down).
  Each SSID's devices are in columns, in the shape that shows biggest in the
  box, each device linked to the one next to it in its column. A device's block shows its MAC, band and Wi-Fi
  generation, and its signal. A device's block glides to its new AP when it roams, comes out of its SSID
  when it joins, and fades out when it leaves; the others glide to their new
  places.

A card shows a red warning when usteer should run on that AP but doesn't.

### What you can do

- **Click a client** for everything known about it: link speeds, signal to
  noise, retries, which 802.11k/v features it supports, and **also hears**: how
  strongly it hears the other APs.
- **Find a client**: type part of a MAC address in the search box. Only the APs
  that have it are shown, with a details card that also lists its recent moves.
  One card per device: while it moves, the old AP still lists it for a few
  seconds; the card shows the AP that hears it best and says *also seen on …
  (moving)*.
- **Cards / Tree** switches the view. In the tree:
  - **Zoom**: the mouse wheel, two fingers, or **−** / **+**. Drag the
    background to pan.
  - **Fit** (on at first): the whole tree, as big as fits (on a big screen up
    to 2.5 times), and it keeps fitting as the tree changes. Zooming or
    dragging turns it off; click it to fit again.
  - **Drag any block** to move it, and it stays where you drop it. What hangs
    from it follows, as if on springs (an AP's SSIDs and their devices, an
    SSID's devices); blocks it bumps into are pushed aside, and settle where
    there's room. A device dropped out of its column is linked to its SSID.
    The blocks only move while something changes: the rest of the time
    nothing runs.
  - **Re-arrange** puts every block back in its place. **Auto-arrange** (on or
    off, remembered in this browser): on, a block you drag goes back to its
    place when you let go, so the tree always keeps its own layout (Re-arrange
    is then greyed out). Where blocks were dragged isn't saved: reloading the
    page lays the tree out again.
  - With a device selected (clicked, or found with the search), its details
    card shows under the tree, and the tree's box makes room for it. The Overview
  uses the whole width of the window, one AP card per row. Click a device for its details card, and again to close it.
- **Update interval**: every 1 to 30 seconds, or *paused*. **Refresh now** reads
  every AP at once.
- **Hide navbar**: hides the navbar and footer, for a screen on the wall. The
  same button (**Show navbar**) brings them back.

---

## History

*Overview > History. Needs `history`.*

Every time a client moved to another AP or band, recorded by the server from the
APs' logs. It's kept 90 days by default (Settings > Server > History and
roaming).

### What you see

- **Client moves**, the heading; next to it, how many APs are being recorded
  from (and which aren't). *How the history works* (under it) explains the
  words used.
- **The tiles**: moves, to another AP, to another band, started by usteer, with
  802.11r, and usteer requests that weren't followed.
- **Moves**, newest first:

| Column | |
|---|---|
| Time | when it happened |
| Client | the client's MAC; click it to show only that client (again to show everyone) |
| From → To | the AP and band before and after; under it, what changed: another AP, another band, or another network (or *usteer request* for one not followed) |
| Started by | **usteer** (usteer asked it to move just before) or **client** (it moved by itself) |
| How | **802.11r** (fast transition, no full reconnect) or **full reconnect**, with how long it was offline |

- **Clients**: per client, how often it moved, how many of those usteer started,
  how many used 802.11r, and its last move.

### What you can do

- **Period**: the last hour, 6 hours, 24 hours, 7 days or 30 days.
- **Started by**: anyone, usteer, client, or *usteer, not followed* (usteer
  asked, but the client stayed).
- **Filter by MAC**: part of a MAC address.
- **Live** (top right): adds new moves as they happen; choose how often it
  checks. The tables only change when there's something new. **Reload** loads
  the whole period again.

The filters and Live are remembered in this browser.

---

## Wi-Fi networks

*Network > Wi-Fi networks. Needs `wifi`.*

The wifi networks. Each row is one network, on every band ticked.

### What you see

**The table**, one row per network (*How Wi-Fi networks work*, under the
title, sums it up):

| Column | |
|---|---|
| Network | **SSID**: the name devices see; **name**: the internal name (letters, digits and `_`), also the OpenWrt interface name |
| Bands | 2.4, 5 and / or 6 GHz (see *One network on several bands* below) |
| VLAN | the VLAN it's bridged to |
| Security | the encryption, named as in OpenWrt (see below), under it the cipher, and the password (👁 shows it) |
| Switches | **on** (off: kept, but not broadcast); **usteer** (usteer steers its clients between bands and APs); **isolated** (its clients can't reach each other through the AP) |
| APs | **All**, or only the ticked APs |
| Options | **Global** or **Custom**. **More options** shows the network's own 802.11 options and its cron jobs |

**Global Wi-Fi settings** (the panel under the table): 802.11r fast roaming, FT
over DS, generate FT keys locally, 802.11k neighbour reports, 802.11v BSS
transition, time advertisement, time zone and mode. Every network set to
**Global** uses them.

**Security** choices:

| Choice | |
|---|---|
| WPA2-PSK | WPA2 with a password |
| WPA2-PSK/WPA3-SAE Mixed Mode | WPA3, with WPA2 for older devices |
| WPA3-SAE | WPA3 only |
| WPA-PSK/WPA2-PSK Mixed Mode | WPA and WPA2 |
| WPA-PSK | the old WPA only |
| OWE | encrypted, without a password |
| No Encryption | open |

With **OWE**, **Transition mode** (under the security) also puts up an open
network with the same SSID, for devices that can't do OWE: devices that can
connect to the encrypted one (a hidden network the AP names after the SSID,
e.g. *CafeOWE*), the others to the open one. The APs need OpenWrt 25.12 or
newer (older ones run plain OWE). Not on 6 GHz, which allows no open network:
the network is plain OWE there.

The **cipher** is *auto* (OpenWrt picks CCMP, which is AES) or a forced one:
CCMP, CCMP-256, GCMP, GCMP-256, TKIP, or TKIP and CCMP. *auto* is right for
almost everyone. TKIP can't be used with WPA3 or OWE, and makes the network slow.
A value written by hand in `network.json` that isn't in the list shows as
*(custom)*.

### What you can do

- **Add network**, or ✕ on a row to delete one.
- Edit any field, then **Save** and apply.
- **Cron jobs** (under **More options**): commands the APs run on a schedule,
  one per line, e.g. to turn the network off at night. They run as root on the
  APs, so only an admin can change them.

### One network on several bands

A network is one entry in `network.json` with the list of its bands. On the
APs each band is its own section (OpenWrt needs one per radio): the network's
name on its first band, and the name plus `_2ghz`, `_5ghz` or `_6ghz` on the
others. **More options** shows them, e.g. *2.4 GHz is wireless.home, 5 GHz is
wireless.home_5ghz*.

- A cron job that switches the whole network off names each section.
- Ticking a band is refused when its section name is already another network's
  (e.g. a separate network called `home_5ghz`), when another network already
  has the same SSID on that band, or for 6 GHz when the security isn't WPA3-SAE
  or OWE.
- Unticking the first band moves the network's own section to the next band.
  The last band can't be unticked: delete the network.

### Good to know

The page refuses to save while one of these is wrong, outlines the field in red
and says why above the table:

- **Name**: letters, digits and `_`, and no two networks with the same one.
- **SSID**: not empty, and at most 32 bytes (a letter like `é` takes two).
- **Password**: 8 to 63 characters (or 64 hex digits) for the PSK modes, not
  empty for WPA3-SAE. Otherwise the AP wouldn't start the network.
- **6 GHz**: only WPA3-SAE or OWE.
- **Same SSID on the same band** on the same AP, for two networks that are on.

Users without the `wifi` permission aren't stopped by these, since they can't
change the networks.

A **warning** (orange, not stopping a save) shows when you tick a band that none
of the network's APs has a radio for, e.g. *home won't be on 6 GHz: none of its
APs has a 6 GHz radio*, and marks that band with ⚠. It's shown until you save.
When only some of the APs have no radio for it, there's no warning: hovering
the band says where it won't be. Apply skips a network on an AP without a radio
for its band (and removes it there if it was on another band before). The bands are read
from the APs when the page opens; an AP that's offline isn't checked.

---

## VLANs

*Network > VLANs. Needs `vlans`.*

The VLANs every AP has. Their firewall zones are on the [Firewall](#firewall)
page.

### What you see

**Control plane** (the dropdown next to the title, with **Add VLAN**): the VLAN
the APs are managed on. *How VLANs work* (under the title) opens the details of
each setting.

**The table**, one row per VLAN:

| Column | |
|---|---|
| ID | 1-4094. *control* marks the control plane |
| Description | shown in the Wi-Fi page's VLAN lists |
| Mode | the APs' mode on it, by default (each AP can pick its own on the Devices page): **static** (an address of its own), **dhcp** (an address from the router), or **none** (only bridged) |
| Network | **network**: the network with its prefix (`192.168.0.0/24`); **gateway**: the router's address. Required on static, optional on dhcp. Under them: the APs' addresses on it |
| Firewall | the firewall zone its interface is in on the APs ([Firewall](#firewall) page) |
| Port rules | **LAN untagged**: the LAN ports carry it without a tag (one VLAN at most). **WAN tagged**: the uplink carries it with a tag; off: untagged (one VLAN at most) |
| Used by | the wifi networks, usteer, the APs with an address on it, and the custom port configs that carry it (*ports*) |
| 🔒 / ✕ | 🔒: the control plane, which can't be deleted; ✕ deletes a VLAN that nothing uses |

The port rules are the **default** for every AP: the line under the table says
which APs follow them and which have a custom port config of their own. New
firmware uses them too, for how the control plane first comes up.

### What you can do

- **Add VLAN**: type an id (1-4094) and press the button, or Enter. A new VLAN
  is tagged everywhere and only bridged.
- **Change the control plane** with the dropdown. It asks first: every AP needs
  an address on the new one, and new firmware is built for it.
- ✕ deletes a VLAN that nothing uses.

### Custom port configs

Below the table (*How custom port configs work* opens a summary). The port
rules apply to every AP and every port. To set one AP's LAN ports yourself,
pick it and press **Add**: its ports are read from the AP (it must be online),
with their role (wan, lan), link and speed, and the switch they're on
(swconfig, DSA, or network ports without a switch). You get a grid, a row per VLAN and a column per port:

- **U**: the port carries the VLAN untagged (at most one per port);
- **T**: tagged;
- **–**: not on that port.

It starts as the rules set it, so you only change what's different; hover a
cell to see what the rules would set there.

Safeguards, so a custom config can't cut the server off an AP:

- **The WAN port is locked** (🔒): every VLAN on it stays as the rules set it,
  the way the firmware first brought the AP up. With the control plane
  untagged there, all the other VLANs are tagged (a trunk). Only the LAN
  ports can be changed, the control plane on them too.
- **U where another VLAN is untagged** asks first, and says that one becomes
  tagged (and warns when it's the control plane).
- Taking the control plane off its last port asks first, and saving is refused
  until it's on a port again (only on boards without a WAN port: the WAN port
  always has it).
- The grid can be edited only once the AP's ports are read (until then it
  isn't known which port is WAN).
- Apply checks the same on the AP itself, before changing anything.

**Add VLAN** (with an id, in the AP's card) adds a VLAN only that AP has, e.g.
for cameras on its ports, marked *only* and the AP's name; type its description
in its row. It's only bridged (no address on the AP), its WAN port carries it
tagged (🔒), and you pick its LAN ports in the grid. Its id can't be one of the
VLANs above; ✕ at the end of its row removes it.

To make such a VLAN one of every AP, add it with the same id at the top (**Add
VLAN** above the table): it asks, then moves it there with its description, and
the AP keeps its ports for it. The other APs get it like any new VLAN: by the
port rules, or with a custom port config on its WAN port only, until you pick
their LAN ports.

**Read ports again** reads the ports and links again (a new port is added on
no VLAN); **Remove** puts the AP back on the rules, and removes its own VLANs. Save, then Apply: the VLANs
step sets the ports up. New firmware still starts with only the control plane;
the rest comes with Apply.

On swconfig the columns are the switch's port numbers, which may not match the
labels on the case; check the link column with one cable plugged in.

### Good to know

- The control plane can't be deleted, can't be *none*, and needs a firewall
  zone (picked on the [Firewall](#firewall) page or in its Firewall column).
- Switching a VLAN to *none* removes its network, gateway, zone, and the APs'
  addresses on it (it asks first).
- Switching a VLAN from static to dhcp removes the addresses of the APs that
  follow the VLAN's mode (not on the control plane, and not of APs set to
  static themselves). It asks first.
- Changing VLANs restarts the network on the APs when applied.

---

## Firewall

*Network > Firewall. Needs `vlans`.*

The APs' firewall zones: they get exactly these, which replace OpenWrt's own
`lan` and `wan` (with the forwardings and rules that use them). A VLAN goes in
a zone with its Firewall column on the [VLANs](#vlans) page.

### What you see

**Control plane zone** (the dropdown next to the title, with **Add zone** and
**Reset to defaults**): the zone of the control-plane VLAN, the one HomeSDN
manages the APs on. *How the firewall works* (under the title) sums up the
policies and forwardings. A zone that would cut HomeSDN off
says so in the list, e.g. *lan (input REJECT)*.

**The table**, one row per zone, laid out like OpenWrt's (LuCI): each zone is a
coloured block (`lan` green, `wan` red, the others a colour of their own).

| Column | |
|---|---|
| Zone ⇒ Forwardings | the zone (*control* marks the control plane's), then the zones it may forward to, e.g. `lan ⇒ wan`. With none, its Forward policy is shown instead |
| Input | traffic to the AP itself (SSH, ping, usteer): ACCEPT, REJECT or DROP |
| Output | traffic from the AP (discovery, DHCP) |
| Forward | traffic routed within the zone, and to zones it has no forwarding to |
| VLANs | the VLANs in it |

A **forwarding** lets traffic go from one zone to another (one way; the answers
come back), like OpenWrt's `lan ⇒ wan`. The APs don't use them (they bridge,
they don't route): they're copies of your router's, filled in by
[Import from router](#import-from-router).

### What you can do

- **Change the control plane zone** with the dropdown. It asks first.
- **Add zone**: type a name (a letter, then letters, digits or `_`, up to 11)
  and press the button, or Enter. A new zone rejects input and forwarding.
- Change a zone's policies in its row.
- **Reset to defaults**: back to OpenWrt's own firewall (`lan` open, `wan`
  closed, `lan ⇒ wan`). It asks first and says what changes: other zones and
  forwardings go, the control plane's VLAN goes in `lan`, and a VLAN whose zone
  goes gets none. Save, then Apply.
- **Add a forwarding**: in the zone's row, pick the zone it goes to from
  **+ add**. × next to a zone removes that forwarding.
- ✕ deletes a zone. It asks first, and says what goes with it: its VLANs then
  have no zone, and its forwardings are removed. The control plane's zone can't
  be deleted: pick another Control plane zone first.

### Good to know

- The control plane's zone must accept **input** (HomeSDN's SSH) and
  **output** (discovery). Otherwise the page warns: applying it fails, every AP
  goes back to its previous settings and nothing is saved to `network.json`
  (see [Rollback](how-it-works.md#rollback)), and no firmware image is built
  with it.
- Changing the control plane's zone or its policies changes new firmware images
  too: rebuild before flashing.

---

## Devices

*Network > Devices. Needs `access-points`; with only `reboot`, the list is
read-only and Reboot is all you can use.*

The APs HomeSDN manages, and new ones it found on the network.

### What you see

**Discovered** (with `access-points`), above the APs: APs flashed with firmware
built here that announce themselves on the control plane and aren't managed
yet. Each one was checked with the server's SSH key first. When none are found
it's one line, with **Search now**; *How discovery works* and *What discovery
did* open for more. A found AP gets a row:

| Column | |
|---|---|
| Address | where it is now |
| Model / OpenWrt | its model, OpenWrt version and build |
| MAC | its own MAC address |
| Uptime, Seen | how long it has been up, and when it was last heard |
| Name | the name it gets when adopted |

**Access points**, one row per AP:

| Column | |
|---|---|
| Name | becomes its hostname: letters, digits, `-` and `_` (up to 63), unique |
| Addresses | one line per VLAN with an address (see below). **VLAN n ★** is the control plane |
| Type | its OpenWrt device id, read from the AP (Detect, or when adopted). ✓ / ✗ says whether OpenWrt knows it. Once saved, it can't be changed |
| Status | online (and for how long), offline (and why), rebooting, or reflashing; then its model, OpenWrt version, build marker, and where it saves its settings: **flash**, or **settings in RAM only** (every reboot loses them) |

Its buttons (**Terminal**, **Reboot**, ✕) are at the end of the row.

Each **Addresses** line has the AP's mode on that VLAN (*(default)* marks the
VLAN's own) and its address:

- **static**: its own address. Empty on a VLAN other than the control plane: no
  address there, the AP only bridges it.
- **dhcp**: an address from the router. On the control plane, enter the address
  the router gives it, and reserve it there. On other VLANs there's nothing to
  enter.

### What you can do

- **Adopt** a discovered AP: give it a name and press **Adopt**. It's added on
  the control plane by DHCP at its current address (reserve that address in your
  router) and set up by itself. ✕ hides it until the server restarts.
  **Search now** asks the network at once; *What discovery did* lists what was
  found, adopted, and followed to a new address.
- **Add AP**: a new row to fill in by hand.
- **Detect**: reads the AP's type from the AP itself, on an AP that has none
  yet. The type can't be typed in or changed after it's saved: for an AP
  replaced by another model, remove it and add the new one.
- **Reboot** an AP, or ✕ to stop managing it.
- **Terminal** (admins): a shell on the AP, as root, like `ssh root@<AP>`, in a
  window over the page. Full-screen programs work (`vi`, `top`,
  `logread -f`, Ctrl+C). **Close** ends the shell; closing the tab does too,
  within a minute. Changes made there aren't in HomeSDN's settings: the next
  Apply can undo them.
- **Forget key** (admins): shows only in the Status cell of an AP that's
  *offline: SSH host key changed*. Use it only after you reflashed or reset
  that AP: its next key is then accepted. Otherwise something may be
  pretending to be the AP. (A flash from the Firmware tab doesn't need it:
  the new key is accepted once by itself.)

### Good to know

- A wrong name, or a missing or wrong address, is outlined in red and explained
  in the box above the table. Saving waits until it's fixed.
- An AP that stops answering leaves the Discovered list after the next search,
  about a minute. More in [Firmware: Discovery](firmware.md#discovery).

---

## Channels

*Network > Channels. Needs `channels`.*

The country, and each AP's channels, widths and transmit power.

### What you see

**Wireless country** (next to the title): sets the channels and power allowed
on every radio. A new setup has none: pick yours, it's the law where you are.
It also goes into new firmware images. *How channels work* (under the title)
opens a summary.

**Radios**, one row per AP and band. 6 GHz shows only when some AP has a 6 GHz
radio, and then only for the APs that have one (or have 6 GHz settings to fix):

| Column | |
|---|---|
| AP | its name, with a box to tick it for *Set several at once* |
| Channel | a channel, or *auto*. *As is*: left as it is |
| Width | 20 to 320 MHz, as the radio allows. *As is*: left as it is |
| Power (dBm) | the transmit power, picked from a list: *auto* (no fixed power, the radio picks; shown with what it runs at, or will), *max* (the most allowed on that channel, set when it's applied; shown with that limit), or a number of dBm up to that limit. *As is*: left as it is |
| On the AP | its channel, width and power right now; under it ✓ *fits the radio*, or what isn't allowed for that radio or country |

**Plan channels**, under the list (see below).

### What you can do

- **Set several at once**: tick the APs (the box by *AP* at the top of the
  list, or **All APs**, ticks them all), pick a band, and the channel, width
  and power; each starts at *no change*, so only what you pick is set. Only
  what every ticked AP can use is offered: the channels all of them have at that
  width (with each one's own width when it's *no change*), and power up to the
  lowest maximum. *– as is* clears that setting. **Set** fills in the list (APs
  without that band's radio are skipped, and named); then **Save**.
- **Plan channels**: finds which APs cover the same area, from the signal each
  AP hears from the same devices (nothing is scanned, clients aren't disturbed),
  and picks channels and widths so neighbours don't share one. Choose:
  - **Samples**: how long to measure (about a second each).
  - The channels to use per band: 2.4 GHz (1, 6, 11 or 1, 5, 9, 13), 5 GHz (all,
    no weather radar, no radar) and 6 GHz (all, or only the preferred ones), or
    your own list.
  - *Only my devices*, *keep widths*, and *use channels with radar*.

  Review the plan, then **Save plan** (saved, ready to apply) or **Only fill in
  the table** (to adjust it first).
- **Re-read radios**: asks the APs again what their radios can do.

### Good to know

- An offline AP isn't asked, so the page doesn't wait for it. It shows *not
  reachable*, with what it last reported, if anything.
- The page refuses to save a value the radio or country doesn't allow.

---

## Roaming

*Network > Roaming. Needs `roaming`.*

usteer's settings, the same on every AP: when a client is asked to look for a
better AP, when it's moved, how much better the other AP must be, band steering
to 5 GHz, the intervals, the VLAN usteer talks on, and logging.

### What you see

The settings in groups: **Moving clients to a better AP** (when a client is
asked to look for a better AP, when it's moved, how much better the other AP
must be, how often that's checked), **Band steering to 5 GHz**, **Between the
APs** (the VLAN usteer talks on, how often clients are asked how well they hear
the AP, local mode, IPv6) and **Logging**. Each has its unit next to it (dBm,
dB, ms, with the ms values in seconds too). Options usteer has that the page
doesn't know (set by hand in `network.json`) are under **Other options**.

A value that isn't its default shows the default under it, with ↺ to put it
back.

### What you can do

- Edit the values, then **Save** and apply.
- **↺** (under a changed value) puts that one's default back; **Reset to
  defaults** puts them all back.

Which networks usteer steers is set on the [Wi-Fi networks](#wi-fi-networks)
page (the *usteer* column).

---

## Import from router

*Network > Import from router. Needs `vlans`.*

Reads your router's settings and works out your network from them, so you don't
type in what the router already knows. The router must run OpenWrt; HomeSDN
logs in over SSH and only reads (`uci show network`, `firewall`, `dhcp`):
nothing is changed on the router.

### What you do

1. Give the router's **address**, the **SSH user** (`root`) and **port** (22),
   and its **password**, or leave the password empty when the router has
   HomeSDN's SSH key (Settings > Server shows it). The password is used for this
   one read and never stored. The router's SSH host key is recorded like an
   AP's: a router that later shows another key is refused.
2. **Read router**. You see what the router has, and what it would change in your
   network.
3. **Use these** puts it into your edits (unsaved). Check the [VLANs](#vlans) and
   [Firewall](#firewall) pages, then **Save**; **Apply** puts it on the APs.

### What it takes from the router

- **A VLAN for each network the router has an address on** (its `lan`, `guest`,
  `iot`, ... interfaces): its id from the interface's device (`br-lan.10`,
  `eth0.10`, a switch VLAN's id; the plain LAN without VLANs is VLAN 1), its
  name (the VLAN's description), its **network**, the router's address as its
  **gateway**, and its **firewall zone**. Whether the router hands out addresses
  there (DHCP) is shown.
- **The firewall zones** with their input, output and forward policies.
- **The forwardings** between them (*lan ⇒ wan*), as copies of the router's.

Left out, and listed: interfaces where the router gets its address itself (the
`wan`, by DHCP or PPPoE), and ones whose VLAN it can't tell.

### Good to know

- A VLAN you already have keeps how the **APs** take part in it: their mode,
  tagging and addresses. Only its name, network, gateway and zone come from the
  router.
- A new VLAN is added for the APs to **only bridge** (mode *none*), **WAN
  tagged**: set it up further on the VLANs page if the APs need an address on it.
- VLANs and zones the router doesn't have are kept. The forwardings are replaced
  by the router's.

---

## Pending changes

*Apply > Pending changes. Needs `apply`, or a permission to edit something.*

The edits that were saved but aren't applied yet (the tab shows how many).

### What you see

- **Apply** and **Discard pending changes** next to the title; *How pending
  changes work* (under it) sums up the all-or-nothing rule.
- Every change, by section (VLANs, Wi-Fi networks, Devices, ...): the old value
  struck out, the new one, or *added* / *removed*, as `name: value` lines (an
  added VLAN or network shows each of its settings on a line). Passwords only
  say *password changed*. Who saved them last, and when.
- **On the APs**: the APs they change, and the steps that will run there.

### What you can do

- **Apply**: puts them on those APs, all or nothing, then writes them to
  `network.json`. Every one of those APs must be reachable; when one fails, or
  the server can't reach it afterwards, every AP goes back and nothing is
  written. Changes that no AP uses (nothing to put on an AP) are just written.
  Your unsaved edits are saved first.
- **Revert** (on each change): undoes that one change only; the others stay
  pending. It's refused when the rest needs it (a Wi-Fi network on a new VLAN:
  revert the Wi-Fi change first, then the VLAN).
- **Discard pending changes**: drops them all; `network.json` and the APs stay as they are.
  Only someone allowed to make every one of the changes can.

What the server changes by itself meanwhile (an adopted AP, an AP that moved to
another DHCP address) is kept: the pending changes go on top of `network.json`
as it is when they're applied.

---

## Apply

*Apply. Needs `apply`.*

Pushes the changes to the APs, and shows the log. *How applying works* (under
the title) sums up the two ways.

### What you see

- **After flashing**: flashed or newly adopted APs the server is setting up, and
  where each one is: waiting, settling, queued, applying, retry, or gave up. Each
  has a link to its job's log.
- **Changes since the last apply** (a card, with **Apply changes**): per AP, the
  steps waiting and why. **Or choose yourself** is the card under it.
- **Output**: the running job's log, live. **All** shows everything; each AP
  has a tab of its own with only its lines, and a dot for how it's going: blue
  running, green done, red failed or unreachable, orange undone (back on its
  previous settings because another AP failed). Every AP is updated at the same
  time, each with only the steps it needs.

### What you can do

- **Apply changes**: runs exactly the steps that changed, only on the APs they
  affect. Your unsaved edits are saved first. With [pending
  changes](#pending-changes), it applies them, all or nothing (like **Apply**
  there).
- **Or choose yourself**: tick the steps (hostname, VLANs, firewall zones,
  Wi-Fi networks, channels and transmit power, usteer, cron jobs) and the APs
  (or **All APs**), then **Apply selected**. It runs them whether they changed
  or not; nothing restarts where nothing changes. Under **Wi-Fi networks** each
  network has its own box: with all of them ticked it does every network (and
  removes the ones that aren't meant for the AP); untick some to do only the
  others.
- **Only when every AP is reachable**: off (the default), offline APs are skipped
  and stay pending. On, nothing is done while any AP is offline.

### Good to know

- One job runs at a time: an apply, a build or a flash.
- The VLANs step restarts the network on an AP when something changed there.
- The timers of the automatic setup after a flash are settings (Settings >
  Server > After flashing).

---

## Firmware

*Firmware. Needs `firmware`.*

Builds OpenWrt images for your APs and flashes them. The whole process is in
[Firmware](firmware.md).

### What you see

- **OpenWrt version** and **Package groups**: what a build contains.
- **The APs**:

| Column | |
|---|---|
| Type | its OpenWrt device id |
| Running now | its OpenWrt version |
| On the AP | the build it was flashed with: the latest, an older one, or no marker |
| Ready to flash | the build a flash would use, ✓ when it matches the current settings |

- **Output**: the log of the build or flash running now, with a progress bar.
- **Downloads**: the built images: the file a flash uploads, and the factory
  files to install OpenWrt from the stock firmware. The current build of each
  device and package groups (the newest one that matches the current setup) is
  kept until a newer build replaces it or the setup changes; the others are
  deleted after a day by default (Settings > Server > Firmware builds).

### What you can do

- **Build** one AP's type, or **Build all types**.
- **Flash...** one AP, or **Flash all...** (one after the other; you type *flash
  all* to confirm). Flashing wipes the AP. When it's back, the server sets it up
  again by itself.
- **Build for another device**: any OpenWrt device, e.g. a new AP still on its
  stock firmware.
- **Package groups**: edit what goes into the images. *Required* groups are
  always in; the others can be ticked per build. A package starting with `-`
  removes one OpenWrt includes by default. **Reset to default** goes back to the
  built-in list (`unwanted`, what an AP doesn't need, and `base-ap`: full wpad,
  usteer, umdns).
- **SSH keys put on the APs** (admins): add your public key, so you can log in
  to the APs yourself. The server's own key is always in. Without one of yours,
  builds still work, but only HomeSDN can log in.

---

## Server settings

*Settings > Server. Needs `admin`.*

The server's own settings (`data/settings.json`), its SSH key, and backups.

### What you see

The settings in groups, as cards in two columns when there's room; the
server's SSH key is in the SSH card, and **Backup and restore** is the last card:

| Group | What's in it |
|---|---|
| Web interface | the addresses the web UI listens on |
| Logins | logging out when idle, wrong passwords before a lockout, the shortest password, **trusted reverse proxies** |
| AP status | how often the APs are read, offline ones retried, and the radio info reused (Channels) |
| History and roaming | how long the history is kept, 802.11k beacon requests |
| Firmware builds | how long built images are kept, the OpenWrt servers |
| After flashing | setting flashed APs up by themselves, and its timers; how long a flashed AP's new SSH key is accepted |
| Discovery | finding new APs on the network; this server's id |
| Applying | rolling back an AP the server can't reach after an apply |
| SSH | also using this machine's SSH keys; the server's own key |

A value that isn't its default shows the default under it, with ↺ to put it
back (then Save). A setting
that only matters for another one is shown indented under it, and greyed out
while that one is off. Every setting is described in the
[Configuration reference](configuration.md#datasettingsjson).

### What you can do

- **Save**: most settings work at once. The listen addresses only change after
  a restart: until then they're marked **Restart required**.
- **↺** (under a changed value): puts that one's default back in the box;
  **Save** keeps it.
- **Reset to defaults**: all of them, saved at once.
- **Restart server**: starts it again with the same options; the page waits and
  comes back (you stay logged in). Not while a job runs.
- **The server's SSH key**: shows its fingerprint and public key. **Check all
  APs now** adds the key to every AP that lacks it.
- **Export**: downloads all of `data/` as a `.tar.gz`: the network with the wifi
  passwords, the settings, users, SSH keys (the server's private key too), the
  history and the built firmware. Keep the file private.
- **Import**: takes such a file. Its files replace the ones in `data/` (what it
  doesn't have stays), and the server restarts by itself to use them. While a
  job runs, the import waits for the next restart. An export from an older
  HomeSDN is converted to this version's formats at the restart; one from a
  newer HomeSDN is refused, and nothing changes
  ([Data versions](maintenance.md#data-versions)).

### Good to know

- A number field can't be saved empty.
- Behind a reverse proxy, put its address in **Trusted reverse proxies**, so too
  many wrong passwords lock out only that client, not everyone
  ([Installation](installation.md#tell-homesdn-about-the-proxy)).

---

## Users

*Settings > Users. Needs `admin`.*

Who can log in, and what each user may do.

### What you can do

- **Add a user**: a name (letters, digits, `.`, `_`, `-`, up to 32), a password
  (twice), and permissions.
- **Change permissions**: tick or untick them on the user's row; it's saved at
  once. **admin** includes all the others.
- **Set password**: a new password for that user (their logins are logged out).
- ✕ removes a user.
- **Sessions**: everyone logged in, and where: the user, the browser or app,
  the address, when it logged in, was last used and ends if unused. **End**
  logs that browser or app out (a lost phone, a shared computer, someone who
  left); the one you're using is marked *this one*.

### Good to know

- The last user can't be removed: without users, anyone could set the server up
  again. The last admin can't lose admin either.
- What each permission allows is in
  [How it works](how-it-works.md#logins-and-permissions).

---

## Profile

*Click your name at the top right. Anyone who is logged in.*

Your own account, whatever your permissions.

- **Your account**: your user name and your permissions. A page you can't see
  needs a permission you don't have: ask an admin.
- **Change password**: the current one, then the new one twice. Your other
  sessions are logged out; this one stays.
- **Your sessions**: each browser or app logged in as you, with the address it
  came from, when it logged in, when it was last used, and when it ends if it
  isn't used again (the session limits are in Settings > Server, Logins). The
  one you're using is marked *this one*.
  - **End** logs that one out (it has to log in again).
  - **Log out everywhere else** ends all of them but this one.
  - **Log out** on *this one* is the same as the Log out button.

A session is one login: logging in from a phone and a laptop makes two. A
script or app using the API logs in the same way, so it shows here too.

---

## Help

*Help / Documentation. Anyone who is logged in.*

This documentation, inside the web UI. Links between pages work, and each page
has its own address (`/help#firmware`, or `/help#configuration/vlans` for a
heading).

It's the documentation of the version you're running: the `docs/` folder. It's
also at `/docs/` on its own, and works from any web server, e.g.
`python3 -m http.server -d docs`. To add a page, put its `.md` file in
`docs/documentation/` and add it to `docs/index.json`. A picture (`.svg` or
`.png`) goes in the `images/` folder next to the page, and into the page as
`![what it shows](images/name.svg)`; GitHub shows it the same way.
