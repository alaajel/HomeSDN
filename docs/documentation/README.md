# HomeSDN documentation

**Access point management for small networks.**

HomeSDN manages a home network of OpenWrt access points from one place: the
wifi networks, VLANs, channels and roaming of every AP, their firmware, and a
live view of who is connected where. You describe the network once in the web
UI; HomeSDN pushes it to the APs over SSH.

> **Made for home and small business networks, not large ones.** HomeSDN is
> meant for one site where the server and every AP share a single layer 2 LAN:
> one switched network, with the VLANs carried to every AP. It relies on that:
> new APs are found by multicast, usteer's roaming talks between the APs on the
> LAN, and the server reads every AP's status over SSH every second. It isn't
> made for routed (layer 3) or multi-site networks, campuses, or hundreds of
> APs. For those, use a controller built for them.

| Page | What's in it |
|---|---|
| [Installation](installation.md) | Requirements, installing from the tar file, first start, HTTPS with a reverse proxy, running it as a service, upgrading, Docker |
| [Getting started](getting-started.md) | Setting up your first network, step by step: APs, VLANs, wifi, apply |
| [How-to](how-to.md) | Common tasks: add or replace an AP, a guest network, schedules, upgrades, sessions and passwords |
| [How it works](how-it-works.md) | The parts of HomeSDN and what happens behind each button |
| [User manual](user-manual.md) | Every page of the web UI |
| [Firmware](firmware.md) | Building images, flashing APs, the automatic setup after a flash |
| [Configuration reference](configuration.md) | `data/network.json` and `data/settings.json`, field by field |
| [Command line](command-line.md) | The scripts: users, applying, channels and roaming, host keys, firmware, packaging |
| [Maintenance](maintenance.md) | Backups, upgrades, packaging, publishing the docs, troubleshooting |
| [Glossary](glossary.md) | The terms: control plane, 802.11r/k/v, tagged VLANs, usteer, ... |

This manual is also in the web UI: **Help / Documentation** in the navbar.

Working on HomeSDN's code? See the [Contributors](overview.md) section: the
architecture, the server's API, and the functions of its modules.

To run it with Docker, see [Installation > Docker](installation.md#docker).
