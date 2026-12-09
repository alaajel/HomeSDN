# SPDX-License-Identifier: AGPL-3.0-only

"""usteer tuning: suggest roaming / band steering values from live data.

    python3 usteer_tune.py                  report + suggested values
    python3 usteer_tune.py --samples 10     sample longer (better numbers)
    python3 usteer_tune.py -v               also show every client and the maths
    python3 usteer_tune.py --write          also write them to network.json

Read-only on the APs. Only devices connected to the APs are counted. It uses what usteer already knows: for every client,
the signal each AP hears from it (from probe requests and connections), so
no off-channel scan is needed and clients are not disturbed.

How the values are picked (signals are absolute dBm, as in network.json):
  - boundary: the signal clients have where two APs hear them about equally
    (within 6 dB, and not below -80), one value per client, at least 3
    clients. That is where a cell ends and the next one starts.
  - roam_trigger_snr  = boundary - 2 dB, kept between -78 and -65
  - roam_scan_snr     = roam_trigger_snr + 5 dB, kept between -72 and -60
  - signal_diff_threshold: 10 when APs are close (boundary above -60),
    6 when far apart (below -72), otherwise 8
  - band_steering_min_snr: -67 dBm on 5 GHz is good enough to move to; a
    client's 2.4 GHz signal is usually stronger than its 5 GHz one by the
    measured 2.4/5 GHz difference, so steer when 2.4 GHz >= -67 + difference,
    kept between -65 and -50
Values that need data that isn't there (for example only one AP hears the
clients) keep their current value.
"""
import argparse
import json
import statistics
import time
from concurrent.futures import ThreadPoolExecutor

from data_format import NETWORK
from problem import coded
from uci_util import run

COLLECT = r"""
echo "@@LOCAL"; ubus call usteer local_info 2>/dev/null
echo "@@REMOTE"; ubus call usteer remote_info 2>/dev/null
echo "@@CLIENTS"; ubus call usteer get_clients 2>/dev/null
"""

GOOD_5G_SIGNAL = -67
BOUNDARY_WINDOW = 6      # dB: two APs within this hear the client "equally"
DEFAULT_BAND_DIFF = 7    # dB: typical 2.4 GHz vs 5 GHz difference
DEAD_ZONE = -80          # dBm: weaker than this at the best AP is no boundary
MIN_CLIENTS = 3          # different clients needed before changing a value


def _band(freq):
    if not freq:
        return None
    return "2.4" if freq < 2500 else "5" if freq < 5925 else "6"


def _blocks(text):
    out, key, lines = {}, None, []
    for line in text.splitlines() + ["@@END"]:
        if line.startswith("@@"):
            if key:
                try:
                    out[key] = json.loads("\n".join(lines) or "{}")
                except ValueError:
                    out[key] = {}
            key, lines = line[2:], []
        else:
            lines.append(line)
    return out


def _node_host(node, own_host):
    """'192.168.0.3#hostapd.phy1-ap0' -> '192.168.0.3'; local nodes -> own_host."""
    return node.split("#", 1)[0] if "#" in node else own_host


def collect(host, ssh):
    """One sample from one AP: [(client, ap host, band, signal, connected)]."""
    data = _blocks(run(ssh, COLLECT))
    freqs = {}
    for name, info in (data.get("LOCAL") or {}).items():
        freqs[f"{host}#{name}"] = info.get("freq")
    for name, info in (data.get("REMOTE") or {}).items():
        freqs[name] = info.get("freq")

    rows = []
    for mac, nodes in (data.get("CLIENTS") or {}).items():
        for node, v in nodes.items():
            full = node if "#" in node else f"{host}#{node}"
            band = _band(freqs.get(full))
            if band and isinstance(v.get("signal"), int) and v["signal"] < 0:
                rows.append((mac, _node_host(node, host), band, v["signal"], bool(v.get("connected"))))
    return rows


def sample(sessions, samples=3, interval=2.0, log=None):
    """Collect from all APs (in parallel) `samples` times.

    sessions: {host: ssh}. Returns a list of rounds, each
    {(client, band): {ap host: (signal, connected)}}.
    log: optional function called with a progress line after each sample.
    """
    rounds = []
    for i in range(samples):
        if i:
            time.sleep(interval)
        with ThreadPoolExecutor(max_workers=max(1, len(sessions))) as pool:
            results = pool.map(lambda hs: _safe_collect(*hs), sessions.items())
        seen = {}
        for rows in results:
            for mac, ap, band, signal, connected in rows:
                cur = seen.setdefault((mac, band), {}).get(ap)
                # one AP has several interfaces per band: keep the best one
                if not cur or signal > cur[0] or (connected and not cur[1]):
                    seen[(mac, band)][ap] = (max(signal, cur[0]) if cur else signal, connected or bool(cur and cur[1]))
        rounds.append(seen)
        if log:
            macs = {mac for mac, _ in seen}
            conn = {mac for (mac, _), aps in seen.items() if any(c for _, c in aps.values())}
            log(f"sample {i + 1}/{samples}: {len(macs)} devices heard, {len(conn)} connected")
    return rounds


def _safe_collect(host, ssh):
    try:
        return collect(host, ssh)
    except Exception as e:
        print(f"[{host}]: could not read usteer data: {e}")
        return []


def _clamp(v, lo, hi):
    return max(lo, min(hi, v))


def analyse(rounds, current):
    """Return (suggested usteer dict, report dict)."""
    boundary, connected, band_diff = {}, [], {}
    clients = set()
    for seen in rounds:
        # only devices that use this wifi: phones of neighbours and passers-by
        # are heard weakly by several APs and would pull the numbers down
        ours = {mac for (mac, _), aps in seen.items() if any(c for _, c in aps.values())}
        seen = {k: v for k, v in seen.items() if k[0] in ours}
        for (mac, band), aps in seen.items():
            clients.add(mac)
            sigs = sorted((s for s, _ in aps.values()), reverse=True)
            if len(sigs) >= 2 and sigs[0] >= DEAD_ZONE and sigs[0] - sigs[1] <= BOUNDARY_WINDOW:
                boundary.setdefault(mac, []).append(sigs[0])
            connected += [s for s, c in aps.values() if c]
        # same client, same AP, heard on 2.4 and 5 GHz
        for (mac, band), aps in seen.items():
            if band != "2.4" or (mac, "5") not in seen:
                continue
            for ap, (s24, _) in aps.items():
                if ap in seen[(mac, "5")]:
                    band_diff.setdefault(mac, []).append(s24 - seen[(mac, "5")][ap][0])

    new = dict(current)
    why = {}
    report = {
        "why": why,
        "clients": len(clients),
        "boundary_clients": len(boundary),
        "connected_samples": len(connected),
        "band_clients": len(band_diff),
        "boundary": None,
        "band_diff": None,
        "notes": [],
        "note_codes": [],           # the notes as {"code", "params"}, for the page
    }

    if len(boundary) >= MIN_CLIENTS:
        # one value per client, so one device that sits still doesn't decide alone
        b = round(statistics.median(statistics.median(v) for v in boundary.values()))
        report["boundary"] = b
        trigger = _clamp(b - 2, -78, -65)
        new["roam_trigger_snr"] = str(trigger)
        new["roam_scan_snr"] = str(_clamp(trigger + 5, -72, -60))
        new["signal_diff_threshold"] = str(10 if b > -60 else 6 if b < -72 else 8)
        why["roam_trigger_snr"] = f"boundary {b} - 2 = {b - 2}, kept between -78 and -65"
        why["roam_scan_snr"] = f"roam trigger {trigger} + 5 = {trigger + 5}, kept between -72 and -60"
        why["signal_diff_threshold"] = (f"boundary {b}: " + ("above -60, APs are close" if b > -60
                                        else "below -72, APs are far apart" if b < -72 else "normal spacing"))
    else:
        report["notes"].append(f"only {len(boundary)} connected client(s) were between two APs "
                               f"(need {MIN_CLIENTS}): roaming values kept. Run it again when more "
                               "devices are in use around the house, or with more --samples")
        report["note_codes"].append(coded("tune_few_between", count=len(boundary), need=MIN_CLIENTS))

    if len(band_diff) >= MIN_CLIENTS:
        d = round(statistics.median(statistics.median(v) for v in band_diff.values()))
        report["band_diff"] = d
    else:
        d = DEFAULT_BAND_DIFF
        report["notes"].append(f"too few clients seen on both bands: assumed a {d} dB 2.4/5 GHz difference")
        report["note_codes"].append(coded("tune_few_both_bands", diff=d))
    new["band_steering_min_snr"] = str(_clamp(GOOD_5G_SIGNAL + max(d, 0), -65, -50))
    why["band_steering_min_snr"] = (f"good 5 GHz signal {GOOD_5G_SIGNAL} + {d} dB band difference "
                                    f"= {GOOD_5G_SIGNAL + d}, kept between -65 and -50")

    if connected:
        trig = int(new.get("roam_trigger_snr", -70))
        weak = sum(1 for s in connected if s < trig)
        report["connected_median"] = round(statistics.median(connected))
        report["below_trigger_pct"] = round(100 * weak / len(connected))
    return new, report


def tune(network, sessions, samples=3, interval=2.0, log=None):
    """sessions: {host: ssh}. Returns (suggested usteer dict, report)."""
    return analyse(sample(sessions, samples, interval, log), network["usteer"])


def client_table(rounds, names=None):
    """Lines showing each connected client's signal at every AP (median over
    the samples). * = the AP it is connected to."""
    names = names or {}
    per = {}  # (mac, band) -> ap -> [signals], connected aps
    for seen in rounds:
        ours = {mac for (mac, _), aps in seen.items() if any(c for _, c in aps.values())}
        for (mac, band), aps in seen.items():
            if mac not in ours:
                continue
            entry = per.setdefault((mac, band), ({}, set()))
            for ap, (sig, conn) in aps.items():
                entry[0].setdefault(ap, []).append(sig)
                if conn:
                    entry[1].add(ap)
    lines = []
    for (mac, band), (sigs, conn) in sorted(per.items()):
        meds = sorted(((round(statistics.median(v)), ap) for ap, v in sigs.items()), reverse=True)
        cells = [f"{names.get(ap, ap)}{'*' if ap in conn else ''} {s}" for s, ap in meds]
        tag = ""
        if len(meds) >= 2 and meds[0][0] >= DEAD_ZONE and meds[0][0] - meds[1][0] <= BOUNDARY_WINDOW:
            tag = "  <- between two APs"
        elif meds[0][0] < DEAD_ZONE:
            tag = "  (weak everywhere)"
        lines.append(f"  {mac} {band:>3} GHz: " + ", ".join(cells) + tag)
    return lines


def print_report(current, new, report, verbose=False):
    print()
    print(f"connected clients seen: {report['clients']}")
    if report["boundary"] is not None:
        print(f"cell boundary: {report['boundary']} dBm ({report['boundary_clients']} clients)")
    if report["band_diff"] is not None:
        print(f"2.4 GHz is {report['band_diff']} dB stronger than 5 GHz ({report['band_clients']} clients)")
    if "connected_median" in report:
        print(f"connected clients: median {report['connected_median']} dBm, "
              f"{report['below_trigger_pct']}% below the roam trigger")
    for note in report["notes"]:
        print(f"note: {note}")
    print()
    for k in sorted(set(current) | set(new)):
        if current.get(k) != new.get(k):
            print(f"  {k}: {current.get(k)} -> {new.get(k)}")
            if verbose and k in report.get("why", {}):
                print(f"      ({report['why'][k]})")
    if current == new:
        print("  current values are already right")
    if verbose:
        unchanged = [k for k in report.get("why", {}) if current.get(k) == new.get(k)]
        for k in unchanged:
            print(f"  {k}: {new.get(k)} (unchanged: {report['why'][k]})")


def main(argv=None):
    from runner import DEFAULT_CONFIG, connect, load_network
    from ssh_manager import SSHSessionManager

    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--samples", type=int, default=3)
    parser.add_argument("--interval", type=float, default=2.0, help="seconds between samples")
    parser.add_argument("-v", "--verbose", action="store_true",
                        help="show every client's signal at each AP and how each value was worked out")
    parser.add_argument("--write", action="store_true", help="write the values to network.json")
    parser.add_argument("--config", default=DEFAULT_CONFIG)
    args = parser.parse_args(argv)

    network = load_network(args.config)
    manager = SSHSessionManager()
    reachable = connect(manager, network["access-points"], skip_unreachable=True)
    sessions = {d["host"]: manager.get_session_by_device(d) for d in reachable}
    if not sessions:
        print("no AP reachable")
        return 1
    names = {d["host"]: d["name"] for d in network["access-points"]}
    print(f"sampling {len(sessions)} APs {args.samples} time(s), every {args.interval:g} s ...")
    rounds = sample(sessions, args.samples, args.interval, log=lambda m: print("  " + m, flush=True))
    new, report = analyse(rounds, network["usteer"])
    if args.verbose:
        print("\nconnected clients (signal in dBm at each AP, * = connected to it):")
        print("\n".join(client_table(rounds, names)) or "  none")
    print_report(network["usteer"], new, report, args.verbose)
    manager.close_all()

    if args.write and new != network["usteer"]:
        raw = NETWORK.read(args.config)
        raw["usteer"] = new
        NETWORK.write(raw, args.config)
        print(f"\nwritten to {args.config} (apply with: python3 usteer.py)")
    return 0


if __name__ == "__main__":
    import sys
    sys.exit(main())
