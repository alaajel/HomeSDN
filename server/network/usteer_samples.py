# SPDX-License-Identifier: AGPL-3.0-only

"""What every AP's usteer knows about the devices around it: for each device,
how strongly each AP hears it (from probe requests and connections), and
whether it's connected to it. Read-only: nothing is scanned, clients are not
disturbed.

    rounds = sample(sessions, samples=10, interval=2.0)

Used by the channel planner (channel_plan.py: which APs cover the same area)
and the usteer calculator (usteer_tune.py).
"""
import json
import time
from concurrent.futures import ThreadPoolExecutor

from uci_util import run

COLLECT = r"""
echo "@@LOCAL"; ubus call usteer local_info 2>/dev/null
echo "@@REMOTE"; ubus call usteer remote_info 2>/dev/null
echo "@@CLIENTS"; ubus call usteer get_clients 2>/dev/null
"""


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
