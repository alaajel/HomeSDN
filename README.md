# HomeSDN

**Access point management for small networks.**

Manage a home network of OpenWrt access points from one web UI: wifi networks,
VLANs, firewall zones, channels and roaming on every AP, their firmware (built
and flashed for you, set up again by itself), and a live view of every client
and where it roams.

> **Made for home and small business networks, not large ones.** HomeSDN is
> meant for one site where the server and every AP share a single layer 2 LAN:
> one switched network, with the VLANs carried to every AP. It relies on that:
> new APs are found by multicast, usteer's roaming talks between the APs on the
> LAN, and the server reads every AP's status over SSH every second. It isn't
> made for routed (layer 3) or multi-site networks, campuses, or hundreds of
> APs. For those, use a controller built for them.


# Why?
I started this project back in April 2026 because I had reached the limit of how
many APs I could manage by hand. Thinking the repository would stay private, I
committed secrets to it, so I later created a new repository and moved all the
files over. For months the project sat mostly untouched: it was command-line
only and worked by reading a set of config files.

On December 1st, 2026, I got a Claude subscription and wanted to test how
capable it was, so I gave it this project. And boom, here we are: it turned a
collection of Python and shell scripts into a full Python server, while still
following my original idea, such as generating firmware for the APs.


# Packaging
Make a release from a git checkout with `package.py`:

```sh
python3 package.py              # build/homesdn-<version>-<commit>.tar.gz
python3 package.py --dir OUT    # the same files in the folder OUT (e.g. for a Docker image)
```

Then unpack and start it:

```sh
tar xzf homesdn-<version>-<commit>.tar.gz && cd homesdn-<version>
./start                       # then open http://127.0.0.1:8080/setup
```

Needs Python 3.11+ and `paramiko`. Everything else is in the
[documentation](docs/documentation/README.md):

- [Installation](docs/documentation/installation.md)
- [Getting started](docs/documentation/getting-started.md)
- [How-to](docs/documentation/how-to.md)
- [How it works](docs/documentation/how-it-works.md)
- [User manual](docs/documentation/user-manual.md)
- [Firmware](docs/documentation/firmware.md)
- [Configuration reference](docs/documentation/configuration.md)
- [Command line](docs/documentation/command-line.md)
- [Maintenance](docs/documentation/maintenance.md)
- [Glossary](docs/documentation/glossary.md)
- For contributors: [the code](docs/contributors/overview.md) (architecture, the server API, the modules)

HomeSDN is free software under the [AGPL-3.0-only](LICENSE); see
[CONTRIBUTING](CONTRIBUTING.md) to take part.
