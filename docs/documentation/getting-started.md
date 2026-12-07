# Getting started: your first network

This walks through setting up a network from nothing: a few OpenWrt APs, one or
two VLANs, a wifi network on all APs with roaming between them.

## 1. Plan it

Decide before you start:

- **The control plane**: the network the APs are managed on (VLAN 1 by default,
  usually your normal home LAN). HomeSDN must be able to reach it.
- **The APs' addresses** on it. Either fixed (*static*: you choose them, e.g.
  `192.168.0.2`–`.9`) or by **DHCP** with a reservation per AP in your router.
- **Other VLANs**, if any (e.g. an IoT or guest network), and whether your
  switch / router carries them **tagged** to the APs.
- **The wifi networks**: names (SSIDs), passwords, which VLAN each is on.

The APs work as *dumb APs*: they bridge wifi to your wired network. DHCP,
routing and internet stay on your router.

## 2. Prepare the APs

Each AP needs OpenWrt and SSH access as `root`:

- **Already on OpenWrt**: make sure you can `ssh root@<its address>` from the
  HomeSDN machine (with a password or a key). HomeSDN adds its own key the first
  time it connects (turn on *Also use this PC's SSH keys* in Settings → Server if
  your key is on the HomeSDN machine).
- **Still on the stock firmware**: build an image in HomeSDN (Firmware → *Build
  for another device*), download the **factory** file and install it through the
  vendor's web page. The AP then comes up with HomeSDN's key already in it.
  See [Firmware](firmware.md).

Before building any firmware, add **your own SSH public key** in Firmware → SSH
keys if you want to log in to the APs yourself: the images only allow key
logins, and otherwise only HomeSDN's own key (always included) can.

## 3. Set the control plane

**Network → VLANs**. A new install has VLAN 1 as the control plane, by DHCP.

- **Static**: set *Mode* to static, its **Network** (e.g. `192.168.0.0/24`) and
  **Gateway** (your router, e.g. `192.168.0.1`).
- **DHCP**: leave it; reserve each AP's address in your router.
- **LAN untagged / WAN tagged**: how the AP's ports carry it. For a normal home
  LAN: LAN untagged on, WAN tagged off (the uplink carries it untagged).
- **Firewall**: `lan` (it accepts input, so HomeSDN can reach the AP).

## 4. Add the APs

**Network → Devices → Add AP**, for each AP:

- **Name**: letters, digits, `-` and `_` (it becomes the AP's hostname).
- **Addresses → VLAN 1 ★**: its address on the control plane (the one HomeSDN
  connects to).
- **Type**: its OpenWrt device (e.g. `tplink_archer-c6-v2`). Press **Detect** to
  read it from the AP (save first), or pick it from the list. Needed for firmware.

Press **Save**. The Overview shows the APs coming online within seconds.

## 5. More VLANs (optional)

**Network → VLANs → Add VLAN** with its id (2–4094). For a VLAN the APs only
bridge (most VLANs), leave *Mode* at **none**. Set how it's carried: usually
**WAN tagged** on (your switch sends it tagged), LAN untagged off. Give it a
firewall zone only if the APs have an address on it.

## 6. Wifi networks

**Network → Wi-Fi networks → Add network**:

- **Name**: an internal name (letters, digits, `_`); **SSID**: what devices see.
- **Band**: 2.4, 5 or 6 GHz. For one SSID on two bands, add it twice (e.g.
  `home` on 2.4 GHz and `home_5ghz` on 5 GHz with the same SSID and password).
- **VLAN**, **Security** (WPA2-PSK, WPA2-PSK/WPA3-SAE Mixed Mode, WPA3-SAE, ...)
  and its cipher (*auto* is right for almost everyone), **Password** (8 to 63
  characters).
- **APs**: *All*, or tick the ones that should have it.
- **usteer**: tick it to let usteer steer clients between bands and APs.
- **Isolated**: clients of this network can't reach each other through the AP.

The global options (802.11r fast roaming, 802.11k, 802.11v, time zone) are at the
top of the page; a network set to *Global* uses them.

## 7. Channels and roaming (optional)

- **Network → Channels**: the country (sets what's allowed; a new setup has none,
  so pick yours), and per AP and radio
  the channel, width and transmit power. **Plan** finds which APs cover the same
  area (from the signal each AP hears from the same devices: nothing is scanned)
  and picks channels and widths so neighbours don't share one.
- **Network → Roaming**: usteer's thresholds. **Calculate** reads, from all APs
  together, the signal they hear from your devices and suggests values for your
  house.

## 8. Apply

**Apply** (in the navbar, or the Apply page) shows what changed for which AP and
pushes it. The output shows each AP's steps. The VLAN step restarts the network
on an AP when its VLANs changed (a few seconds without wifi).

From now on: change things in the web UI, **Save**, **Apply changes**.

## 9. Check it

- **Overview**: every AP online, its wifi networks, the clients on each with
  signal and speed. The **Tree** view shows the whole network live.
- **History**: clients moving between APs; whether usteer moved them and whether
  they used fast transition.
