// SPDX-License-Identifier: AGPL-3.0-only
// The page's script: Overview > History: client moves.

"use strict";

const KIND = { ap: "AP change", band: "band change", ssid: "network change" };
const fmtTime = (ts) => {
  const d = new Date(ts * 1000);
  const today = new Date().toDateString() === d.toDateString();
  return today ? d.toLocaleTimeString() : d.toLocaleString();
};
const where = (p) => (p ? `${esc(p.name)} <span class="pill ${BAND_CLASS[p.band] || "unknown"}">${esc(p.band)}</span>` : "–");

// filters are remembered in this browser (best effort)
const HIST_FILTERS = ["#hist-hours", "#hist-by", "#hist-mac"];
try {
  const saved = JSON.parse(localStorage.getItem("histFilters") || "{}");
  for (const id of HIST_FILTERS) if (saved[id] != null) $(id).value = saved[id];
} catch (e) { /* storage blocked: defaults */ }
function saveHistFilters() {
  try { localStorage.setItem("histFilters", JSON.stringify(Object.fromEntries(HIST_FILTERS.map((id) => [id, $(id).value])))); }
  catch (e) { /* ignore */ }
}

function matchBy(m, by) {
  if (by === "usteer") return m.type === "move" && m.trigger === "usteer";
  if (by === "client") return m.type === "move" && m.trigger === "client";
  if (by === "ignored") return m.type === "request";
  return true;
}

// Live updates: the first load (or a filter change) gets the whole period;
// after that only what happened since the last update is fetched and added.
// how often live mode asks for new moves: the "every …" select (remembered)
const liveMs = () => Number($("#hist-every").value) || 3000;
const FULL_EVERY_MS = 5 * 60000;   // full reload now and then (old moves drop out of the period)
const OVERLAP_S = 30;              // ask a bit back: some entries (usteer requests a client
                                   // ignored) only appear ~15 s after their time
let hist = null;                   // {sig, moves, keys, summary, clients, trackers, now, fullAt, drawn}
let histTimer = null;
let histSeq = 0;

try {
  $("#hist-live").checked = localStorage.getItem("histLive") !== "0";
  const every = localStorage.getItem("histEvery");
  if (every && [...$("#hist-every").options].some((o) => o.value === every)) $("#hist-every").value = every;
} catch (e) { /* defaults */ }
$("#hist-every").disabled = !$("#hist-live").checked;

function histParams() {
  return { hours: $("#hist-hours").value, mac: $("#hist-mac").value.trim(), by: $("#hist-by").value };
}

function addToCounts(m) {
  const s = hist.summary;
  if (m.type !== "move") { s.ignored++; return; }
  s.moves++;
  s[m.trigger === "usteer" ? "usteer" : "client"]++;
  s[m.method === "ft" ? "ft" : "full"]++;
  if (m.kind === "ap" || m.kind === "band") s[m.kind]++;
  const c = hist.clients.get(m.mac) || { mac: m.mac, moves: 0, usteer: 0, ft: 0, last: 0 };
  c.moves++;
  c.usteer += m.trigger === "usteer" ? 1 : 0;
  c.ft += m.method === "ft" ? 1 : 0;
  c.last = Math.max(c.last, m.ts);
  hist.clients.set(m.mac, c);
}

async function loadHistory(full = false) {
  clearTimeout(histTimer);
  if (!$("#tab-history").classList.contains("active")) return;
  const params = histParams();
  const sig = JSON.stringify(params);
  const seq = ++histSeq;
  try {
    let added = new Set();
    if (full || !hist || hist.sig !== sig || Date.now() - hist.fullAt > FULL_EVERY_MS) {
      const data = await api("GET", `/api/history?${new URLSearchParams(params)}`);
      if (seq !== histSeq) return;  // an answer for older filters
      hist = { sig, moves: data.moves, keys: new Set(data.moves.map((m) => m.key)), summary: { ...data.summary },
        clients: new Map(data.clients.map((c) => [c.mac, c])), trackers: data.trackers, now: data.now, fullAt: Date.now() };
    } else {
      const q = new URLSearchParams({ ...params, since: String(hist.now - OVERLAP_S) });
      const data = await api("GET", `/api/history?${q}`);
      if (seq !== histSeq) return;
      for (const m of data.moves) {
        if (hist.keys.has(m.key)) continue;
        hist.keys.add(m.key);
        added.add(m.key);
        addToCounts(m);
        hist.moves.push(m);
      }
      const cutoff = data.now - Number(params.hours) * 3600;
      hist.moves = hist.moves.filter((m) => m.ts >= cutoff).sort((a, b) => b.ts - a.ts).slice(0, 1000);
      hist.now = data.now;
      hist.trackers = data.trackers;
    }
    // redrawn only when something changed: a check that found nothing leaves the tables
    // (and a MAC about to be clicked) alone
    const drawn = JSON.stringify([hist.fullAt, hist.moves.length, hist.moves[0]?.key, hist.moves.at(-1)?.key,
      hist.trackers.map((tr) => [tr.name, tr.connected])]);
    if (drawn !== hist.drawn) {
      hist.drawn = drawn;
      renderHistory({ summary: hist.summary, trackers: hist.trackers, moves: hist.moves,
        clients: [...hist.clients.values()].sort((a, b) => b.moves - a.moves) }, added);
    }
    $("#hist-updated").textContent = `updated ${new Date().toLocaleTimeString()}` +
      (added.size ? ` · ${added.size} new` : "");
  } catch (e) {
    $("#hist-updated").textContent = `could not update: ${e.message}`;
  } finally {
    if (seq === histSeq && $("#hist-live").checked) histTimer = setTimeout(loadHistory, liveMs());
  }
}

$("#hist-live").addEventListener("change", (ev) => {
  try { localStorage.setItem("histLive", ev.target.checked ? "1" : "0"); } catch (e) { /* ignore */ }
  $("#hist-every").disabled = !ev.target.checked;
  if (ev.target.checked) loadHistory(); else clearTimeout(histTimer);
});
$("#hist-every").addEventListener("change", (ev) => {
  try { localStorage.setItem("histEvery", ev.target.value); } catch (e) { /* ignore */ }
  if ($("#hist-live").checked) loadHistory();  // check now, then at the new pace
});
$("#hist-reload").onclick = () => loadHistory(true);

function renderHistory(h, fresh = new Set()) {
  const s = h.summary;
  const tile = (n, label) => `<div class="tile"><b>${n}</b><span>${label}</span></div>`;
  $("#hist-summary").innerHTML = tile(s.moves, "moves") + tile(s.ap, "to another AP") + tile(s.band, "to another band") +
    tile(s.usteer, "started by usteer") + tile(s.ft, "with 802.11r") + tile(s.ignored, "usteer requests not followed");
  const live = h.trackers.filter((t) => t.connected).length;
  const down = h.trackers.filter((t) => !t.connected).map((t) => t.name);
  $("#hist-trackers").textContent = h.trackers.length
    ? `recording from ${live} of ${h.trackers.length} APs` + (down.length ? ` (not: ${down.join(", ")})` : "") : "";
  // filter here too, so the table always matches the select
  const by = $("#hist-by").value;
  const mac = macKey($("#hist-mac").value);
  const rows = h.moves.filter((m) => matchBy(m, by) && (!mac || macKey(m.mac).includes(mac)));
  $("#hist-table tbody").innerHTML = rows.length ? rows.map((m) => {
    const mac = `<button class="linkish mac" data-mac="${esc(m.mac)}" title="show only this client">${esc(m.mac)}</button>`;
    const isNew = fresh.has(m.key) ? " new" : "";
    const move = `${where(m.from)} → ${where(m.to)}<br><span class="muted small">${m.type === "request" ? "usteer request" : esc(KIND[m.kind] || m.kind)}</span>`;
    if (m.type === "request") {
      return `<tr class="req${isNew}"><td>${fmtTime(m.ts)}</td><td>${mac}</td><td>${move}</td>
        <td><span class="tag usteer">usteer</span></td><td><span class="tag bad">${esc(m.result)}</span></td></tr>`;
    }
    const by = m.trigger === "usteer"
      ? `<span class="tag usteer">usteer</span>${m.followed === false ? ' <span class="muted small">(went elsewhere)</span>' : ""}`
      : `<span class="tag">client</span>`;
    const how = m.method === "ft" ? `<span class="tag ft">802.11r</span>`
      : `<span class="tag">full reconnect</span>${m.gap ? ` <span class="muted small">${m.gap}s offline</span>` : ""}`;
    return `<tr class="${isNew.trim()}"><td>${fmtTime(m.ts)}</td><td>${mac}</td><td>${move}</td><td>${by}</td><td>${how}</td></tr>`;
  }).join("") : `<tr><td colspan="5" class="muted">No moves in this period${h.trackers.length ? "" : " (recording not started yet)"}.</td></tr>`;
  $("#hist-clients tbody").innerHTML = h.clients.length ? h.clients.map((c) => `<tr>
    <td><button class="linkish mac" data-mac="${esc(c.mac)}">${esc(c.mac)}</button></td>
    <td>${c.moves}</td><td>${c.usteer}</td><td>${c.ft}</td><td>${fmtTime(c.last)}</td></tr>`).join("")
    : `<tr><td colspan="5" class="muted">–</td></tr>`;
}

["#hist-hours", "#hist-by"].forEach((id) => $(id).addEventListener("change", () => { saveHistFilters(); loadHistory(); }));
let macTimer;
$("#hist-mac").addEventListener("input", () => { saveHistFilters(); clearTimeout(macTimer); macTimer = setTimeout(loadHistory, 300); });
$("#tab-history").addEventListener("click", (ev) => {
  const b = ev.target.closest("[data-mac]");
  if (!b) return;
  $("#hist-mac").value = $("#hist-mac").value === b.dataset.mac ? "" : b.dataset.mac;
  saveHistFilters();
  loadHistory();
});
