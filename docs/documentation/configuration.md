# Configuration reference

Two files in `data/` hold your configuration. HomeSDN creates both on its first
start; the web UI edits them.

| File | What | Edited in the web UI |
|---|---|---|
| `data/network.json` | your network: APs, VLANs, firewall zones, wifi networks, radios, roaming | the Network pages |
| `data/settings.json` | the server: where it listens, timings, logins, firmware, SSH | Settings > Server |

Both are JSON. Edit them in the web UI when you can: it checks everything before
saving. If you edit them by hand, see [Editing by hand](#editing-by-hand).

Each starts with `"data_version"`, the version of its format (every JSON
file in `data/` has one): leave it as it is. A newer HomeSDN converts an older
file when it starts; an older HomeSDN doesn't start with a newer file
([Data versions](maintenance.md#data-versions)). The web UI doesn't show it.

---

## data/network.json

### The whole file

What HomeSDN writes on its first start (no APs or wifi networks yet; VLAN 1, the
control plane, by DHCP; OpenWrt's own firewall zones `lan` and `wan` with its
`lan` → `wan` forwarding); you add the rest in the web UI:

```json
{
    "data_version": 4,
    "access-points": [],
    "control-vlan": "1",
    "vlans": {
        "1": {
            "description": "main-vlan",
            "wan-is-tagged": false,
            "lan-untagged": true,
            "firewall": "lan",
            "proto": "dhcp"
        }
    },
    "firewall-zones": {
        "lan": {
            "input": "ACCEPT",
            "output": "ACCEPT",
            "forward": "ACCEPT"
        },
        "wan": {
            "input": "REJECT",
            "output": "ACCEPT",
            "forward": "REJECT"
        }
    },
    "firewall-forwardings": [
        {
            "src": "lan",
            "dest": "wan"
        }
    ],
    "wifi-networks": [],
    "usteer": {
        "network": "vlan1",
        "syslog": "1",
        "local_mode": "0",
        "ipv6": "0",
        "roam_scan_snr": "-65",
        "roam_trigger_snr": "-70",
        "roam_trigger_interval": "10000",
        "signal_diff_threshold": "8",
        "band_steering_interval": "15000",
        "band_steering_min_snr": "-60",
        "link_measurement_interval": "10000"
    },
    "wifi-defaults": {
        "mode": "ap",
        "ieee80211r": "1",
        "ft-over-ds": "0",
        "ft-psk-generate-local": "1",
        "ieee80211k": "1",
        "bss-transition": "1",
        "time-advertisement": "2",
        "time-zone": "UTC0"
    }
}
```

The sections below describe every field, with examples of the parts that start
empty (`access-points`, `wifi-networks`, more VLANs and zones).

| Key | Required | What |
|---|---|---|
| `wireless-country` | no | the country of every radio |
| `control-vlan` | no (`"1"`) | the VLAN the APs are managed on |
| `access-points` | yes | the APs |
| `vlans` | yes | the VLANs |
| `firewall-zones` | no | the APs' firewall zones |
| `firewall-forwardings` | no (none) | traffic allowed from one zone to another: copies of your router's (Network > Import from router); the APs don't use them |
| `wifi-networks` | yes | the wifi networks |
| `wifi-defaults` | no | the global wifi options |
| `usteer` | yes | roaming and band steering |

What each Apply step uses is described in [How it works](how-it-works.md#applying).

### wireless-country

The ISO 3166 country code (two capital letters: `"AE"`, `"DE"`, `"US"`), set on
every radio of every AP. It decides which channels may be used and how much
transmit power. Get it right: it's the law where you are.

A new `network.json` has none: until it's set, Apply leaves the radios' country
as it is. It also goes into the firmware's first-boot script, so a flashed AP
starts with it; without one, a new AP uses OpenWrt's world-wide rules until the
first apply.

### control-vlan

The id of the **control-plane** VLAN (a key of `vlans`, as a string). It's where
every AP has the address HomeSDN connects to, and where new APs come up after a
flash. Rules:

- it must exist in `vlans` (and can't be removed while it's the control plane),
- its `proto` is `static` or `dhcp`, never `none`,
- it needs a firewall zone whose `input` and `output` are `ACCEPT` (one that
  blocks SSH locks HomeSDN out: the apply is rolled back, and firmware isn't
  built),
- every AP needs an address on it.

Changing it moves the APs' management to another VLAN: every AP needs an
address there first, and firmware is built for it from then on. See
[How it works](how-it-works.md#the-control-plane).

### access-points

A list, one object per AP. The order is the order on the pages.

```json
"access-points": [
    {
        "name": "ap-hall",
        "type": "tplink_archer-c6-v2",
        "addresses": { "1": "192.168.0.6" },
        "radios": {
            "2_4G": { "channel": "6", "width": "20", "txpower": "17" },
            "5G":   { "channel": "auto", "width": "80" }
        }
    }
]
```

| Field | Required | What |
|---|---|---|
| `name` | yes | a letter or digit, then letters, digits, `-`, `_`; up to 63; unique. It becomes the AP's hostname |
| `addresses` | yes | for each VLAN id, the AP's IPv4 address on that VLAN (see below) |
| `proto` | no | for each VLAN id, `static` or `dhcp`: this AP's own mode on that VLAN, instead of the VLAN's `proto` (see below) |
| `type` | no | its OpenWrt device id (profile), e.g. `tplink_archer-c6-v2`, for firmware builds; `""` when unknown. A new value must be in OpenWrt's device list (checked when OpenWrt's servers can be reached). Once set it can't be changed or cleared (an AP is the hardware it is) |
| `radios` | no | channel, width and power per radio (see below) |
| `macaddr` | no | fixed BSSIDs (see below) |
| `mac` | no | the AP's own MAC address (lowercase), set when it's adopted: finds it again after a flash ([Discovery](firmware.md#discovery)) |
| `ports` | no | a custom port config: this AP's own ports instead of the VLANs' rules (see below) |
| `own-vlans` | no | with `ports`: VLANs only this AP has (see below) |

**`addresses`**: `{ "1": "192.168.0.6", "3": "10.0.3.6" }`

- The **control plane's address is required**: HomeSDN connects to it (it's the
  AP's *host*). No two APs may have the same one.
- Where the AP is **static** (its mode, see `proto`): an address inside the VLAN's
  `network`, not its gateway, network or broadcast address. Only VLANs where the
  AP needs an address of its own; without one, the AP only bridges that VLAN.
- Where the AP is **dhcp** on the control plane: the address the router gives
  it (reserve it there); only its form is checked.
- Not allowed where the AP is dhcp on another VLAN, on `none` VLANs, or on VLANs
  that don't exist.
- No two APs may share an address on a VLAN.

**`proto`**: `{ "1": "dhcp", "5": "static" }`. By default an AP uses the VLAN's
`proto`; here it picks its own, `static` or `dhcp`, on a VLAN whose `proto` is
static or dhcp (not on `none` VLANs). Static on a dhcp VLAN needs that VLAN's
`network` and `gateway`. Only the VLANs where it differs are kept.

**`radios`**: one entry per band, `2_4G`, `5G`, `6G`:

| Field | What |
|---|---|
| `channel` | a channel number, or `"auto"` |
| `width` | `"20"`, `"40"`, `"80"`, `"160"` or `"320"` (MHz). HomeSDN picks the best mode the radio has (HT, VHT, HE, EHT) for it, or the widest below it if it can't do that width |
| `txpower` | a number of dBm; `"auto"`: no fixed power, the radio picks (the most the country and channel allow; `""` means the same); or `"max"`: the most allowed on the channel the radio is set to, worked out when it's applied. The country and the channel limit a number too (the Channels page shows the limit) |

A band or a field that isn't there is left as it is on the AP. A band the AP
doesn't have is ignored.

**`macaddr`**: for each wifi section (a network's name, or one of its other
bands: `home_5ghz`, see [wifi-networks](#wifi-networks)), a fixed BSSID (MAC
address) for it on this AP: `{ "iot": "02:00:00:00:00:2f" }`. Only for radios
whose automatic addresses collide (e.g. the Archer C50's 2.4 GHz radio). The
section must exist; the
address must be `aa:bb:cc:dd:ee:ff` and not a multicast one (the first byte even).
Remove it to go back to the automatic address.

**`ports`**: `{ "lan1": { "1": "u", "10": "t" }, "lan2": { "10": "u" }, "lan3": {} }`.
Without it, the AP's ports follow the VLANs' `lan-untagged` and `wan-is-tagged`.
With it, each port carries only the VLANs listed under it: `"u"` untagged (at
most one per port; on DSA it's also the port's PVID) or `"t"` tagged; a port
with `{}` carries none of them. **The WAN port always follows the VLANs'
rules**, every VLAN on it, whatever is there (Apply sets it: one untagged at
most, the others tagged), so the server can always reach the AP the way the
firmware first brought it up; a custom config is for the LAN ports. The ports are the AP's own: names on DSA and plain NIC
boards (`lan1`, `wan`, `eth0`), the switch's port numbers on swconfig (`"1"`,
`"2"`; the CPU port isn't listed, it always carries every VLAN tagged). The
VLANs page reads them from the AP (Custom port configs).

**`own-vlans`**: `{ "30": { "description": "cams" } }`, only with `ports`.
VLANs only this AP has, set up in its custom port config: only bridged (no
address on the AP, no firewall zone), tagged on the WAN port (the uplink, to
your router), on its LAN ports as `ports` says. Their ids can't be those of
`vlans` (a VLAN of every AP); wifi networks and firewall zones use `vlans` only.
To make one a VLAN of every AP, move it from `own-vlans` to `vlans` (the VLANs
page does that when it's added there with the same id): the AP's `ports` for it
stay as they are.

Rules:

- the VLANs exist (in `vlans` or the AP's `own-vlans`), and each is `"u"` or `"t"`; port names are letters, digits,
  `.`, `_`, `-` (up to 15); at most one untagged per port;
- Apply stops on the AP, before changing anything, when a port isn't one it
  has, or the control plane would be on no port (a board without a WAN port).

A VLAN on no port still exists on the AP (for its wifi). New firmware images
don't use it: an AP starts with only the control plane, on its ports by the
VLANs' rules, and gets its custom ports when it's applied.

The AP's `host` (the address HomeSDN connects to) isn't stored: it's always its
control-plane address.

### vlans

For each VLAN id (`"1"` to `"4094"`, as strings), its settings.

```json
"vlans": {
    "1": {
        "description": "main-vlan",
        "proto": "static",
        "network": "192.168.0.0/24",
        "gateway": "192.168.0.1",
        "firewall": "lan",
        "lan-untagged": true,
        "wan-is-tagged": false
    },
    "3": {
        "description": "iot",
        "proto": "none",
        "firewall": "",
        "lan-untagged": false,
        "wan-is-tagged": true
    }
}
```

| Field | Required | What |
|---|---|---|
| `proto` | yes | the APs' mode on it, unless an AP picks its own (its `proto`). `static`: the APs can have addresses on it (`network`, `gateway`). `dhcp`: they get one from the router. `none`: every AP only bridges it, with no address |
| `network` | static | the network with its prefix length: `192.168.0.0/24` (its first address, not a host's). Optional on dhcp: needed there only for APs set to static |
| `gateway` | static | the router's address, inside `network` (optional on dhcp, like `network`) |
| `description` | no | one line; shown in the lists of VLANs |
| `firewall` | no | the name of a zone in `firewall-zones`, or `""` for none |
| `lan-untagged` | yes | `true`: the AP's LAN ports carry this VLAN untagged (for devices plugged into the AP). At most one VLAN |
| `wan-is-tagged` | yes | `false`: the uplink (WAN) port carries it untagged; `true`: tagged. At most one VLAN untagged on the uplink |

How the ports carry each VLAN must match your switch or router: a VLAN your
switch sends tagged must be `wan-is-tagged: true` here. These are the rules for
every AP; an AP with its own `ports` (see [access-points](#access-points))
follows those instead.

On the APs, each VLAN becomes a bridge with an interface named `vlan<id>`
(that's what wifi networks, usteer and the firewall zones refer to).

### firewall-zones

For each zone name, its policies. **The APs get exactly these zones**: OpenWrt's own
`lan` / `wan` zones, and forwardings and rules for zones that aren't here, are
removed when the firewall step is applied.

```json
"firewall-zones": {
    "lan":   { "input": "ACCEPT", "output": "ACCEPT", "forward": "ACCEPT" },
    "guest": { "input": "REJECT", "output": "ACCEPT", "forward": "REJECT" }
}
```

| Field | What |
|---|---|
| name | a letter, then letters, digits, `_`; up to 11 characters |
| `input` | traffic to the AP itself: SSH, ping, usteer |
| `output` | traffic from the AP |
| `forward` | traffic routed between zones (wifi clients are bridged, not routed: this rarely matters on an AP) |

Each policy is `ACCEPT`, `REJECT` or `DROP`. A VLAN joins a zone with its
`firewall` field. The control plane's zone must let HomeSDN in by SSH
(`input` and `output` `ACCEPT`), or an apply is rolled back.

### firewall-forwardings

Traffic routed from one zone to another, the way OpenWrt's `lan` → `wan`
works: each one lets traffic from zone `src` go to zone `dest` (one way; the
answers come back). Traffic between zones that have none follows the `forward`
policy of the zone it comes from.

**The APs don't use them**: they bridge, they don't route, so Apply leaves
forwardings out. They're copies of your router's: Network > Import from router
fills them in.

```json
"firewall-forwardings": [
    { "src": "lan",   "dest": "wan" },
    { "src": "guest", "dest": "wan" }
]
```

Both zones must be in `firewall-zones`, and different. Optional: none when it's
missing.

### wifi-networks

A list, one object per wifi network, with the bands it's on.

```json
"wifi-networks": [
    {
        "name": "home",
        "ssid": "MyWiFi",
        "bands": ["2_4G", "5G"],
        "vlan": "1",
        "encryption": "sae-mixed",
        "key": "a long password",
        "disabled": "0",
        "isolate": "0",
        "usteer": true,
        "devices": [],
        "use-defaults": true,
        "crontab": ["0 1 * * * uci set wireless.home.disabled=1 && uci set wireless.home_5ghz.disabled=1 && uci commit wireless && wifi reload"]
    }
]
```

(With `"use-defaults": true` the 802.11 options below are copied in from
`wifi-defaults` when it's saved.)

| Field | Required | What |
|---|---|---|
| `name` | yes | letters, digits, `_`; unique. Also its sections' names on the APs (see below) |
| `ssid` | yes | the network's name, as devices see it |
| `bands` | yes | one or more of `2_4G`, `5G`, `6G`, each once. The first one is the network's own section (see below) |
| `vlan` | yes | the VLAN it's bridged to (an id from `vlans`) |
| `encryption` | yes | as in OpenWrt: `psk2` (WPA2-PSK), `psk-mixed` (WPA-PSK/WPA2-PSK), `psk` (WPA-PSK), `sae` (WPA3-SAE), `sae-mixed` (WPA2-PSK/WPA3-SAE), `owe` (OWE), `none` (no encryption), or another OpenWrt value. A cipher can follow, as in OpenWrt: `+ccmp`, `+ccmp256`, `+gcmp`, `+gcmp256`, `+tkip`, `+tkip+ccmp` (TKIP not with WPA3 or OWE), e.g. `psk2+ccmp`; without one OpenWrt picks (CCMP / AES). 6 GHz: only `sae` or `owe` |
| `key` | for PSK / SAE | the password |
| `disabled` | no | `"1"`: configured but off; `"0"`: on |
| `isolate` | no | `"1"`: clients can't reach each other through the AP |
| `owe-transition` | no | `true` (with `encryption` `owe` only): OWE transition mode, the APs also put up an open network with the same SSID for devices without OWE (OpenWrt's `owe_transition`, 25.12 on). Not on 6 GHz |
| `usteer` | no | `true`: usteer steers it (between bands and APs) |
| `devices` | no | the AP names that get it; `[]` = every AP |
| `crontab` | no | cron lines (see the example above, or [How-to](how-to.md#turn-a-wifi-network-off-at-night)) installed on every AP that has this network; they run as root, so only an `admin` can change them |
| `use-defaults` | no | `true`: the options below come from `wifi-defaults` (they're copied in when it's saved) |
| `mode` | no | `"ap"` |
| `ieee80211r` | no | `"1"`: 802.11r fast roaming (fast transition) |
| `ft-over-ds` | no | `"1"`: fast transition over the wired network; `"0"`: over the air |
| `ft-psk-generate-local` | no | `"1"`: each AP works out the fast-transition keys itself (PSK networks) |
| `ieee80211k` | no | `"1"`: 802.11k neighbour reports |
| `bss-transition` | no | `"1"`: 802.11v BSS transition (lets usteer ask clients to move) |
| `time-advertisement` | no | `"2"`: tell clients the time and time zone; `"0"`: don't |
| `time-zone` | no | the time zone as a POSIX TZ string, e.g. `<+04>-4` or `CET-1CEST,M3.5.0,M10.5.0/3`; `UTC0` in a new `network.json`. The one in `wifi-defaults` also becomes the APs' own time zone (first-boot script) |

**Sections on the APs**: OpenWrt needs one wifi section per radio, so each band
is its own section in the AP's `wireless` config: the network's `name` for the
first band in `bands`, and `name_2ghz`, `name_5ghz` or `name_6ghz` for the
others. Above, `home` on 2.4 GHz is `wireless.home` and its 5 GHz band is
`wireless.home_5ghz`. These are the names a cron job and `macaddr` use. Taking
the first band out of `bands` moves the network's own section to the next one.
No two networks may end up with the same section name (e.g. a network called
`home_5ghz` next to `home` on 5 GHz).

Two enabled networks with the **same SSID on the same band on the same AP** are
refused: take that band off one of them, or give them other APs.

### wifi-defaults

The options every network with `"use-defaults": true` gets: `mode`, `ieee80211r`,
`ft-over-ds`, `ft-psk-generate-local`, `ieee80211k`, `bss-transition`,
`time-advertisement`, `time-zone` (as in [wifi-networks](#wifi-networks)).

### usteer

usteer's settings, the same on every AP. Values are strings, as in OpenWrt's
usteer config. The defaults are built into HomeSDN (`server/network/usteer.py`):
a new `network.json` starts with them, and the Roaming page shows them in its
*Default* column (*Reset to defaults* puts them back), with `network` set to
the control plane.

| Field | What |
|---|---|
| `network` | `vlan<id>`: the VLAN usteer talks on to find the other APs. It must exist and give the APs an address (`static` or `dhcp`) |
| `roam_scan_snr` | dBm: a client weaker than this is asked to scan for a better AP |
| `roam_trigger_snr` | dBm: a client weaker than this is moved if another AP is better |
| `signal_diff_threshold` | dB: how much better the other AP must be (avoids clients bouncing) |
| `roam_trigger_interval` | ms between roaming checks |
| `band_steering_min_snr` | dBm: 2.4 GHz clients stronger than this are moved to 5 GHz |
| `band_steering_interval` | ms between band steering checks |
| `link_measurement_interval` | ms between 802.11k link measurements |
| `syslog` | `"1"`: log to the AP's syslog |
| `local_mode` | `"1"`: don't talk to the other APs (no roaming between them) |
| `ipv6` | `"1"`: talk over IPv6 |

Other keys are passed to usteer as they are; their names may only have lower
case letters, digits and `_` (they go into the commands on the APs). The networks usteer steers are the
wifi networks with `"usteer": true`; with none, usteer is stopped.

### What saving checks

The web UI and the server refuse a `network.json` that breaks any of these, and
say which:

- the required keys are there; every AP has a name and a control-plane address;
- AP names, wifi names and hosts are unique; names have the allowed characters;
- `wireless-country` is two capital letters; radio bands, channels, widths and
  powers are valid; fixed BSSIDs are MAC addresses for existing networks;
- VLAN ids are 1-4094; `proto` is static, dhcp or none; static VLANs (and dhcp
  ones that have one) have a valid network (with its prefix) and a gateway inside
  it; an AP's own `proto` is static or dhcp, on an existing VLAN that isn't none; at most one VLAN is LAN
  untagged and at most one WAN untagged;
- an AP's custom `ports`: existing VLANs, `u` or `t`, at most one untagged per
  port; its `own-vlans` only with `ports`, ids 1-4094 that aren't in `vlans`,
  one-line descriptions;
- the control plane exists, isn't `none`, is in a firewall zone, and
  every AP has an address on it; addresses are inside their VLAN, not its gateway,
  not shared;
- firewall zones have valid names and policies, and the VLANs' zones exist;
  forwardings are between two different existing zones, each one once;
- wifi networks use existing VLANs and APs; 6 GHz uses WPA3 or OWE; no same
  SSID on the same band on the same AP;
- SSIDs are at most 32 bytes (a letter like `é` takes two); passwords are 8 to
  63 characters (or 64 hex digits) for the PSK modes, and not empty for
  WPA3-SAE: otherwise the AP wouldn't start that network;
- cron lines are single lines, and only an `admin` can add or change them;
- usteer option names are lower case letters, digits and `_`, and usteer talks
  on an existing VLAN with an address;
- the `wifi-defaults` time zone is a POSIX TZ string;
- a changed AP type is an OpenWrt device.

---

## data/settings.json

The server settings. Missing options use their default; every option is written
to the file when it's created, so you can see them all. The file also holds
`server_id` (see [Discovery and SSH](#discovery-and-ssh)).

```json
{
    "data_version": 1,
    "listen": {
        "ipv4": [
            "127.0.0.1:8080"
        ],
        "ipv6": [
            "[::1]:8080"
        ]
    },
    "status_interval_s": 1.0,
    "offline_retry_s": 15,
    "sessions": {
        "idle_hours": 24,
        "max_days": 7
    },
    "login": {
        "max_fails": 5,
        "lock_seconds": 60,
        "min_password": 8,
        "trusted_proxies": []
    },
    "history": {
        "keep_days": 90
    },
    "beacon_requests": {
        "enabled": true,
        "interval_s": 45
    },
    "radio_info_cache_s": 600,
    "firmware": {
        "keep_days": 1,
        "auto_apply": true,
        "setup_wait_s": 60,
        "setup_batch_s": 30,
        "setup_retry_s": 300,
        "setup_tries": 3,
        "new_key_hours": 1,
        "downloads_url": "https://downloads.openwrt.org",
        "build_url": "https://sysupgrade.openwrt.org"
    },
    "ssh": {
        "use_system_keys": false
    },
    "apply": {
        "rollback_s": 90
    },
    "discovery": {
        "enabled": true,
        "query_interval_s": 60
    }
}
```

### listen

| Option | Default | What |
|---|---|---|
| `listen.ipv4` | `["127.0.0.1:8080"]` | IPv4 addresses the web UI listens on, `ADDR:PORT` (`0.0.0.0:8080`: all) |
| `listen.ipv6` | `["[::1]:8080"]` | IPv6 addresses, `[ADDR]:PORT` (`[::]:8080`: all). The default, `[::1]`, is this machine only, like `127.0.0.1`; it's left out (with a note) where the machine has no IPv6. `[]`: no IPv6 |

Saved from Settings it needs at least one address; empty by hand means
`127.0.0.1:8080`. Takes effect after a **restart**. The default is this
machine only, because the web UI can show wifi passwords. Options of `./start`
(`--ip4`, `--ip6`, `--host`, `--port`) win over these.

**In Docker** these don't apply: the command line sets the address. With
`docker/compose.yaml` (the host's network) it's `127.0.0.1:8080`, its
`command:`; with Docker's bridge network the image's own `0.0.0.0:8080`, and the
published port decides who can reach it
([Installation > Docker](installation.md#docker)).

### The APs' status

| Option | Default | Allowed | What |
|---|---|---|---|
| `status_interval_s` | `1` | 0.2-3600 | seconds between reading every AP's status (`./start --interval` wins) |
| `offline_retry_s` | `15` | 1-3600 | an AP that didn't answer is tried again after this, so it doesn't slow the others down |
| `radio_info_cache_s` | `600` | 0-86400 | how long the Channels page reuses each AP's radio capabilities (*Re-read radios* reads them again) |
| `beacon_requests.enabled` | `true` | | ask devices that don't report what they hear (802.11k link measurement) for beacon reports, so *also hears* is complete |
| `beacon_requests.interval_s` | `45` | 10-86400 | how often |

### Logins

| Option | Default | Allowed | What |
|---|---|---|---|
| `sessions.idle_hours` | `24` | 0, or 0.1-8760 | *Log out when idle for*: a login ends after this many hours without using the page. **0**: never: a login lasts until you log out (or its password changes, or the user is removed), and `max_days` doesn't apply |
| `sessions.max_days` | `7` | 0, or 0.1-3650 | *Log out in any case after*: a login ends this many days after logging in, even while it's in use. **0**: no limit: only being idle logs out. (Not used when `idle_hours` is 0.) |
| `login.max_fails` | `5` | 1-1000 (whole) | wrong passwords from one address before it's locked out |
| `login.lock_seconds` | `60` | 0-86400 (whole) | how long that lockout lasts |
| `login.min_password` | `8` | 6-128 (whole) | the shortest password allowed (for new passwords) |
| `login.trusted_proxies` | `[]` | IP addresses | reverse proxies whose `X-Forwarded-For` names the client (so a lockout is per client): see [Installation](installation.md#tell-homesdn-about-the-proxy) |

### History

| Option | Default | Allowed | What |
|---|---|---|---|
| `history.keep_days` | `90` | 1-3650 (whole) | client moves older than this are deleted |

### Firmware

| Option | Default | Allowed | What |
|---|---|---|---|
| `firmware.keep_days` | `1` | 0.04-3650 | built images are deleted after this (`0.5` = 12 hours), except the current build of each device and package groups ([Firmware](firmware.md#building)) |
| `firmware.auto_apply` | `true` | | set flashed APs up again by themselves once they're back ([Firmware](firmware.md#the-automatic-setup)) |
| `firmware.setup_wait_s` | `60` | 0-3600 | ... once the AP has been up this long (its first-boot setup finishing); `0`: as soon as it answers |
| `firmware.setup_batch_s` | `30` | 0-600 | ... waiting this long at most for other flashed APs that are almost ready, to set them up in one job |
| `firmware.setup_retry_s` | `300` | 10-86400 | ... trying a failed setup again after this |
| `firmware.setup_tries` | `3` | 1-100 (whole) | ... this many times at most (then use Apply changes) |
| `firmware.new_key_hours` | `1` | 0.05-168 | after a flash, the AP's new SSH host key is accepted once within this many hours; later it's refused (Devices > **Forget key**) |
| `firmware.downloads_url` | `https://downloads.openwrt.org` | an `http(s)://` address | where the OpenWrt versions and device lists come from; a mirror with the same layout works |
| `firmware.build_url` | `https://sysupgrade.openwrt.org` | an `http(s)://` address | the build server (ASU) that builds the images; OpenWrt's, or your own |

### Discovery and SSH

| Option | Default | What |
|---|---|---|
| `discovery.enabled` | `true` | find APs built here by multicast (mDNS) to adopt them, and follow adopted DHCP ones to a new address ([Discovery](firmware.md#discovery)) |
| `discovery.query_interval_s` | `60` | how often to search, in seconds (10-3600; the APs also announce themselves when they start) |
| `server_id` | made once | this server's id, a random UUID: images built here announce it, so APs of another HomeSDN are told apart ([Discovery](firmware.md#discovery)). Not a setting: read-only on the Settings page, kept by saving and by Reset to defaults. Removing it makes a new one: the managed APs are given it the next time the server reaches them, but APs not adopted yet that were flashed before then count as another HomeSDN's until they're reflashed |
| `ssh.use_system_keys` | `false` | after the server's own key, also try this machine's SSH keys (the agent, `~/.ssh`). Useful once, to reach APs that don't have the server's key yet: they get it then |

### Applying

| Option | Default | Allowed | What |
|---|---|---|---|
| `apply.rollback_s` | `90` | 0, or 30-3600 (whole) | an AP the server can't reach for this many seconds after an apply puts its previous settings back by itself ([Rollback](how-it-works.md#rollback)). **0**: no rollback |

### When settings take effect

Saved from Settings > Server, they take effect at once, except `listen` (marked
**Restart required** until then: the server listens on its addresses from the start). Edited
by hand, they're read when the server starts: restart it.

---

## Editing by hand

- **network.json**: prefer the Network pages: they check everything before it's
  saved, and the previous version is kept as `network.json.bak`. By hand: stop
  HomeSDN or be quick (it reads the file whenever it needs it), keep it valid
  JSON, and save it with the web UI once afterwards to check it. Nothing
  reaches the APs until you apply.
- **settings.json**: stop HomeSDN, edit, start it. An option with the wrong type
  stops the start with a message saying which; an unknown option is ignored
  (with a note).
- Leave `"data_version"` as it is in both.
- Keep both private: `network.json` holds the wifi passwords.
