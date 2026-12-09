# Firmware

HomeSDN builds OpenWrt images for your APs, flashes them, and sets the APs up
again afterwards, by itself.

## OpenWrt versions

This version of HomeSDN is **built for OpenWrt 25.12** (the footer says so), on
the APs and for the images it builds; newer releases work too, and the version
may change in future versions of HomeSDN. The images are built with everything HomeSDN can use, so the minimum is
what the newest of those needs:

| What HomeSDN uses | OpenWrt |
|---|---|
| OWE transition mode (OpenWrt's `owe_transition` option) | **25.12** |
| the images' `wpad-mbedtls` packages | 23.05 (22.03 named them `wpad-*-wolfssl`) |
| the fw4 (nftables) firewall | 22.03 |
| DSA bridge VLANs, the radios' `band` option | 21.02 |

On the Firmware page, older versions are listed but can't be picked (building or
flashing one is refused, `openwrt_too_old`), and an AP running an older OpenWrt
is flagged in *Running now*: flash it. **SNAPSHOT** is an unstable release
(OpenWrt's development builds, changing every day) and isn't supported: it's
listed but can't be picked, building or flashing it is refused
(`openwrt_snapshot`), and an AP running one is flagged. The minimum is `openwrt_min` in `server/project.toml` (with
`openwrt_min_why`, the reason shown with it).

## Before the first build

The images only allow SSH key logins. The **server's own key** (made on its
first start) is always in them, so HomeSDN can manage every AP it flashes.
To log in to the APs yourself too, add **your SSH public key** under Firmware >
*SSH keys put on the APs* (e.g. the contents of `~/.ssh/id_ed25519.pub`) before
building; without it the APs can only be reached through HomeSDN.

## Building

HomeSDN uses **OpenWrt's build server** (sysupgrade.openwrt.org, the one the
OpenWrt Firmware Selector uses; another one can be set in the settings). A
build sends:

- the **OpenWrt version** and the **device** (each AP's *type*),
- the **packages**: the package groups you tick (Firmware > Package groups).
  Two are required: `unwanted` removes what a dumb AP doesn't need from
  OpenWrt's defaults (the web interface, DHCP server, PPP, the basic `wpad`);
  `base-ap` adds the full `wpad`, `usteer` and `umdns`,
- the **first-boot script** (below).

It takes one to a few minutes (the build server may have a queue); the progress
bar shows where it is. The images are downloaded and checked (sha256) into
`data/images/<device>/<build id>/`, with a record of what went into them.

The **current build** of each device and set of package groups (the newest one
that matches what would be built now: its groups' packages, the SSH keys and the
first-boot script) is kept until a newer build replaces it, or until a change
(a VLAN, a key, a package group, ...) means it no longer matches. Every other
build is deleted a day after it was built (Settings > Server > *Delete built
firmware images after*).

**Build for another device** builds for any OpenWrt device by its id or name,
e.g. for a new AP still on its stock firmware: download its **factory** image
and install it through the vendor's web page.

## The first-boot script

What every image does once, on its first start (from `server/config/uci-defaults/`):

- default hostname; the time zone (`time-zone` in `wifi-defaults`) and the
  wireless country (`wireless-country`) from `network.json`; all network
  interfaces cleared,
- the **control-plane VLAN**: every port in one bridge on that VLAN (tagged or
  untagged as set on the VLANs page), address by **DHCP**,
- the **firewall**: OpenWrt's own zones replaced by the control plane's zone
  (a build is refused when that zone's input or output isn't ACCEPT: the new
  AP couldn't be reached by SSH or found by discovery, and unlike an apply,
  nothing rolls a first boot back),
- **SSH**: password logins off, your keys and the server's key allowed,
- **wifi**: no wifi networks (they come with the first apply),
- **discovery**: OpenWrt's mDNS daemon (`umdns`, always in the images)
  announces a `_homesdn._tcp` service on the control plane, so the server finds
  the AP (see [Discovery](#discovery)),
- a **marker**, `/etc/ap-setup`, with the build id and the setup fingerprint.

So a flashed AP comes up reachable on the control plane, with nothing else set:
the server's automatic setup does the rest.

## Which build matches

A build matches when it has the same packages, the same SSH keys and the same
first-boot setup (the control-plane VLAN, its tagging and firewall zone, the
wireless country, the time zone, and the setup code) as a build made now. Change any of these and the build shows
**outdated** with the reason, e.g.

> first-boot setup script differs: CONTROL_VLAN 1 -> 3

A flash only uses a matching build; when there's none, it builds one first.

## The marker: what's on each AP

Every image writes `/etc/ap-setup`:

```
build=<build id>      the image: version, device, packages and setup
setup=<fingerprint>   the first-boot setup (the same for every device type)
```

The server reads it with the status, so the Firmware page (*On the AP*), the
Devices page and the Overview show what each AP really runs, however it was
flashed: ✓ latest build, an older build, or *no marker* (flashed another way). The build id is HomeSDN's own (the build server's id
can't be in the image: it's a hash of the request, the script included); it
names the build's folder and shows in Downloads.

## Flashing

**Flash...** on an AP (or **Flash all...**):

1. Builds a matching image if there's none.
2. Uploads the sysupgrade image over SSH, checks its sha256 on the AP, and lets
   the AP check it (`sysupgrade -T`).
3. Flashes it **wiping all settings** (`sysupgrade -n`): wifi is off on that AP
   for a few minutes.
4. Records which build the AP got (`data/flashed.json`) and that it needs setting
   up again; accepts the AP's new SSH host key once, within an hour of the flash
   (Settings > Server > *Accept a flashed AP's new SSH key for*).

The AP comes back by DHCP on the control plane. Reserve its address in your
router. If it comes back somewhere else, the server finds it again by itself
when it gets its control-plane address by DHCP (its mode on the Devices page,
see [Discovery](#discovery)); a static one must come back on its address.

## The automatic setup

Once a flashed (or adopted) AP is back (online, up for a minute so its first
boot is done), the server applies everything to it, as **Apply changes** would,
as a normal job. APs back at about the same time are set up together (it waits
up to 30 s for ones almost ready); while another job runs it waits; a failed
setup is tried again after 5 minutes, 3 times at most. These timers are
settings (Settings > Server, `firmware.setup_*`, [Configuration](configuration.md#firmware)),
used from the next check on.
The Apply page (*After flashing*) and the navbar (*⚙ auto setup*) show where
each AP is. It can be turned off: Settings > Server > *Set up flashed APs by themselves*.

## Discovery

Images built here announce the AP by **multicast** (mDNS, 224.0.0.251:5353)
on the control plane. The server listens and asks now and then (Settings > Server >
*Find new APs on the network*, *Search every*).

**Only this HomeSDN's APs.** An image announces the id of the server that built
it: a random UUID the server makes once and keeps in `data/settings.json`
(`server_id`; shown read-only under Settings > Server > Discovery, kept by saving and by
Reset to defaults, carried by backups). APs of another HomeSDN on the same
network announce another id: they are ignored (never logged in to, listed or
adopted); the Devices page says how many. The id doesn't depend on the server's
SSH key, so replacing that key doesn't change it. And an announcement alone is
never trusted: the server logs in to the AP with its own SSH key only (an image
of another HomeSDN doesn't let it in) and records the AP's SSH host key. An AP
the server reaches that announces another id (e.g. flashed before the id
existed) is given this one. Then:

- **A new AP** is listed under Network > Devices > **Discovered**: its address,
  model, MAC, build marker. **Adopt** adds it to `network.json` (the name you
  give it, its detected type, on the control plane by **DHCP** at the address
  it has now: reserve it in your router), and it is set up like a flashed AP
  ([the automatic setup](#the-automatic-setup)). ✕ hides it until the server
  restarts.
- **An adopted AP at another address**, whose SSH host key is the one recorded
  for it: when it gets its control-plane address by DHCP, its address in
  `network.json` follows it by itself (and a page still showing the old one
  keeps the new one when it saves). Right after a flash (new host key) its MAC
  tells it apart instead. An AP with a **static** control-plane address is only
  reported, not changed.

The AP announces itself on the control plane only. When the control plane moves
to another VLAN, applying the VLANs moves the announcement with it (and restarts
`umdns`); the server must be on the new VLAN's network to hear it.

What discovery did is listed under *What discovery did* on the Devices page and
in the server's output. It needs the server on the control plane's network
(multicast doesn't cross a router); in Docker, host networking
([Installation](installation.md#docker)). APs flashed before discovery existed
announce themselves after their next flash.

## From the command line

The same code can be run by hand (from the HomeSDN folder):

```sh
python3 server/firmware/build.py --help      # build images
python3 server/firmware/flash.py --help      # flash one AP
python3 server/network/apply.py --help       # apply network.json to the APs
```
