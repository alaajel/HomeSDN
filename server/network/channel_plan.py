# SPDX-License-Identifier: AGPL-3.0-only

"""Channel planner: pick channels so that APs that cover the same area don't
share (or overlap) a channel.

    python3 channel_plan.py                 show the plan
    python3 channel_plan.py --samples 20    measure longer (better plan)
    python3 channel_plan.py --write         save it to network.json ("radios")
    python3 channel_plan.py --channels-2g 1,5,9,13
    python3 channel_plan.py --channels-5g no-dfs    no radar channels (also: no-weather, all, 36,40,...)
    python3 channel_plan.py --channels-6g psc       only 6 GHz preferred scanning channels
    python3 channel_plan.py --keep-width    use the widths in network.json
    python3 channel_plan.py -v              also show the radios, the neighbour
                                            table, every width's plan and the maths

Then push it with:  python3 radios.py

With --write the channel and width of every radio are set (the width only
when it is missing if --keep-width), and missing fields are filled in: a
band the AP has but network.json doesn't (e.g. a new AP, or a 6 GHz radio)
and "txpower" (17 / 23 / 23 dBm, at most the radio's maximum). Values that
are already there are kept.

Read-only on the APs, nothing is scanned (clients are not disturbed).

How it works
  1. Neighbours: usteer knows, for every device nearby (yours, and the
     neighbours' phones too), how strong each AP hears it. When two APs both
     hear the same devices well, they cover the same area. Every device heard
     by two APs adds to that pair's weight, more when the signals are strong.
     Your own devices (connected to an AP) count fully, other devices 20%
     (--own-only: not at all). No pair counts more than 3x the median pair,
     so one crowded spot doesn't drown out the rest.
     Each band uses its own measurements, plus a little of the other band.
  2. Channels: only what each radio allows (from `iwinfo freqlist`, for the
     country it runs with), at the width from network.json (or the default
     above). 2.4 GHz uses 1, 6, 11 by default; 5 and 6 GHz use one block per
     width (5 GHz 80 MHz: 36, 52, 100, 116, 132, 149; 6 GHz 160 MHz: 1, 33,
     65, ...). 6 GHz has no radar channels.
  3. Cost of a plan: for every pair of APs, their weight times how much their
     channels overlap. Small extra costs for radar (DFS) channels, a bigger
     one for the weather radar channels (120-128, 10 minutes wait at boot),
     both larger for APs with more clients (they get the no-wait channels),
     channels where an AP has detected radar are skipped (it would have to
     leave them; --ignore-radar to use them anyway),
     a cost for channels where the country allows less power than the
     AP's txpower (AE 5 GHz 36-48: 17 dBm), and a tiny one for changing an AP's current channel, so a plan doesn't
     move APs for no gain. The cheapest plan wins (all combinations are tried
     when there are few, otherwise a local search).
  4. Width (per band, the same on every AP, or the widest an AP can do):
     every width the radios support is planned as above, then scored by
     estimated capacity: each AP gets width x its share of the airtime
     (less when neighbours overlap its channel), weighted by its clients.
     A wider width is only taken when it scores at least 15% better, since
     narrower channels reach further and are more robust. 2.4 GHz stays at
     20 MHz (40 MHz there overlaps nearly everything).
Transmit power is not planned (only filled in when missing).
"""
import argparse
import copy
import itertools
import random
import re
from concurrent.futures import ThreadPoolExecutor

from data_format import NETWORK
from device_info import get_device_info
from radios import channel_max_power, pick_htmode, radio_caps
from uci_util import run
from usteer_samples import sample
from problem import Problem, coded

BANDS = {"2_4G": "RADIO_2_4G", "5G": "RADIO_5G", "6G": "RADIO_6G"}
USTEER_BAND = {"2_4G": "2.4", "5G": "5", "6G": "6"}
IWINFO_BAND = {"2_4G": "2.4 GHz", "5G": "5 GHz", "6G": "6 GHz"}
DEFAULT_WIDTH = {"2_4G": 20, "5G": 80, "6G": 160}
DEFAULT_TXPOWER = {"2_4G": 17, "5G": 23, "6G": 23}
WIDTH_OPTIONS = {"2_4G": [20], "5G": [20, 40, 80, 160], "6G": [20, 40, 80, 160, 320]}
STEP_UP = 0.15        # a wider width must score this much better
DEFAULT_2G = [1, 6, 11]
# first channel of each block, per channel width (5 GHz)
BLOCKS_5G = {
    20: None,  # every channel
    40: [36, 44, 52, 60, 100, 108, 116, 124, 132, 140, 149, 157],
    80: [36, 52, 100, 116, 132, 149],
    160: [36, 100],
}
WEATHER = {120, 124, 128}
DFS_COST = 0.05       # times the average neighbour weight
WEATHER_COST = 0.1
LOWPOWER_COST = 0.1   # per 6 dB a channel's power limit is below the wanted txpower
CHANGE_COST = 0.02
MIN_SIGNAL = -88      # dBm: weaker than this doesn't count as "heard"
OTHER_BAND = 0.25     # how much the other band's measurements count
FOREIGN_WEIGHT = 0.2  # devices that never connected to our APs (neighbours' phones, ...)
OUTLIER_CAP = 3.0     # no pair counts more than this times the median pair
EXHAUSTIVE_LIMIT = 300000


def freq(band, ch):
    if band == "2_4G":
        return 2484 if ch == 14 else 2407 + 5 * ch
    if band == "6G":
        return 5950 + 5 * ch
    return 5000 + 5 * ch


def span(band, ch, width):
    """(low, high) MHz occupied by a channel (block) starting at ch."""
    low = freq(band, ch) - 10
    return low, low + width


def overlap(band, a, b, width_a, width_b):
    """0..1: how much two channels overlap."""
    la, ha = span(band, a, width_a)
    lb, hb = span(band, b, width_b)
    return max(0, min(ha, hb) - max(la, lb)) / min(width_a, width_b)


RADIO_SCRIPT = r"""
IF=$(ubus call network.wireless status | jsonfilter -e '@.{radio}.interfaces[0].ifname')
echo "@@CURRENT $(iwinfo $IF info 2>/dev/null | sed -n 's/.*Channel: \([0-9]*\).*/\1/p' | head -1)"
iwinfo $IF freqlist 2>/dev/null
echo "@@RADAR"
logread 2>/dev/null | grep "$IF: DFS-RADAR-DETECTED"
"""
# nl80211 chan_width numbers in hostapd's DFS messages -> MHz
NL_WIDTH = {"0": 20, "1": 20, "2": 40, "3": 80, "4": 80, "5": 160, "13": 320}


def radar_channels(text):
    """Channels hit by DFS-RADAR-DETECTED lines (the whole block in use)."""
    hit = set()
    for m in re.finditer(r"freq=(\d+).*?chan_width=(\d+)\s+cf1=(\d+)", text):
        freq_, width, cf1 = int(m.group(1)), NL_WIDTH.get(m.group(2), 20), int(m.group(3))
        low = (cf1 if cf1 else freq_) - width // 2
        hit.update((low + 10 + 20 * i - 5000) // 5 for i in range(width // 20))
    return hit


def radio_info(ssh, radio, band, wanted_width=None):
    """{"width", "current", "allowed": set, "dfs": set, "max_txpower"} for
    one radio. width = wanted_width (or the band default), limited to what
    the radio supports."""
    out = run(ssh, RADIO_SCRIPT.replace("{radio}", radio))
    caps = radio_caps(ssh, radio)
    want = int(wanted_width or DEFAULT_WIDTH[band])
    _, width = pick_htmode(want, caps["htmodes"])
    cur_w = re.search(r"(\d+)$", caps["current"] or "")
    res = {"width": width or want, "current": None, "allowed": set(), "dfs": set(),
           "max_txpower": caps["max_txpower"], "htmodes": caps["htmodes"],
           "chan_power": caps["chan_power"],
           "current_width": int(cur_w.group(1)) if cur_w else None}
    out, _, radar = out.partition("@@RADAR")
    res["radar_seen"] = radar_channels(radar) if band == "5G" else set()
    for line in out.splitlines():
        if line.startswith("@@CURRENT"):
            v = line.split(" ", 1)[1].strip() if " " in line else ""
            res["current"] = int(v) if v.isdigit() else None
        else:
            m = re.search(r"Band: ([\d.]+ GHz), Channel (\d+)\)(.*)", line)
            # some radios list the channels of every band: keep this band's
            if not m or m.group(1) != IWINFO_BAND[band] \
                    or re.search(r"NO_IR|restricted|disabled", m.group(3), re.I):
                continue
            m = re.search(r"Channel (\d+)\)(.*)", line)
            ch = int(m.group(1))
            res["allowed"].add(ch)
            if "RADAR" in m.group(2):
                res["dfs"].add(ch)
    return res


PSC_6G = set(range(5, 234, 16))   # 6 GHz preferred scanning channels
CHANNEL_CHOICES = {
    "2_4G": "comma separated channels (default 1,6,11)",
    "5G": "all | no-weather (skip 120-128) | no-dfs (no radar channels) | 36,40,44,...",
    "6G": "all | psc (only blocks with a preferred scanning channel) | 1,5,9,...",
}


def parse_channels(band, spec):
    """Channel choice for a band -> list of channels (2.4 GHz), a keyword,
    or a set of channels."""
    spec = str(spec or "").strip().lower()
    if band == "2_4G":
        chs = [int(c) for c in spec.split(",") if c.strip().isdigit()]
        return chs or list(DEFAULT_2G)
    if spec in ("", "all", "no-weather", "no-dfs", "psc"):
        return spec or "all"
    chs = {int(c) for c in spec.split(",") if c.strip().isdigit()}
    if not chs:
        # a code per band: each has its own choices, which the page explains in its language
        raise Problem("channels_invalid_" + band.lower(), f"{band} channels: {CHANNEL_CHOICES[band]}", band=band)
    return chs


def _chan(chan, band):
    """The channel choice for this band ({band: choice, "avoid": ...})."""
    return chan.get(band, DEFAULT_2G if band == "2_4G" else "all")


def candidates(band, info, chan):
    """Channels (block starts) this radio can use, with their extra cost
    factor: {channel: (dfs, weather)}. chan: {band: channel choice}."""
    width, allowed = info["width"], info["allowed"]
    choice = _chan(chan, band)
    # channels where an AP detected radar: hostapd has to leave them, avoid
    avoid = chan.get("avoid", {}).get(band, set())
    if avoid:
        without = candidates(band, info, {**chan, "avoid": {}})
        kept = {c: v for c, v in without.items()
                if not any(c + 4 * i in avoid for i in range(max(1, width // 20)))}
        return kept or without  # nothing left: better a radar channel than none
    out = {}
    if band == "2_4G":
        for ch in choice:
            if ch in allowed:
                out[ch] = (False, False)
        return out
    if band == "6G":
        # 20 MHz channels are 1, 5, 9, ...; blocks are aligned from channel 1
        step = 4 * (width // 20)
        starts = list(range(1, 234, step))
    else:
        starts = BLOCKS_5G.get(width) or sorted(allowed)
    for start in starts:
        block = [start + 4 * i for i in range(width // 20)]
        if not all(c in allowed for c in block):
            continue
        dfs = any(c in info["dfs"] for c in block)
        weather = any(c in WEATHER for c in block)
        if isinstance(choice, set) and not all(c in choice for c in block):
            continue
        if (choice == "no-dfs" and dfs) or (choice == "no-weather" and weather) \
                or (choice == "psc" and not any(c in PSC_6G for c in block)):
            continue
        out[start] = (dfs, weather)
    return out


def radio_capabilities(device, ssh):
    """What each radio of an AP can be set to (for checking settings):
    {band: {"allowed", "dfs", "weather", "widths", "valid": {width: [channels]},
    "max_txpower", "current": {"channel", "width", "txpower", "txpower_auto"}}}."""
    info = get_device_info(device, ssh)
    out = {}
    for band, key in BANDS.items():
        radio = info.get(key)
        if not radio:
            continue
        r = radio_info(ssh, radio, band)
        widths = sorted({int(m) for h in r["htmodes"] for m in re.findall(r"(\d+)$", h)}) or [20]
        valid = {}
        for w in widths:
            if band == "2_4G":
                valid[w] = sorted(r["allowed"])
                continue
            starts = candidates(band, {**r, "width": w}, {band: "all"})
            valid[w] = sorted({s + 4 * i for s in starts for i in range(w // 20)})
        # the power it runs at now, and whether one is set (none: auto, the radio picks)
        tx, _, fixed = (run(ssh, f"iwinfo $(ubus call network.wireless status | jsonfilter -e '@.{radio}.interfaces[0].ifname')"
                             " info 2>/dev/null | sed -n 's/.*Tx-Power: \\([0-9]*\\).*/\\1/p' | head -1; echo @@; "
                             f"uci -q get wireless.{radio}.txpower").partition("@@"))
        tx, fixed = tx.strip(), fixed.strip()
        out[band] = {
            "allowed": sorted(r["allowed"]), "dfs": sorted(r["dfs"]),
            "weather": sorted(WEATHER & r["allowed"]), "widths": widths,
            "valid": {str(w): v for w, v in valid.items()}, "max_txpower": r["max_txpower"],
            # per channel and width: the most power allowed there
            "power": {str(w): {str(c): channel_max_power(r, band, c, w) for c in v} for w, v in valid.items()},
            "radar_seen": sorted(r.get("radar_seen", ())),
            "current": {"channel": r["current"], "width": r["current_width"],
                        "txpower": int(tx) if tx.isdigit() else None,
                        # no power set on the AP: it's on auto (the radio picks)
                        "txpower_auto": not fixed},
        }
    return out


def client_counts(rounds, band):
    """Average number of clients connected to each AP on this band."""
    counts = {}
    for seen in rounds:
        for (mac, ub), aps in seen.items():
            if ub != USTEER_BAND[band]:
                continue
            for h, (_, conn) in aps.items():
                if conn:
                    counts[h] = counts.get(h, 0) + 1
    n = max(1, len(rounds))
    return {h: c / n for h, c in counts.items()}


def neighbour_weights(rounds, hosts, foreign=FOREIGN_WEIGHT):
    """{band: {(host a, host b): weight}} from usteer samples.

    Devices connected to one of our APs (at any time while sampling) count
    fully, other devices (neighbours' phones, passers-by) count `foreign`
    (0 = ignore them). A pair can't weigh more than OUTLIER_CAP x the median
    pair, so one pair with lots of devices around doesn't make every other
    pair look like it doesn't matter."""
    ours = {mac for seen in rounds for (mac, _), aps in seen.items()
            if any(c for _, c in aps.values())}
    raw = {b: {} for b in BANDS}
    for seen in rounds:
        for (mac, ub), aps in seen.items():
            band = next((b for b, u in USTEER_BAND.items() if u == ub), None)
            factor = 1.0 if mac in ours else foreign
            if not band or not factor:
                continue
            heard = sorted((h, s) for h, (s, _) in aps.items() if h in hosts and s >= MIN_SIGNAL)
            for (a, sa), (b, sb) in itertools.combinations(heard, 2):
                raw[band][(a, b)] = raw[band].get((a, b), 0) + factor * (min(sa, sb) - MIN_SIGNAL + 3) / 10
    n = max(1, len(rounds))
    weights = {}
    for band in BANDS:
        others = [b for b in BANDS if b != band]
        pairs = set(raw[band]).union(*(raw[o] for o in others))
        w = {p: (raw[band].get(p, 0) + OTHER_BAND * sum(raw[o].get(p, 0) for o in others)) / n
             for p in pairs}
        nonzero = sorted(v for v in w.values() if v > 0)
        if nonzero:
            cap = OUTLIER_CAP * nonzero[len(nonzero) // 2]
            w = {p: min(v, cap) for p, v in w.items()}
        weights[band] = w
    return weights


def cost(band, plan, aps, weights, scale):
    total = 0.0
    for (a, b), w in weights.items():
        if a in plan and b in plan:
            total += w * overlap(band, plan[a], plan[b], aps[a]["width"], aps[b]["width"])
    for h, ch in plan.items():
        dfs, weather = aps[h]["cands"][ch]
        # busy APs pay more for a radar channel's boot wait
        total += scale * aps[h].get("busy", 1.0) * (DFS_COST * dfs + WEATHER_COST * weather)
        # channels where the country allows less power than wanted (AE: 36-48
        # only 17 dBm) give less coverage
        limit = channel_max_power(aps[h], band, ch, aps[h]["width"])
        want = aps[h].get("want_tx") or DEFAULT_TXPOWER[band]
        if limit is not None and limit < want:
            total += scale * aps[h].get("busy", 1.0) * LOWPOWER_COST * (want - limit) / 6
        if aps[h]["current"] is not None and ch != aps[h]["current"]:
            total += scale * CHANGE_COST
    return total


def capacity(band, plan, aps, weights, widths=None):
    """Estimated capacity of a plan (relative): sum over APs of width x share
    of airtime x how busy the AP is. The closest pair of APs counts as fully
    sharing when on the same channel, weaker pairs proportionally less."""
    widths = widths or {h: aps[h]["width"] for h in plan}
    top = max(weights.values(), default=0) or 1
    total = 0.0
    for h, ch in plan.items():
        contention = 0.0
        for (a, b), w in weights.items():
            if h in (a, b):
                o = b if a == h else a
                if o in plan:
                    contention += overlap(band, ch, plan[o], widths[h], widths[o]) * min(1.0, w / top)
        total += widths[h] / (1 + contention) * aps[h].get("busy", 1.0)
    return total


def with_width(band, aps, width, chan):
    """Copy of aps at this width (or the widest each radio can do)."""
    out = {}
    for h, a in aps.items():
        _, w = pick_htmode(width, a["htmodes"])
        b = {**a, "width": w or width}
        b["cands"] = candidates(band, b, chan)
        out[h] = b
    return out


def best_plan(band, aps, weights):
    """aps: {host: {"cands": {ch: (dfs, weather)}, "width", "current"}}."""
    hosts = [h for h in aps if aps[h]["cands"]]
    if not hosts:
        return {}, 0.0
    nonzero = [w for w in weights.values() if w > 0]
    scale = sum(nonzero) / len(nonzero) if nonzero else 1.0
    options = [sorted(aps[h]["cands"]) for h in hosts]

    combos = 1
    for o in options:
        combos *= len(o)
    if combos <= EXHAUSTIVE_LIMIT:
        best = min((dict(zip(hosts, chs)) for chs in itertools.product(*options)),
                   key=lambda p: cost(band, p, aps, weights, scale))
        return best, cost(band, best, aps, weights, scale)

    rnd = random.Random(1)
    best, best_cost = None, float("inf")
    for _ in range(60):
        plan = {h: rnd.choice(o) for h, o in zip(hosts, options)}
        improved = True
        while improved:
            improved = False
            for h, o in zip(hosts, options):
                cur = cost(band, plan, aps, weights, scale)
                for ch in o:
                    trial = {**plan, h: ch}
                    if cost(band, trial, aps, weights, scale) < cur - 1e-9:
                        plan, cur, improved = trial, cost(band, trial, aps, weights, scale), True
        c = cost(band, plan, aps, weights, scale)
        if c < best_cost:
            best, best_cost = plan, c
    return best, best_cost


def plan_channels(network, sessions, samples=10, interval=2.0, channels_2g=None, log=None,
                  keep_width=False, own_only=False, channels_5g="all", channels_6g="all",
                  ignore_radar=False):
    """sessions: {host: ssh}. Returns {band: {"plan", "cost", "current_cost",
    "aps", "weights"}}."""
    chan = {"2_4G": channels_2g or DEFAULT_2G,
            "5G": parse_channels("5G", channels_5g) if not isinstance(channels_5g, set) else channels_5g,
            "6G": parse_channels("6G", channels_6g) if not isinstance(channels_6g, set) else channels_6g}
    devices = [d for d in network["access-points"] if d["host"] in sessions]
    radios = {b: {} for b in BANDS}

    def read_radios(d):
        ssh = sessions[d["host"]]
        info = get_device_info(d, ssh)
        found = {}
        for band, key in BANDS.items():
            if info.get(key):
                cfg = d.get("radios", {}).get(band, {})
                r = radio_info(ssh, info[key], band, cfg.get("width"))
                r["want_tx"] = int(cfg["txpower"]) if str(cfg.get("txpower", "")).isdigit() else None
                found[band] = r
        return d["host"], found

    with ThreadPoolExecutor(max_workers=max(1, len(devices))) as pool:
        for host, found in pool.map(read_radios, devices):
            for band, r in found.items():
                radios[band][host] = r
    # radar seen by any AP counts for all: they are in the same house
    if not ignore_radar:
        chan["avoid"] = {b: set().union(*(a["radar_seen"] for a in aps.values())) if aps else set()
                         for b, aps in radios.items()}
    for band, aps in radios.items():
        for a in aps.values():
            a["cands"] = candidates(band, a, chan)
    rounds = sample(sessions, samples, interval, log)
    weights = neighbour_weights(rounds, set(sessions), 0 if own_only else FOREIGN_WEIGHT)
    for band, aps in radios.items():
        clients = client_counts(rounds, band)
        mean = sum(clients.values()) / len(aps) if aps else 0
        for h, a in aps.items():
            a["clients"] = clients.get(h, 0)
            a["busy"] = 0.5 + (a["clients"] / mean if mean else 0.5)

    result = {}
    for band in BANDS:
        aps = radios[band]
        if not aps:
            result[band] = {"plan": {}, "aps": aps, "weights": weights[band], "trials": []}
            continue
        w = weights[band]
        if keep_width:
            trials = [(None, aps)]   # widths from network.json (or the default)
        else:
            widest = max((pick_htmode(320, a["htmodes"])[1] or 20) for a in aps.values())
            trials = [(x, with_width(band, aps, x, chan))
                      for x in WIDTH_OPTIONS[band] if x <= widest]
        scored = []
        for width, trial_aps in trials:
            plan, c = best_plan(band, trial_aps, w)
            scored.append({"width": width, "aps": trial_aps, "plan": plan, "cost": c,
                           "score": capacity(band, plan, trial_aps, w) if plan else 0})
        chosen = scored[0]
        for t in scored[1:]:
            if t["score"] > chosen["score"] * (1 + STEP_UP):
                chosen = t
        now = {h: a["current"] for h, a in aps.items() if a["current"]}
        now_w = {h: a["current_width"] or a["width"] for h, a in aps.items()}
        result[band] = {
            "plan": chosen["plan"], "cost": chosen["cost"], "aps": chosen["aps"], "weights": w,
            "width": chosen["width"], "trials": [(t["width"], t["score"]) for t in scored],
            "trials_full": scored,
            "score": chosen["score"],
            "radar": sorted(chan.get("avoid", {}).get(band, set())),
            "radar_by": sorted(h for h, a in aps.items() if a.get("radar_seen")),
            "current_score": capacity(band, now, aps, w, now_w) if len(now) == len(aps) else None,
        }
    return result


def conflicts(band, plan, aps, weights):
    """Neighbour pairs that still overlap, strongest first."""
    out = []
    for (a, b), w in weights.items():
        if a in plan and b in plan:
            ov = overlap(band, plan[a], plan[b], aps[a]["width"], aps[b]["width"])
            if ov > 0 and w > 0:
                out.append((w * ov, a, b))
    return sorted(out, reverse=True)


def contention_of(band, h, plan, aps, weights):
    """[(other AP, overlap, share weight)] for one AP in a plan."""
    top = max(weights.values(), default=0) or 1
    out = []
    for (a, b), w in weights.items():
        if h in (a, b):
            o = b if a == h else a
            if o in plan:
                ov = overlap(band, plan[h], plan[o], aps[h]["width"], aps[o]["width"])
                if ov > 0:
                    out.append((o, ov, min(1.0, w / top)))
    return out


def print_verbose(result, names):
    """Details: radios, neighbour table, every width tried, per-AP maths."""
    n = lambda h: names.get(h, h)  # noqa: E731
    for band, r in result.items():
        aps = r["aps"]
        if not aps:
            continue
        print(f"\n#### {band.replace('_', '.')} details ####")
        print("radios:")
        for h, a in sorted(aps.items(), key=lambda x: n(x[0])):
            widths = sorted({int(m) for x in a["htmodes"] for m in re.findall(r"(\d+)$", x)})
            dfs = len(a["dfs"] & a["allowed"])
            print(f"  {n(h):<15} now ch {a['current'] or '?'} @ {a.get('current_width') or '?'} MHz,"
                  f" {len(a['allowed'])} channels allowed ({dfs} radar),"
                  f" widths {'/'.join(map(str, widths)) or '?'} MHz, max power {a.get('max_txpower') or '?'} dBm,"
                  f" {a.get('clients', 0):.1f} clients (busy x{a.get('busy', 1):.2f})")
            print(f"  {'':<15} usable at {a['width']} MHz: {', '.join(map(str, sorted(a['cands']))) or 'none'}")

        hosts = sorted(aps, key=n)
        w = r["weights"]
        if hosts:
            print("neighbour weights (how much two APs hear the same devices; higher = closer):")
            width = max(len(n(h)) for h in hosts)
            print("  " + " " * width + "".join(f"{n(h)[:8]:>9}" for h in hosts))
            for a in hosts:
                cells = []
                for b in hosts:
                    v = w.get(tuple(sorted((a, b))), 0) if a != b else None
                    cells.append(f"{'-':>9}" if v is None else f"{v:>9.1f}")
                print(f"  {n(a):<{width}}" + "".join(cells))

        for t in r.get("trials_full", []):
            tag = " <- chosen" if t["width"] == r.get("width") else ""
            label = f"{t['width']} MHz" if t["width"] else "widths from network.json"
            print(f"plan at {label}: capacity {t['score']:.1f}, interference cost {t['cost']:.2f}{tag}")
            for h in hosts:
                if h not in t["plan"]:
                    print(f"  {n(h):<15} no usable channel at this width")
                    continue
                a = t["aps"][h]
                cont = contention_of(band, h, t["plan"], t["aps"], w)
                share = 1 / (1 + sum(ov * sw for _, ov, sw in cont))
                who = ", ".join(f"{n(o)} {ov * 100:.0f}% overlap x{sw:.2f}" for o, ov, sw in cont) or "nobody"
                print(f"  {n(h):<15} ch {t['plan'][h]:>3} @ {a['width']:>3} MHz: shares with {who}"
                      f" -> airtime {share * 100:.0f}%, capacity {a['width']} x {share:.2f} x {a.get('busy', 1):.2f}"
                      f" = {a['width'] * share * a.get('busy', 1):.1f}")


def print_result(result, names):
    for band, r in result.items():
        if not r["plan"]:
            continue
        print(f"\n== {band.replace('_', '.')} ==")
        print(f"  {'AP':<15} {'now':>5} {'plan':>5}   {'width now -> plan':<18} clients  notes")
        for h, ch in sorted(r["plan"].items(), key=lambda x: names.get(x[0], x[0])):
            a = r["aps"][h]
            dfs, weather = a["cands"][ch]
            notes = ", ".join(n for n, on in (("radar channel, 1 min wait at boot", dfs and not weather),
                                              ("weather radar, 10 min wait at boot", weather)) if on)
            mark = "" if a["current"] == ch else " *"
            wmark = "" if a.get("current_width") == a["width"] else " *"
            wtxt = f"{a.get('current_width') or '?'} -> {a['width']} MHz{wmark}"
            print(f"  {names.get(h, h):<15} {a['current'] or '?':>5} {ch:>5}{mark:<2} {wtxt:<18}"
                  f" {a.get('clients', 0):>7.1f}  {notes}")
        top = sorted(((w, a, b) for (a, b), w in r["weights"].items()), reverse=True)[:6]
        if top:
            print("  closest neighbours (weight): " + ", ".join(
                f"{names.get(a, a)}-{names.get(b, b)} {w:.1f}" for w, a, b in top))
        left = conflicts(band, r["plan"], r["aps"], r["weights"])
        if left:
            print("  still sharing: " + ", ".join(f"{names.get(a, a)}-{names.get(b, b)} ({w:.1f})" for w, a, b in left))
        else:
            print("  no neighbours share a channel")
        if r.get("radar"):
            print(f"  radar was detected on channels {', '.join(map(str, r['radar']))} "
                  f"(by {', '.join(names.get(h, h) for h in r['radar_by'])}): avoided")
        if len(r["trials"]) > 1:
            print("  widths tried (capacity score): " + ", ".join(
                f"{w} MHz {sc:.0f}" + (" <- chosen" if w == r["width"] else "") for w, sc in r["trials"]))
        if r.get("current_score") is not None:
            gain = (r["score"] / r["current_score"] - 1) * 100 if r["current_score"] else 0
            print(f"  estimated capacity: now {r['current_score']:.0f} -> plan {r['score']:.0f} ({gain:+.0f}%)")


def write_plan(path, result, names, keep_width=False):
    """Save the plan to network.json (see apply_plan)."""
    raw = NETWORK.read(path)
    apply_plan(raw, result, keep_width)
    NETWORK.write(raw, path)


def apply_plan(raw, result, keep_width=False, log=print, codes=None):
    """Put the plan into a network.json dict: set the planned channels (and
    widths unless keep_width); fill in missing bands, widths and txpower.
    log gets each change in words; codes (a list) gets it as {"code", "params"}."""
    def print(text, code, **params):  # noqa: A001
        log(text)
        if codes is not None:
            codes.append(coded(code, **params))
    for d in raw["access-points"]:
        for band, r in result.items():
            if d["host"] not in r["plan"]:
                continue
            a = r["aps"][d["host"]]
            cfg = d.setdefault("radios", {}).setdefault(band, {})
            if not cfg:
                print(f"  {d['name']}: added {band}", "plan_band_added", ap=d["name"], band=band)
            cfg["channel"] = str(r["plan"][d["host"]])
            if "width" not in cfg or (not keep_width and cfg["width"] != str(a["width"])):
                cfg["width"] = str(a["width"])
                print(f"  {d['name']}: {band} width set to {a['width']}", "plan_width_set", ap=d["name"], band=band,
                      width=a["width"])
            limit = channel_max_power(a, band, r["plan"][d["host"]], a["width"]) or a.get("max_txpower")
            if "txpower" not in cfg:
                tx = DEFAULT_TXPOWER[band]
                if limit:
                    tx = min(tx, limit)
                cfg["txpower"] = str(tx)
                print(f"  {d['name']}: {band} txpower set to {tx}", "plan_txpower_set", ap=d["name"], band=band, txpower=tx)
            elif limit and str(cfg["txpower"]).isdigit() and int(cfg["txpower"]) > limit:
                print(f"  {d['name']}: {band} txpower {cfg['txpower']} -> {limit} "
                      f"(the most allowed on channel {cfg['channel']})", "plan_txpower_lowered", ap=d["name"],
                      band=band, old=cfg["txpower"], new=limit, channel=cfg["channel"])
                cfg["txpower"] = str(limit)
    return raw


def result_to_json(result, network, keep_width=False):
    """The plan as plain JSON (for the GUI), with the network.json it
    would give."""
    names = {d["host"]: d["name"] for d in network["access-points"]}
    bands = {}
    for band, r in result.items():
        if not r["aps"]:
            continue
        hosts = sorted(r["aps"], key=lambda h: names.get(h, h))
        rows = []
        for h in hosts:
            a = r["aps"][h]
            ch = r["plan"].get(h)
            dfs, weather = a["cands"].get(ch, (False, False)) if ch else (False, False)
            cont = contention_of(band, h, r["plan"], r["aps"], r["weights"]) if ch else []
            rows.append({
                "host": h, "name": names.get(h, h), "current": a["current"], "plan": ch,
                "current_width": a.get("current_width"), "width": a["width"],
                "clients": round(a.get("clients", 0), 1), "dfs": dfs, "weather": weather,
                "max_txpower": channel_max_power(a, band, ch, a["width"]) if ch else None,
                "usable": sorted(a["cands"]),
                "shares_with": [{"name": names.get(o, o), "overlap": round(ov, 2), "weight": round(sw, 2)}
                                for o, ov, sw in cont],
            })
        bands[band] = {
            "rows": rows,
            "names": [names.get(h, h) for h in hosts],
            "weights": [[None if a == b else round(r["weights"].get(tuple(sorted((a, b))), 0), 2)
                         for b in hosts] for a in hosts],
            "conflicts": [{"a": names.get(a, a), "b": names.get(b, b), "weight": round(w, 2)}
                          for w, a, b in conflicts(band, r["plan"], r["aps"], r["weights"])],
            "trials": [{"width": w, "score": round(sc, 1)} for w, sc in r.get("trials", [])],
            "width": r.get("width"),
            "score": round(r.get("score") or 0, 1),
            "current_score": None if r.get("current_score") is None else round(r["current_score"], 1),
            "radar": r.get("radar", []),
            "radar_by": [names.get(h, h) for h in r.get("radar_by", [])],
        }
    notes, codes = [], []
    suggested = apply_plan(copy.deepcopy(network), result, keep_width, log=notes.append, codes=codes)
    return {"bands": bands, "suggested": suggested, "changes": [n.strip() for n in notes], "change_codes": codes}


def main(argv=None):
    from runner import DEFAULT_CONFIG, connect, load_network
    from ssh_manager import SSHSessionManager

    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--samples", type=int, default=10)
    parser.add_argument("--interval", type=float, default=2.0, help="seconds between samples")
    parser.add_argument("--channels-2g", default=",".join(map(str, DEFAULT_2G)),
                        help="2.4 GHz channels to use (default 1,6,11)")
    parser.add_argument("-v", "--verbose", action="store_true",
                        help="show the radios, the neighbour table, every width's plan and the maths")
    parser.add_argument("--own-only", action="store_true",
                        help="only use devices connected to your APs to find neighbours "
                             "(default: other devices count 20%%)")
    parser.add_argument("--channels-5g", default="all", help=CHANNEL_CHOICES["5G"])
    parser.add_argument("--channels-6g", default="all", help=CHANNEL_CHOICES["6G"])
    parser.add_argument("--keep-width", action="store_true",
                        help="don't plan the width, use the one in network.json")
    parser.add_argument("--ignore-radar", action="store_true",
                        help="also use 5 GHz channels where an AP detected radar")
    parser.add_argument("--write", action="store_true", help="save the channels to network.json")
    parser.add_argument("--config", default=DEFAULT_CONFIG)
    args = parser.parse_args(argv)

    network = load_network(args.config)
    manager = SSHSessionManager()
    reachable = connect(manager, network["access-points"], skip_unreachable=True)
    if len(reachable) < len(network["access-points"]):
        print("note: unreachable APs are left out of the plan")
    sessions = {d["host"]: manager.get_session_by_device(d) for d in reachable}
    if not sessions:
        print("no AP reachable")
        return 1
    names = {d["host"]: d["name"] for d in network["access-points"]}
    print(f"measuring for about {args.samples * args.interval:g} s ...")
    try:
        result = plan_channels(network, sessions, args.samples, args.interval,
                               [int(c) for c in args.channels_2g.split(",") if c.strip()],
                               log=lambda m: print("  " + m, flush=True), keep_width=args.keep_width,
                               own_only=args.own_only, channels_5g=args.channels_5g,
                               channels_6g=args.channels_6g, ignore_radar=args.ignore_radar)
    finally:
        manager.close_all()
    if args.verbose:
        print_verbose(result, names)
    print_result(result, names)
    print("\n* = changes")

    if args.write:
        write_plan(args.config, result, names, args.keep_width)
        print(f"\nwritten to {args.config} (apply with: python3 radios.py)")
    return 0


if __name__ == "__main__":
    import sys
    sys.exit(main())
