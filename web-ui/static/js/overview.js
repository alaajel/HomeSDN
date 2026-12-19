// SPDX-License-Identifier: AGPL-3.0-only
// The page's script: the Overview: the AP cards, the client search, the status updates.

"use strict";

function fmtBytes(n) {
  if (n == null) return "–";
  const u = ["B", "KiB", "MiB", "GiB", "TiB"];   // steps of 1024
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i ? 1 : 0)} ${u[i]}`;
}
function fmtDur(s) {
  if (s == null) return "–";
  s = Math.floor(s);
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${m}m`;
  return `${m}m ${s % 60}s`;
}
// bit/s with a unit that fits: 850 bit/s, 49.7 kbit/s, 866.7 Mbit/s, 1.2 Gbit/s
function fmtBps(bps) {
  if (bps == null) return "–";
  if (bps < 1000) return `${Math.round(bps)} bit/s`;
  const [div, unit] = bps < 1e6 ? [1e3, "kbit/s"] : bps < 1e9 ? [1e6, "Mbit/s"] : [1e9, "Gbit/s"];
  const v = bps / div;
  return `${v.toFixed(v < 10 ? 2 : v < 100 ? 1 : 0)} ${unit}`;
}
// hostapd reports link rates in units of 10 bit/s (86670000 = 866.7 Mbit/s)
function fmtRate(v) { return v ? fmtBps(v * 10) : "–"; }
function fmtLink(b) {
  if (!b) return "–";
  const parts = [`${b.mbit} Mbit/s`];
  if (b.mcs != null) parts.push(`${b.mode} MCS ${b.mcs}`);
  if (b.nss) parts.push(`${b.nss} stream${b.nss > 1 ? "s" : ""}`);
  if (b.width) parts.push(`${b.width} MHz`);
  if (b.short_gi) parts.push("short GI");
  return parts.join(" · ");
}
const yesNo = (v) => (v ? "✓" : "✗");
const fmtAge = (ms) => (ms < 60000 ? `${Math.round(ms / 1000)} s ago` : `${Math.round(ms / 60000)} min ago`);

// AP name and band for a usteer node ("hostapd.phy0-ap0" = the AP the device is on,
// "192.168.0.3#hostapd.phy1-ap0" = another AP)
function nodeAp(node, hereHost) {
  const [host, obj] = node.includes("#") ? node.split("#") : [hereHost, node];
  const d = lastStatus && lastStatus.devices.find((x) => x.host === host);
  const r = d && d.radios.find((x) => `hostapd.${x.iface}` === obj);
  return { name: d ? d.name : host || "?", band: r ? r.band : "" };
}

// "also hears": one entry per AP and band (each network name has its own BSS)
function hearsList(c) {
  const seen = new Map();
  for (const h of c.hears || []) {
    const { name, band } = nodeAp(h.node, c.host);
    const key = `${name}|${band}`;
    if (!seen.has(key) || seen.get(key).signal < h.signal) seen.set(key, { name, band, signal: h.signal });
  }
  return [...seen.values()].sort((a, b) => b.signal - a.signal);
}

// a neutral "device" icon (any kind of client: laptop, phone, TV, sensor...)
const DEVICE_ICON = `<svg class="dev-icon" viewBox="0 0 16 16" aria-hidden="true"><rect x="2.5" y="2.5" width="11" height="8" rx="1.5"/><path d="M6 13.5h4M8 10.5v3"/></svg>`;

// the client's own reading (802.11k), when it reports one: for its bars, use the
// SNR it reports (its own noise floor), otherwise the usual assumption
function clientCtx(c) {
  const r = c.reported;
  return { noise: r && r.snr != null ? r.signal - r.snr : null, width: c.width };
}

// device icon + bars + dBm next to the AP's reading
function clientSignal(c) {
  const r = c.reported;
  if (!r) return "";
  const title = `What the device reports hearing from the AP (802.11k), ${fmtAge(r.age_ms)}` +
    (r.snr != null ? `, SNR ${r.snr} dB` : "");
  return `<span class="client-sig" title="${esc(title)}">${DEVICE_ICON}${signal(r.signal, clientCtx(c))}</span>`;
}

// the client's Wi-Fi generation as an icon (static/icons/wifi-*.svg, drawn in the text colour
// through a CSS mask): 4, 5, 6, 6E (Wi-Fi 6 on 6 GHz), 7, or legacy a/b/g
const WIFI_GEN_NAMES = { legacy: "Wi-Fi a/b/g (before Wi-Fi 4)", 4: "Wi-Fi 4 (802.11n)", 5: "Wi-Fi 5 (802.11ac)",
  6: "Wi-Fi 6 (802.11ax)", "6e": "Wi-Fi 6E (802.11ax on 6 GHz)", 7: "Wi-Fi 7 (802.11be)",
  8: "Wi-Fi 8 (802.11bn)" };       // 8: not reported by hostapd yet (the standard isn't done): ready for when it is
// (a generation this page doesn't know yet, e.g. one the server reports first: "unknown")
function wifiGen(c) {
  const g = String(c.wifi ?? "");
  return !g ? "" : g === "6" && c.band === "6 GHz" ? "6e" : g in WIFI_GEN_NAMES ? g : "unknown";
}
const wifiGenName = (c) => wifiGen(c) === "unknown" ? `Wi-Fi ${c.wifi} (this page doesn't know it yet)` : WIFI_GEN_NAMES[wifiGen(c)];
function wifiGenIcon(c) {
  const g = wifiGen(c);
  if (!g) return "";
  const name = wifiGenName(c);
  return `<i class="wifi-gen" role="img" aria-label="${esc(name)}" title="${esc(name)}"
    style="--icon:url(/static/icons/wifi-${g}.svg)"></i>`;
}

// everything we know about one connected client
function clientDetails(c) {
  const sent = c.tx_packets, retr = c.tx_retries;
  const retryPct = sent ? ` (${((retr / sent) * 100).toFixed(1)}%)` : "";
  const item = (label, value, title = "") => `<div${title ? ` title="${esc(title)}"` : ""}><span>${label}</span><b>${value}</b></div>`;
  return `<div class="found-grid">
    ${item("Wi-Fi generation", `<span class="gen-val">${wifiGenIcon(c)}<span>${c.wifi === "legacy" ? "legacy (a/b/g)" : wifiGen(c) === "6e" ? "Wi-Fi 6E"
      : wifiGen(c) === "unknown" ? `Wi-Fi ${esc(c.wifi)} <span class="muted small">(new to this page)</span>` : `Wi-Fi ${esc(c.wifi ?? "?")}`}</span></span>`)}
    ${item("Link to client ↓", esc(fmtLink(c.tx_bitrate)), "the speed the AP sends at")}
    ${item("Link from client ↑", esc(fmtLink(c.rx_bitrate)), "the speed the client sent its last frames at")}
    ${item("Expected throughput", c.expected_mbit != null ? `${c.expected_mbit.toFixed(0)} Mbit/s` : "–", "the driver's estimate of real speed on this link")}
    ${item("Speed now ↓ / ↑", `${fmtBps(c.tx_bps)} / ${fmtBps(c.rx_bps)}`, "actual traffic since the last update")}
    ${item("Signal at the AP ↑ now / avg", `${signal(c.signal, c)} <span class="muted small">avg ${c.signal_avg ?? "–"} dBm</span>`,
      "how strongly the AP hears the client: decides upload")}
    ${item("Signal at the client ↓", c.reported
      ? `${DEVICE_ICON}${signal(c.reported.signal, clientCtx(c))}${c.reported.snr != null ? ` <span class="muted small">SNR ${c.reported.snr} dB</span>` : ""}
         <span class="muted small">${fmtAge(c.reported.age_ms)}</span>`
      : `<span class="muted">${c.k_link === false ? "not reported (no 802.11k link measurement)" : "not reported"}</span>`,
      "what the client says it hears from the AP (802.11k): decides download, and is what its own bars show")}

    ${(() => {
      if (c.signal == null) return "";
      const { snr, penalty, eff, assumed, noise, clamped } = effectiveSnr(c.signal, c.noise, c.width || 20);
      return item("Signal to noise", `${snr} dB${penalty ? ` <span class="muted small">(${eff} dB at ${c.width} MHz)</span>` : ""}`,
        `noise floor ${noise} dBm${assumed ? " (assumed)" : clamped != null ? ` (the AP reports ${clamped}, which can't be real)` : ""}; bars use the width-adjusted value`);
    })()}
    ${item("Connected for", fmtDur(c.connected_s))}
    ${item("Idle for", c.inactive_ms != null ? fmtDur(c.inactive_ms / 1000) : "–", "time since the client last sent anything")}
    ${item("Data ↓ / ↑", `${fmtBytes(c.tx_bytes)} / ${fmtBytes(c.rx_bytes)}`)}
    ${item("Packets ↓ / ↑", `${c.tx_packets ?? "–"} / ${c.rx_packets ?? "–"}`)}
    ${item("Retries / failed", `${retr ?? "–"}${retryPct} / ${c.tx_failed ?? "–"}`, "frames to the client that had to be sent again / were given up")}
    ${item("Supports", `<span class="nowrap">802.11k ${yesNo(c.k)}</span> · <span class="nowrap">802.11v ${yesNo(c.v)}</span> · <span class="nowrap">MFP ${yesNo(c.mfp)}</span>`,
      "k: neighbour reports, v: BSS transition (usteer can ask it to move), MFP: protected management frames")}
    ${(() => {
      const list = hearsList(c);
      if (!list.length) return "";
      const chips = list.map((h) => `<span class="hear-chip">${esc(h.name)}
        <span class="pill band-pill ${BAND_CLASS[h.band] || "unknown"}">${esc(BAND_SHORT[h.band] || "?")}</span>${signal(h.signal)}</span>`).join("");
      return `<div class="wide" title="the APs in the device's own 802.11k reports, strongest first">
        <span>Device also hears</span><div class="hears">${chips}</div></div>`;
    })()}
  </div>`;
}
// Signal bars from the signal-to-noise ratio (SNR), adjusted for channel width.
// There is no Wi-Fi standard for bars. These steps come from the 802.11 minimum
// receiver sensitivities (20 MHz: MCS 0 -82 dBm, MCS 7 -64, VHT MCS 9 -57) on a
// typical quiet noise floor of -92 dBm, written as SNR: a bar for each step.
const ASSUMED_NOISE = -92;
// thermal noise on 20 MHz is -101 dBm and every receiver adds at least ~3 dB:
// some chipsets report less (e.g. -107), which can't be real, so never go below this
const NOISE_MIN = -98;
const SNR_STEPS = [10, 16, 22, 28, 35, 42];   // dB, for 1..6 bars
const SIGNAL_STEPS = SNR_STEPS.map((s) => s + ASSUMED_NOISE);   // the same on a quiet channel, in dBm

// SNR with the width penalty: wider channels spread the power, so each doubling
// above 20 MHz needs 3 dB more for the same speed level (40: -3, 80: -6, 160: -9)
function effectiveSnr(dbm, noise, width) {
  const used = noise == null ? ASSUMED_NOISE : Math.max(noise, NOISE_MIN);
  const snr = dbm - used;
  const penalty = width > 20 ? Math.round(3 * Math.log2(width / 20)) : 0;
  return { snr, penalty, eff: snr - penalty, noise: used, assumed: noise == null,
           clamped: noise != null && noise < NOISE_MIN ? noise : null };
}
function signalBars(dbm, noise = null, width = 20) {
  const { eff } = effectiveSnr(dbm, noise, width);
  return SNR_STEPS.filter((s) => eff >= s).length;
}
// ctx: the client (or anything with .noise and .width) for SNR; without it the
// usual quiet noise floor and 20 MHz are assumed
function signal(dbm, ctx = {}) {
  if (dbm == null) return "–";
  const width = ctx.width || 20;
  const { snr, penalty, eff, assumed, noise, clamped } = effectiveSnr(dbm, ctx.noise, width);
  const n = SNR_STEPS.filter((s) => eff >= s).length;
  const level = ["none", "weak", "poor", "fair", "good", "great", "excellent"][n];
  const bars = SNR_STEPS.map((_, i) => `<i class="${i < n ? "on" : ""}"></i>`).join("");
  const title = `${level} signal (${n}/6)\n` +
    `signal ${dbm} dBm, noise ${noise} dBm${assumed ? " (assumed)" : clamped != null ? ` (the AP says ${clamped}, which can't be real)` : ""}\n` +
    `SNR ${snr} dB` + (penalty ? `, ${width} MHz channel: -${penalty} dB = ${eff} dB` : ` (${width} MHz)`);
  return `<span class="sig ${level}" title="${esc(title)}"><span class="bars">${bars}</span><span>${dbm} dBm</span></span>`;
}

function renderStatus(st) {
  const devs = st.devices || [];
  if (!st.updated) {
    $("#aps").innerHTML = `<p class="muted">Connecting to the APs…</p>`;
    return;
  }
  const perBand = { "2.4 GHz": 0, "5 GHz": 0, "6 GHz": 0 };
  let online = 0, total = 0;
  for (const d of devs) {
    if (d.online) online++;
    for (const r of d.radios) {
      total += r.clients.length;
      if (r.band in perBand) perBand[r.band] += r.clients.length;
    }
  }
  $("#summary").innerHTML = [
    [`${online}/${devs.length}`, "APs online"],
    [total, "clients"],
    ...Object.entries(perBand).map(([b, n]) => [n, b]),     // every band, 0 too
  ].map(([v, l]) => `<div class="tile"><b>${esc(v)}</b><span>${esc(l)}</span></div>`).join("");
  $("#updated").textContent = `updated ${new Date(st.updated * 1000).toLocaleTimeString()}`;

  lastStatus = st;
  fwStatusChanged();
  renderFound(st);           // (before the tree: with a device selected, the tree fits around its card)
  if (treeVisible()) renderTree(st);
  else tree.quiet = true;
  updateDeviceStatus();
  // searching: only the APs that have a matching client
  const shown = ovQuery ? devs.filter((d) => d.online && d.radios.some((r) => r.clients.some((c) => macMatch(c.mac)))) : devs;
  $("#aps").innerHTML = shown.map(renderAp).join("") ||
    (ovQuery ? "" : `<p class="muted">No APs yet: add them on Network &gt; Devices.</p>`);
}

let lastStatus = null;

// find a client by MAC
const macKey = (s) => String(s || "").toLowerCase().replace(/[^0-9a-f]/g, "");
let ovQuery = "";       // normalised search ("" = not searching)
let ovHist = null;      // recent moves of the searched client(s), from the history
const macMatch = (mac) => ovQuery && macKey(mac).includes(ovQuery);

// one entry per device: while it moves, the old AP still lists it for a few seconds; the
// strongest one counts (as in the tree), the others are in "alsoOn"
function findClients(st) {
  const byMac = new Map();
  for (const d of st.devices || []) {
    if (!d.online) continue;
    for (const r of d.radios || []) {
      for (const c of r.clients) {
        if (!macMatch(c.mac)) continue;
        const e = { ...c, ap: d.name, host: d.host, ssid: r.ssid, band: r.band, channel: r.channel, alsoOn: [] };
        const prev = byMac.get(c.mac);
        if (!prev) byMac.set(c.mac, e);
        else if ((c.signal ?? -999) > (prev.signal ?? -999)) {
          byMac.set(c.mac, { ...e, alsoOn: [...prev.alsoOn, prev.ap].filter((n) => n !== d.name) });
        } else if (prev.ap !== d.name && !prev.alsoOn.includes(d.name)) prev.alsoOn.push(d.name);
      }
    }
  }
  return [...byMac.values()].sort((a, b) => a.mac.localeCompare(b.mac));
}

function renderFound(st) {
  const box = $("#ov-found");
  if (!ovQuery) { box.innerHTML = ""; $("#ov-mac-note").textContent = ""; return; }
  const found = findClients(st);
  const moves = (ovHist && ovHist.q === ovQuery) ? ovHist.data : null;
  $("#ov-mac-note").textContent = found.length ? `connected now: ${found.length}` : "not connected to any AP right now";
  const cards = found.map((c) => {
    const mine = moves ? moves.moves.filter((m) => m.type === "move" && m.mac === c.mac) : [];
    const usteer = mine.filter((m) => m.trigger === "usteer").length;
    const ft = mine.filter((m) => m.method === "ft").length;
    return `<div class="card found">
      <div class="card-head"><span class="dot on"></span><h3 class="mac">${esc(c.mac)}</h3>
        <span class="muted">on <b>${esc(c.ap)}</b> (${esc(c.host)})${c.alsoOn.length ? ` · also seen on ${esc(c.alsoOn.join(", "))} (moving)` : ""}</span></div>
      <div class="found-grid">
        <div><span>Network</span><b>${esc(c.ssid)}</b></div>
        <div><span>Band / channel</span><b><span class="pill ${BAND_CLASS[c.band]}">${esc(c.band)}</span> ch ${esc(c.channel ?? "?")}</b></div>
        <div><span>Moves, last 24 h</span><b>${moves ? `${mine.length} <span class="muted small">(${usteer} by usteer, ${ft} with 802.11r)</span>` : "…"}</b></div>
      </div>
      ${clientDetails(c)}
      ${mine.length ? `<div class="small muted">Recent: ${mine.slice(0, 5).map((m) =>
        `${fmtTime(m.ts)} ${esc(m.from.name)} ${esc(BAND_SHORT[m.from.band] || "")} → ${esc(m.to.name)} ${esc(BAND_SHORT[m.to.band] || "")}`).join(" · ")}</div>` : ""}
      <button class="linkish small" data-hist="${esc(c.mac)}">show all its moves in History →</button>
    </div>`;
  }).join("");
  let gone = "";
  if (!found.length && moves && moves.moves.length) {
    const last = moves.moves.find((m) => m.type === "move");
    if (last) gone = `<p class="muted">Last seen moving to <b>${esc(last.to.name)}</b> (${esc(last.to.band)}) at ${fmtTime(last.ts)}.
      <button class="linkish" data-hist="${esc(last.mac)}">History →</button></p>`;
  }
  box.innerHTML = cards || gone;
}

let ovTimer;
$("#ov-mac").addEventListener("input", () => {
  clearTimeout(ovTimer);
  ovTimer = setTimeout(() => {
    const q = macKey($("#ov-mac").value);
    ovQuery = q.length >= 2 ? q : "";
    ovHist = null;
    if (lastStatus) renderStatus(lastStatus);
    if (ovQuery) loadOvHistory();
  }, 200);
});
async function loadOvHistory() {
  if (!can("history")) return;   // the moves part of the search card needs it
  const q = ovQuery;
  try {
    const data = await api("GET", `/api/history?${new URLSearchParams({ hours: 24, mac: q })}`);
    if (q === ovQuery) { ovHist = { q, data }; if (lastStatus) renderStatus(lastStatus); }
  } catch (e) { /* history is optional here */ }
}
setInterval(() => { if (ovQuery) loadOvHistory(); }, 30000);
$("#ov-found").addEventListener("click", (ev) => {
  const b = ev.target.closest("[data-hist]");
  if (!b) return;
  $("#hist-mac").value = b.dataset.hist;
  saveHistFilters();
  showTab("history");
});
const apTab = {};  // AP name -> selected SSID ("" = all), kept across refreshes
const BAND_SHORT = { "2.4 GHz": "2.4G", "5 GHz": "5G", "6 GHz": "6G", unknown: "?" };
const bandOrder = (r) => BANDS.indexOf(r.band);
const clientCount = (radios) => radios.reduce((n, r) => n + r.clients.length, 0);

// usteer should run on every AP when a wifi network uses it (network.json)
function usteerWanted() {
  return !!(saved && saved["wifi-networks"].some((w) => w.usteer === true));
}
const EXIT_TEXT = { 139: "it crashed (segmentation fault)", 134: "it crashed (abort)", 137: "it was killed" };
function usteerWarning(d) {
  const u = d.usteer;
  if (!u || !usteerWanted() || u.running) return "";
  let why;
  if (!u.installed) why = "usteer is not installed on this AP";
  else if (u.exit_code) why = `usteer is not running: ${EXIT_TEXT[u.exit_code] || `it stopped with exit code ${u.exit_code}`}`;
  else if (!u.enabled) why = "usteer is not running and is disabled at boot";
  else why = "usteer is not running";
  return `<div class="ap-warn" title="No band steering or roaming help on this AP, and devices aren't asked for 802.11k signal reports. Restart it on the AP: /etc/init.d/usteer restart, or Apply &quot;usteer&quot;.">⚠ ${esc(why)}</div>`;
}

// the AP's /etc/ap-setup marker: "build c2637dfc894c" (the full ids on hover)
function buildTag(s) {
  if (s.build_id) {
    return `<span class="build-tag" title="${esc(`build ${s.build_id}\nsetup ${s.setup_id || "?"}\n(from the AP's /etc/ap-setup)`)}">build <code>${esc(s.build_id.slice(0, 12))}</code></span>`;
  }
  return `<span class="build-tag muted" title="no build marker in the AP's /etc/ap-setup: not flashed with an image built here">no build marker</span>`;
}

function renderAp(d) {
  const head = `<div class="card-head"><span class="dot ${d.online ? "on" : ""}"></span>
    <h3>${esc(d.name)}</h3><span class="muted">${esc(d.host)}</span>
    ${d.slow ? `<span class="slow-tag" title="it hasn't answered for ${d.slow} s (busy, e.g. restarting its wifi during an apply): this is its last reading">no answer for ${d.slow} s</span>` : ""}
    ${d.online ? `<span class="count">${clientCount(d.radios)} clients</span>` : ""}</div>`;
  if (!d.online) {
    if (d.reflashing) {
      return `<div class="card offline">${head}<div class="warn-text small" title="it comes back with a new SSH host key, which is accepted once">
        reflashing: back in a few minutes (then use Apply changes)</div></div>`;
    }
    return `<div class="card offline">${head}<div class="error" title="${esc(d.error_detail || d.error || "")}">offline: ${esc(d.error)}</div></div>`;
  }
  const meta = `<div class="meta">${esc(d.model || "unknown model")} · up ${fmtDur(d.uptime)} · ${buildTag(d)}</div>${usteerWarning(d)}`;
  if (!d.radios.length) return `<div class="card">${head}${meta}<p class="empty">No active wifi interfaces</p></div>`;

  // one tab per SSID (both bands together), plus "All"
  const bySsid = new Map();
  for (const r of d.radios) {
    if (!bySsid.has(r.ssid)) bySsid.set(r.ssid, []);
    bySsid.get(r.ssid).push(r);
  }
  let sel = ovQuery ? "" : (apTab[d.name] ?? "");   // searching: all SSIDs
  if (sel && !bySsid.has(sel)) sel = "";
  const tabs = [["", "All", d.radios], ...[...bySsid.keys()].sort().map((s) => [s, s, bySsid.get(s)])]
    .map(([value, label, radios]) => `<button class="ssid-tab${value === sel ? " active" : ""}"
        data-ap="${esc(d.name)}" data-ssid="${esc(value)}">${esc(label)}<span class="n">${clientCount(radios)}</span></button>`)
    .join("");

  const radios = [...(sel ? bySsid.get(sel) : d.radios)].sort((a, b) => bandOrder(a) - bandOrder(b));
  const channels = sel ? `<div class="radios">${radios.map((r) =>
      `<span><span class="pill ${BAND_CLASS[r.band] || "unknown"}">${esc(r.band)}</span> ch ${esc(r.channel ?? "?")} · ${r.clients.length}</span>`).join("")}</div>` : "";

  const clients = radios.flatMap((r) => r.clients.map((c) => ({ ...c, ssid: r.ssid, band: r.band, host: d.host, ap: d.name })))
    .filter((c) => !ovQuery || macMatch(c.mac))
    .sort((a, b) => (b.signal ?? -999) - (a.signal ?? -999));
  const cols = sel ? 9 : 10;
  const rows = clients.map((c) => {
    const key = `${d.name}|${c.mac}`;
    const open = openClients.has(key);
    return `<tr class="client-row${open ? " open" : ""}" data-open="${esc(key)}" title="click for details">
      <td class="mac"><button class="linkish mac" data-find="${esc(c.mac)}" title="find this client">${esc(c.mac)}</button></td>
      ${sel ? "" : `<td class="c-ssid">${esc(c.ssid)}</td>`}
      <td class="c-band"><span class="pill band-pill ${BAND_CLASS[c.band] || "unknown"}">${BAND_SHORT[c.band] || "?"}</span></td>
      <td class="c-gen">${wifiGenIcon(c)}</td>
      <td class="c-sig">${signal(c.signal, c)}${clientSignal(c)}</td>
      <td class="c-stat" data-label="Speed now ↓/↑">${fmtBps(c.tx_bps)} / ${fmtBps(c.rx_bps)}</td>
      <td class="c-stat" data-label="Link ↓/↑">${fmtRate(c.tx_rate)} / ${fmtRate(c.rx_rate)}</td>
      <td class="c-stat" data-label="Data ↓/↑">${fmtBytes(c.tx_bytes)} / ${fmtBytes(c.rx_bytes)}</td>
      <td class="c-stat" data-label="Connected">${fmtDur(c.connected_s)}</td>
      <td class="c-more muted">${open ? "▴" : "▾"}</td></tr>
      ${open ? `<tr class="client-details"><td colspan="${cols}">${clientDetails(c)}</td></tr>` : ""}`;
  }).join("");
  const table = clients.length ? `<div class="clients-wrap"><table class="clients"><thead><tr>
      <th>MAC</th>${sel ? "" : "<th>SSID</th>"}<th>Band</th><th title="the client's Wi-Fi generation (what it supports)">Generation</th><th title="first: how the AP hears the device (upload). With the device icon: what the device reports hearing (802.11k, download), when it supports it">Signal</th>
      <th title="actual traffic right now (↓ to the client, ↑ from it)">Speed now ↓/↑</th>
      <th title="the speed the radio link runs at (↓ to the client, ↑ from it)">Link ↓/↑</th>
      <th>Data ↓/↑</th><th>Connected</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>`
    : `<p class="empty">No clients</p>`;

  return `<div class="card">${head}${meta}<div class="ssid-tabs">${tabs}</div>${channels}${table}</div>`;
}

const openClients = new Set();   // "AP|mac" rows showing details (kept across updates)
$("#aps").addEventListener("click", (ev) => {
  const row = ev.target.closest("[data-open]");
  if (row && !ev.target.closest("[data-find]")) {
    const k = row.dataset.open;
    openClients.has(k) ? openClients.delete(k) : openClients.add(k);
    if (lastStatus) renderStatus(lastStatus);
    return;
  }
  const find = ev.target.closest("[data-find]");
  if (find) {
    const box = $("#ov-mac");
    box.value = macKey(box.value) === macKey(find.dataset.find) ? "" : find.dataset.find;  // click again to clear
    box.dispatchEvent(new Event("input"));
    return;
  }
  const tab = ev.target.closest(".ssid-tab");
  if (!tab || !lastStatus) return;
  apTab[tab.dataset.ap] = tab.dataset.ssid;
  renderStatus(lastStatus);
});

async function loadStatus() {
  if (!canStatus()) return;
  try { renderStatus(await api("GET", "/api/status")); } catch (e) { /* server restarting */ }
}

// how often the overview updates: the "every …" select (remembered in this browser)
let statusTimer = null;
try {
  const every = localStorage.getItem("ovEvery");
  if (every && [...$("#ov-every").options].some((o) => o.value === every)) $("#ov-every").value = every;
} catch (e) { /* default */ }
function scheduleStatus() {
  clearTimeout(statusTimer);
  const ms = Number($("#ov-every").value);
  if (!ms) return;  // paused
  statusTimer = setTimeout(async () => {
    // only while the page is visible: a background tab doesn't need updates
    if (!document.hidden) await loadStatus();
    scheduleStatus();
  }, ms);
}
$("#ov-every").addEventListener("change", (ev) => {
  try { localStorage.setItem("ovEvery", ev.target.value); } catch (e) { /* ignore */ }
  loadStatus();
  scheduleStatus();
});
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && Number($("#ov-every").value)) { loadStatus(); scheduleStatus(); }
});
$("#refresh").onclick = async (ev) => {
  ev.target.disabled = true;
  try { renderStatus(await api("POST", "/api/status/refresh")); }
  catch (e) { toast(e.message, true); }
  ev.target.disabled = false;
};
