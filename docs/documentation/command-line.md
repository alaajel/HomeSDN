# Command line

Everything the web UI does uses the same code as these scripts, which you can
also run by hand on the HomeSDN machine, from its folder. They read and write
the same `data/`. Most are also useful when the web UI isn't running.

Every script prints its options with `--help`.

## Starting HomeSDN

```sh
./start                                   # with data/settings.json
./start --ip4 0.0.0.0:8080                # listen on every IPv4 address
./start --ip4 0.0.0.0:8080 --ip6 [::]:8080
./start --port 9000 --interval 5          # another port; read the APs every 5 s
./start --no-login                        # while there are no users: no login (not recommended)
```

Options given here win over `data/settings.json`.

## Users

```sh
python3 server/auth.py list                       # users and their permissions
python3 server/auth.py add NAME [PERMS]           # add a user (asks for the password)
python3 server/auth.py passwd NAME                # set a password (ends their logins)
python3 server/auth.py perms NAME PERMS           # set the permissions
python3 server/auth.py remove NAME
```

`PERMS` is a comma-separated list, e.g. `admin`, or `overview,history,wifi`
(empty: they can only log in and change their password). The first user added
gets `admin` when none is given. No restart needed.

## Applying to the APs

```sh
python3 server/network/apply.py                   # every step, every AP
python3 server/network/apply.py ap-hall ap-office # only these APs
python3 server/network/apply.py --skip-unreachable
```

Each step is also a script of its own, with the same options:

| Script | Step |
|---|---|
| `server/network/hostname.py` | the AP's hostname |
| `server/network/vlans.py` | VLANs, addresses, discovery (restarts the network if changed) |
| `server/network/firewall.py` | firewall zones (only reloads the firewall) |
| `server/network/wifi.py` | wifi networks |
| `server/network/radios.py` | country, channels, widths, transmit power |
| `server/network/usteer.py` | band steering and roaming |
| `server/network/crontab.py` | the wifi networks' cron jobs |

Run this way, the web UI's *Changes since the last apply* doesn't know about it:
those steps may still show as pending there.

## Channels and roaming

```sh
python3 server/network/channel_plan.py            # show a channel plan (read-only)
python3 server/network/channel_plan.py --samples 20 --write   # measure longer, save it to network.json
python3 server/network/usteer_tune.py             # suggest usteer values (read-only)
python3 server/network/usteer_tune.py --write     # save them to network.json
```

Both only read from the APs (nothing is scanned, clients aren't disturbed).
`--write` changes `network.json`; apply it afterwards (`radios.py`, `usteer.py`).

## SSH host keys

```sh
python3 server/network/known_hosts.py list
python3 server/network/known_hosts.py forget 192.168.0.2   # accept the AP's new key next time
```

## Firmware

```sh
python3 server/firmware/build.py --search archer c6       # find a device id
python3 server/firmware/build.py                          # build every device type in network.json
python3 server/firmware/build.py tplink_archer-c6-v2 -v 25.12.6 -o logging
python3 server/firmware/build.py -l                       # the package groups
python3 server/firmware/flash.py ap-office                # flash an AP (asks first; wipes it)
python3 server/firmware/flash.py ap-office -b             # build a fresh image first
```

After a flash from the command line, apply the settings to the AP yourself
(`apply.py ap-office`) or let the running server's automatic setup do it.

## Data versions

```sh
python3 server/upgrade_data.py --check   # which files of data/ aren't in this version's format
python3 server/upgrade_data.py           # convert them (HomeSDN stopped; the old files go to data/upgrade-backups/)
python3 server/upgrade_data.py --data DIR

The server does the same when it starts; this is for looking first, or for
another folder.
```

See [Maintenance](maintenance.md#data-versions).

## Packaging and the documentation

```sh
python3 package.py              # build/homesdn-<version>-<commit>.tar.gz
python3 package.py --dir OUT    # the same files in a folder
python3 docs/build.py           # the documentation's offline bundle (docs/docs-bundle.js)
```

See [Maintenance](maintenance.md#packaging).
