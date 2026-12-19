# Installation

## Requirements

**The network**: a home or small business network on one site, where the
HomeSDN machine and all the APs are on the same layer 2 LAN (one switched
network, the VLANs carried to every AP). Routed (layer 3), multi-site and large
networks aren't supported: see [the documentation's start](README.md).

**The machine running HomeSDN** (a small Linux box, a home server, a VM):

- Linux (other Unix-like systems may work, but aren't tested)
- **Python 3.11 or newer** (it uses `tomllib`)
- The Python packages **`paramiko`** (SSH) and **`cryptography`** (the server's SSH key;
  `paramiko` already depends on it)
- Network access to your APs over SSH (port 22), on the network they're managed on
  (the *control plane*, see [How it works](how-it-works.md#the-control-plane))
- For firmware builds: internet access to `downloads.openwrt.org` and
  `sysupgrade.openwrt.org` (or the servers you set in the settings)

**The APs**: OpenWrt **25.12** (newer releases too; this may change in future
versions) (see [Firmware: OpenWrt
versions](firmware.md#openwrt-versions)).

**The access points**:

- Running **OpenWrt** (a recent release; HomeSDN builds and flashes current
  releases itself, see [Firmware](firmware.md))
- Reachable by SSH as `root`, with an SSH key (HomeSDN installs its own key; the
  firmware it builds only allows key logins)

Install the Python packages with your distribution's package manager, for example:

```sh
sudo apt install python3 python3-paramiko          # Debian, Ubuntu
sudo dnf install python3 python3-paramiko          # Fedora
```

or with pip, in a virtual environment:

```sh
python3 -m venv ~/homesdn-venv
~/homesdn-venv/bin/pip install paramiko
```

## Installing from the tar file

A release is a file like `homesdn-0.1.0-cfa28b2208cc.tar.gz` (version and git
commit in the name; see [Maintenance](maintenance.md#packaging) for how it's made).

```sh
tar xzf homesdn-0.1.0-cfa28b2208cc.tar.gz
cd homesdn-0.1.0
./start
```

The folder contains:

```
start           starts HomeSDN
server/         the server: AP management, firmware, the setup that runs on the APs
web-ui/         the web interface
docs/           this documentation (also in the web UI: Help / Documentation)
docker/         the Docker image and Compose file
README.md       what HomeSDN is
CONTRIBUTING.md how to take part
AGENTS.md       the rules for AI coding agents
LICENSE         the license (AGPL-3.0-only)
AUTHORS         the copyright holders
```

There is no `data/` folder in the package: HomeSDN creates it on the first
start, next to `server/`. Everything that is yours lives there (see
[Your data](#your-data)).

If you installed `paramiko` in a virtual environment, start it with that Python:

```sh
~/homesdn-venv/bin/python3 server/server.py
```

## First start

On the first start HomeSDN creates `data/` with:

- `settings.json`: the server settings, with the defaults
- `network.json`: your network, empty (no APs, no wifi networks yet; VLAN 1 by DHCP)
- `ssh/id_ed25519`: the server's own SSH key (made once)
- `history.db`: the client move history

and prints where it listens:

```
HomeSDN on http://127.0.0.1:8080
HomeSDN on http://[::1]:8080
no users yet: open http://127.0.0.1:8080/setup to create the first admin
```

(Without IPv6 on the machine, the `[::1]` line is left out, with a note.)

Open that address and create the **first user**: it is an admin and can add the
others (Settings > Users). The setup page closes as soon as a user exists.

**Moving an existing HomeSDN here?** On that same page, **Or restore a backup**
takes an export (Settings > Server > Backup and restore > Export on the old
one): HomeSDN restarts with it, and you log in with its users. It's only
offered while there are no users.

### Listening on the network

By default HomeSDN only listens on `127.0.0.1` (this machine), because the web
UI can show the wifi passwords. To use it from other devices, either:

- set the addresses in **Settings > Server > IPv4 / IPv6 addresses to listen on**
  (then restart), or
- start it with them: `./start --ip4 0.0.0.0:8080` (all IPv4 addresses),
  `./start --ip4 192.168.0.10:8080 --ip6 [fd00::10]:8080`

Options given to `./start` win over the settings. `./start --help` lists them all.

HomeSDN speaks plain HTTP. To use it from other devices, put it behind a
reverse proxy with HTTPS: see [HTTPS with a reverse proxy](#https-with-a-reverse-proxy).

## HTTPS with a reverse proxy

### Why HomeSDN has no HTTPS of its own

HTTPS is more than encrypting: it needs a **certificate** that browsers trust,
renewed every few months, and TLS settings that keep up with what's safe. A
reverse proxy does all of that as its whole job, and does it better:

- **Certificates for you**: Caddy (and others) get them from Let's Encrypt and
  renew them by themselves, or make a local one for your LAN. HomeSDN would have
  to reimplement that, or leave you with a self-signed certificate browsers warn
  about.
- **Kept up to date**: TLS versions, ciphers and fixes come with the proxy's
  updates, not with HomeSDN's releases.
- **One place for all your services**: if you already run a proxy for other
  things at home, HomeSDN is one more entry in it.
- **HomeSDN stays small**: Python's standard library and paramiko, nothing to
  configure for TLS.

So HomeSDN listens on plain HTTP **on this machine only** (`127.0.0.1:8080` and
`[::1]:8080`, the default), and the proxy is the only thing that faces the network.

### Caddy (recommended)

[Caddy](https://caddyserver.com/) gets and renews certificates by itself.
`/etc/caddy/Caddyfile`:

```
# a name on the internet: a real certificate from Let's Encrypt
homesdn.example.com {
    reverse_proxy 127.0.0.1:8080
}
```

or, only on your LAN (a name your router resolves, or an address):

```
homesdn.lan {
    tls internal                 # Caddy's own local certificate authority
    reverse_proxy 127.0.0.1:8080
}
```

With `tls internal`, install Caddy's root certificate on your devices once
(`caddy trust` on the Caddy machine; on other devices import
`/var/lib/caddy/.local/share/caddy/pki/authorities/local/root.crt`), or
accept the browser's warning.

```sh
sudo systemctl reload caddy
```

### nginx

```nginx
server {
    listen 443 ssl;
    server_name homesdn.example.com;
    ssl_certificate     /etc/letsencrypt/live/homesdn.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/homesdn.example.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_set_header Host $host;     # required: HomeSDN checks it (see below)
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;   # the client's address (see below)
    }
}
```

(Get the certificate from certbot or another ACME client; renewing it is up to you.)

### Tell HomeSDN about the proxy

Behind a proxy every request comes from the proxy's address, so too many wrong
passwords from anyone would lock out everyone. Add the proxy's address under
Settings > Server, in the **Logins** group: **Trusted reverse proxies** (`login.trusted_proxies`), e.g.
`127.0.0.1` when the proxy runs on the same machine. HomeSDN then takes the
client's address from the `X-Forwarded-For` header the proxy adds (Caddy adds
it by itself). It ignores that header from anyone else.

With Docker Compose the proxy reaches HomeSDN from its container's address, not
`127.0.0.1`. Give the Caddy container a fixed address on the Compose network
(`ipv4_address`) and enter that one.

### With Docker Compose

Add Caddy next to HomeSDN in `docker/compose.yaml`, and remove HomeSDN's
`ports:` (only Caddy is published):

```yaml
  caddy:
    image: caddy:2
    restart: unless-stopped
    ports:
      - "80:80"
      - "443:443"
    volumes:
      - ./Caddyfile:/etc/caddy/Caddyfile:ro
      - caddy-data:/data

volumes:
  caddy-data:
```

with `docker/Caddyfile` pointing at the HomeSDN container:

```
homesdn.example.com {
    reverse_proxy homesdn:8080
}
```

### What to know behind a proxy

- **Keep the `Host` header**: HomeSDN refuses changes whose `Origin` doesn't match
  the `Host` it sees (protection against other sites). Caddy passes it as it
  is; nginx needs `proxy_set_header Host $host;`. Without it, saving anything
  fails with *request from another site*.
- **Don't publish HomeSDN's own port**: leave it on `127.0.0.1:8080` (or, in
  Docker, unpublished), so the only way in is through HTTPS.
- **Tell HomeSDN about the proxy** (above): the login lockout counts per
  address, and without `login.trusted_proxies` every request comes from the
  proxy's address, so too many wrong passwords would lock *everyone* out for a
  while.
- The address bar then shows HTTPS; the footer's links and the Help work the
  same.

## Running it as a service

To start HomeSDN with the machine, a systemd unit such as
`/etc/systemd/system/homesdn.service`:

```ini
[Unit]
Description=HomeSDN
After=network-online.target
Wants=network-online.target

[Service]
User=homesdn
WorkingDirectory=/opt/homesdn
ExecStart=/opt/homesdn/start
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

```sh
sudo useradd --system --home /opt/homesdn homesdn
sudo chown -R homesdn: /opt/homesdn
sudo systemctl daemon-reload
sudo systemctl enable --now homesdn
journalctl -u homesdn -f          # its output
```

The user running HomeSDN must be able to write `data/`.

## Your data

Everything that is yours is in `data/`, never in the code folders:

| File | What |
|---|---|
| `network.json` | your network: APs, VLANs, wifi networks (with passwords), channels, roaming |
| `network.pending.json` | edits saved but not applied yet ([Pending changes](how-it-works.md#applying)) |
| `network.json.bak` | `network.json` as it was before the last save |
| `settings.json` | the server settings |
| `users.json`, `sessions.json` | web UI users (hashed passwords), and who is logged in where |
| `ssh/` | the server's SSH key, the APs' host keys, the public keys put on flashed APs |
| `history.db` | who moved between which APs, when |
| `applied.json`, `flashed.json` | what was applied to each AP, which build each AP was flashed with |
| `build-packages-AP.json` | the package groups, once edited on the Firmware page |
| `images/` | built firmware |
| `upgrade-backups/` | the files as they were before an upgrade converted them ([Data versions](maintenance.md#data-versions)); safe to delete |

Each file has the version of its format (`"data_version"`): a new HomeSDN
converts older files when it starts. Keep `data/` private (it has wifi
passwords and keys) and back it up ([Maintenance](maintenance.md#backups)).

## Upgrading

Stop HomeSDN, unpack the new version, move `data/` into it, start it again:

```sh
systemctl stop homesdn                     # or Ctrl+C
tar xzf homesdn-0.2.0-....tar.gz
mv homesdn-0.1.0/data homesdn-0.2.0/
cd homesdn-0.2.0 && ./start
```

A new version that reads another format of `data/` converts it as it starts,
keeping the old files: see [Data versions](maintenance.md#data-versions).

The footer of the web UI shows the version and commit you're running.

## Docker

The `docker/` folder has an image based on **Debian 13** (Python 3.13 and
paramiko from Debian) and a Compose file, `docker/compose.yaml`, that works on
its own: copy it into a folder of its own on the machine (or use it where it
is), then from that folder:

```sh
docker compose up -d --build        # then open http://127.0.0.1:8080/setup
docker compose logs -f              # its output
docker compose down                 # stop it (your data stays in ./data)
```

Nothing else to set up. The image is built straight from the GitHub repository
(its `master` branch; `#v0.2.0` at the end of `context:` for a release), and
the same `docker compose up -d --build` updates it. To build from a checkout
instead, use `context: ..` with the file in the checkout's `docker/` folder.

- **The network**: the container uses the **host's network**
  (`network_mode: host`), because **discovery** (new APs announcing themselves
  by mDNS multicast, *Devices > Discovered*) only works that way: multicast
  doesn't cross Docker's bridge network, nor a router, so the machine must be on
  the APs' control plane. It needs rootful Docker or Podman on Linux; in
  rootless Docker or Docker Desktop "host" isn't the machine's real network and
  discovery finds nothing.
- **The web UI** listens on `127.0.0.1:8080` only (this machine), set by the
  `command:` in `compose.yaml` (`./start --ip4 127.0.0.1:8080`). The command
  line wins over the *listen* addresses in Settings > Server, so changing them
  there does nothing in Docker. For the whole network use `0.0.0.0:8080` there,
  ideally behind an HTTPS reverse proxy.
- **Your data** is in `data/` **next to `compose.yaml`** (mounted at
  `/app/data`), made on the first start: it survives new images and
  `docker compose down`. Back it up like any `data/` folder
  ([Maintenance](maintenance.md#backups)).
  HomeSDN runs as that folder's owner, never as root, so nothing needs setting
  up: a folder you made stays yours (readable on the host); one Docker made is
  given to the image's `homesdn` user; and anything inside owned by someone
  else (e.g. copied from an old volume) is given to the folder's owner when it
  starts. Don't add a `user:` to `compose.yaml`: the image can't fix the
  folder then.
  **Coming from an older `compose.yaml`** (data in the Docker volume
  `homesdn-data`): copy it over once, before starting the new one:
  `docker run --rm -v docker_homesdn-data:/from -v "$PWD/data:/to" debian:13-slim cp -a /from/. /to/`
  (`docker volume ls` shows the volume's exact name).
- **Without host networking** (Docker's bridge network): remove
  `network_mode:` and `command:` from `compose.yaml` and uncomment `ports:`.
  The server still reaches the APs (it only makes outgoing connections: SSH to
  them, HTTPS to OpenWrt's servers), but finds no new ones: add them by their
  address. The image's own command then listens on `0.0.0.0:8080` inside the
  container, and the published port (`"127.0.0.1:8080:8080"`: this machine
  only) decides who can reach it.
- **The commit in the footer**: the image is built from a package, like a
  release: in a git checkout the build runs `package.py`, which writes the
  commit, branch and date into the image's `server/project.toml`; from an
  unpacked release they're already there. Nothing to pass.
- HomeSDN never runs as root: the image starts as root only to switch to the
  data folder's owner (`docker/entrypoint.sh`).
- **Building the image yourself**: `docker/build.sh` builds it as
  `homesdn:latest` from your checkout (its files as they are), or
  `docker/build.sh --github v0.2.0` from the GitHub repository (a branch or tag;
  `master` when none is given); `--tag NAME` for another name. It uses Docker,
  or Podman where Docker isn't installed or your user can't use it. Then
  `docker compose up -d` (without `--build`) starts that image.
- Without Compose: `docker build -f docker/Dockerfile -t homesdn .` from the
  repo root (or `docker/build.sh`), then
  `docker run -d --network host -v "$PWD/data:/app/data" homesdn ./start --ip4 127.0.0.1:8080`
  (or, without discovery, `-p 127.0.0.1:8080:8080` instead of `--network host`
  and no command).
  Podman works the same way (`podman build --format docker ...`).
