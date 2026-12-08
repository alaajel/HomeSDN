#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only

"""HomeSDN: the server. Starts its parts (AP status, history,
apply / firmware jobs, automatic setup after flashing, ...), then the web
interface from web-ui/ (web-ui/web.py and the page in web-ui/static/).

    python3 server/server.py                  then open http://127.0.0.1:8080
    python3 server/server.py --port 9000 --interval 5
    python3 server/server.py --ip4 0.0.0.0:8080                 all IPv4 addresses
    python3 server/server.py --ip4 0.0.0.0:8080 --ip6 [::]:8080 IPv4 and IPv6
    python3 server/server.py --ip4 192.168.0.10:8080 --ip6 [fd00::10]:8080
--ip4 / --ip6 can be given several times; the port may be left out (8080).
Without --ip4 / --ip6 / --host / --port the addresses come from
data/settings.json ("listen"), like the other server options (see server/settings.py).

Shows the APs from data/network.json with their wifi clients, edits
network.json, and applies it by running the network/ scripts.
Listens on 127.0.0.1 only by default: the page shows wifi passwords.
"""
import argparse

import paths   # noqa: F401  (network/, firmware/ and web-ui/ on sys.path)
import backup
import data_format
import upgrade_data
import firmware_api
import settings
import ssh_identity
import tracker as tracker_module
import web
from auth import Auth
from auto_setup import AutoSetup
from beacon import BeaconRequester
from discovery import Discovery
from jobs import JobRunner
from service import Server
from status import StatusMonitor
from tracker import Tracker


def main():
    parser = argparse.ArgumentParser(description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--host", help="listen on this address (instead of settings.json)")
    parser.add_argument("--port", type=int, help="port for --host / for --ip4, --ip6 without a port")
    parser.add_argument("--ip4", action="append", default=[], metavar="ADDR[:PORT]",
                        help="listen on this IPv4 address, e.g. 0.0.0.0:8080 (repeatable)")
    parser.add_argument("--ip6", action="append", default=[], metavar="[ADDR]:PORT",
                        help="listen on this IPv6 address, e.g. [::]:8080 (repeatable)")
    parser.add_argument("--interval", type=float,
                        help="seconds between AP status reads (default: settings.json)")
    parser.add_argument("--no-login", action="store_true",
                        help="while there are no users, leave everything open instead of asking "
                             "to create the first admin (not recommended)")
    args = parser.parse_args()
    # an import (Settings -> Backup and restore) waiting since the last run: first,
    # before anything reads or opens a file of data/
    backup.apply_pending()
    # every file in data/ in the format this version reads: older ones are
    # converted now (server/upgrade_data.py, forward only, keeping the old files);
    # one from a newer HomeSDN (or that can't be converted) stops the start
    try:
        upgrade_data.upgrade(log=lambda m: print(m, flush=True))
    except data_format.DataVersionError as e:
        parser.exit(1, "data/ isn't in a format this HomeSDN can read, not starting:\n  "
                    + str(e).replace("\n", "\n  ") + "\n")
    except (OSError, ValueError) as e:
        parser.exit(1, f"data/ couldn't be converted to this version's formats, not starting: {e}\n")
    try:
        conf = settings.load()
    except ValueError as e:
        parser.exit(1, f"{e}\n")
    # where the web interface listens: the command line, else settings.json ("listen");
    # web-ui/web.py works the addresses out and listens
    listen = {"ipv4": args.ip4, "ipv6": args.ip6, "host": args.host, "port": args.port,
              "settings": conf["listen"]}

    # the server's own SSH key (Ed25519), made the first time
    ssh_identity.ensure_key()

    # the web interface's addresses first, so a bad or busy one fails before anything starts
    try:
        servers = web.bind(listen)
    except (ValueError, OSError) as e:
        parser.exit(1, f"{e}\n")

    monitor = StatusMonitor(interval=args.interval or conf["status_interval_s"])
    monitor.OFFLINE_RETRY = conf["offline_retry_s"]
    jobs = JobRunner(on_finish=lambda job: monitor.poke())
    monitor.start()
    # built images are deleted after settings firmware.keep_days (read each time: the Settings tab can change it)
    firmware_api.ImageCleaner(jobs, lambda: settings.get("firmware", "keep_days")).start()
    auto_setup = AutoSetup(jobs, monitor, lambda: settings.get("firmware", "auto_apply"))
    auto_setup.start()
    tracker_module.KEEP_DAYS = conf["history"]["keep_days"]
    tracker = Tracker()
    tracker.start()
    # device-side signal for devices without 802.11k link measurement; always running,
    # settings beacon_requests.enabled turns it on and off (read every round)
    beacon = BeaconRequester(monitor, interval=conf["beacon_requests"]["interval_s"],
                             enabled=lambda: settings.get("beacon_requests", "enabled"))
    beacon.start()

    # new APs announcing themselves by multicast (mDNS), adopted ones that moved (DHCP);
    # settings discovery.enabled is read live, so it always runs
    discovery = Discovery(monitor)
    discovery.start()

    # who may do what, and everything the server can do: one for every way in
    access = Auth(no_login=args.no_login)
    api = Server(access, monitor, jobs, tracker, auto_setup=auto_setup, beacon=beacon, discovery=discovery)

    # then the web interface (web-ui/web.py) on top of it
    web.init(api)
    web.serve(servers)


if __name__ == "__main__":
    main()
