// SPDX-License-Identifier: AGPL-3.0-only
// The page's script: the Channels tab: radios and the channel planner.

"use strict";

const RADIO_BANDS = [["2_4G", "2.4 GHz"], ["5G", "5 GHz"], ["6G", "6 GHz"]];

// what each AP's radios can do, from /api/radios: {name: {caps: {band: ...}} | {error}}
let radioCaps = null;
let countries = [];

async function loadRadioCaps(refresh = false) {
  if (!can("channels")) return;
  $("#caps-status").textContent = "reading the radios…";
  try {
    const r = await api("GET", `/api/radios${refresh ? "?refresh=1" : ""}`);
    radioCaps = r.devices;
    countries = r.countries || [];
    const off = Object.entries(radioCaps).filter(([, v]) => !v.caps).map(([n]) => n);
    $("#caps-status").textContent = off.length ? `not read (offline?): ${off.join(", ")}` : "";
  } catch (e) {
    $("#caps-status").textContent = `could not read the radios: ${e.message}`;
  }
  renderRadios();
}
$("#caps-refresh").onclick = () => loadRadioCaps(true);

function capsFor(name, band) {
  const c = radioCaps && radioCaps[name];
  if (!c || !c.caps) return undefined;      // unknown (not read / offline)
  return c.caps[band] || null;              // null = this AP has no such radio
}

function validChannels(caps, width) {
  const w = Number(width || (caps.current && caps.current.width) || 20);
  const ok = caps.widths.filter((x) => x <= w);
  const use = ok.length ? Math.max(...ok) : caps.widths[0];
  return { width: use, list: caps.valid[String(use)] || caps.allowed };
}

// most power allowed for these settings: depends on the channel (country
// limit for that part of the band, and the hardware's limit)
function maxPower(caps, r) {
  const { width } = validChannels(caps, r.width);
  const table = (caps.power || {})[String(width)] || {};
  let ch = r.channel;
  if (!ch) ch = caps.current && caps.current.channel;      // as is: the channel it is on
  if (ch && ch !== "auto" && table[String(ch)] != null) return { max: table[String(ch)], channel: ch };
  const all = Object.values(table).filter((v) => v != null);
  return { max: all.length ? Math.max(...all) : caps.max_txpower, channel: null };
}

// problems with one AP band's settings (empty = fine or can't tell)
function radioRowProblems(d, band, label) {
  const r = (d.radios || {})[band];
  const caps = capsFor(d.name, band);
  if (!r || caps === undefined) return [];
  if (caps === null) return [`${label} settings, but this AP has no ${label} radio`];
  const out = [];
  if (r.width && !caps.widths.includes(Number(r.width))) {
    out.push(`width ${r.width} MHz not supported (max ${Math.max(...caps.widths)} MHz)`);
  }
  if (r.channel && r.channel !== "auto") {
    const { width, list } = validChannels(caps, r.width);
    if (!list.includes(Number(r.channel))) out.push(`channel ${r.channel} can't be used at ${width} MHz`);
  }
  const { max, channel } = maxPower(caps, r);
  if (r.txpower && max != null && Number(r.txpower) > max) {
    out.push(`power ${r.txpower} dBm is above the maximum ${max} dBm${channel ? ` on channel ${channel}` : ""}`);
  }
  return out;
}

function radioProblems() {
  const out = [];
  const c = draft["wireless-country"];
  if (c && countries.length && !countries.some(([code]) => code === c)) out.push(`wireless country ${c} is not known to OpenWrt`);
  for (const d of draft["access-points"]) {
    for (const [band, label] of RADIO_BANDS) {
      for (const p of radioRowProblems(d, band, label)) out.push(`${d.name} ${label}: ${p}`);
    }
  }
  return out;
}

function renderCountry() {
  const cur = draft["wireless-country"] || "";
  const list = countries.length ? countries : (cur ? [[cur, ""]] : []);
  const opts = [["", "– not set (leave as is)"], ...list.map(([c, n]) => [c, n ? `${c} – ${n}` : c])];
  if (cur && !list.some(([c]) => c === cur)) opts.push([cur, `${cur} (unknown)`]);
  $("#ch-country").innerHTML = options(opts, cur);
}

// the Power cell: a list, not a number to type. "auto": no power set, the radio picks
// (shown with what it runs at, or will: the most allowed); "max": the most allowed on its
// channel, worked out when it's applied; or a number of dBm, up to that limit.
// caps null: the AP couldn't be read (no limits known: 0 to 30 dBm)
const TXPOWER_UNKNOWN_MAX = 30;
function txpowerSelect(at, r, caps, bad) {
  const value = r.txpower === "" ? "auto" : String(r.txpower ?? "");   // "": auto, from before it had a name
  let max = null, channel = null, autoNow = null;
  if (caps) {
    ({ max, channel } = maxPower(caps, r));
    const cur = caps.current || {};
    // on auto now (and on the channel picked): what it really runs at; otherwise the most allowed
    const sameChannel = !r.channel || r.channel === "auto" || String(r.channel) === String(cur.channel);
    autoNow = cur.txpower_auto && cur.txpower != null && sameChannel ? cur.txpower : max;
  }
  const dbm = (x) => (x != null ? ` (${x} dBm)` : "");
  const where = max != null ? (channel ? ` on channel ${channel}` : " (depends on the channel)") : "";
  const top = max ?? TXPOWER_UNKNOWN_MAX;
  const opts = [["", "– as is"], ["auto", `auto${dbm(autoNow)}`], ["max", `max${dbm(max)}`],
    ...Array.from({ length: top + 1 }, (_, i) => [String(i), `${i} dBm`])];
  if (value && !opts.some(([v]) => v === value)) {
    opts.push([value, /^\d+$/.test(value) && max != null ? `${value} dBm (above the max ${max})` : `${value} (custom)`]);
  }
  const title = `the transmit power. auto: the radio picks (the most allowed); max: the most allowed${where}, ` +
    "set when it's applied; or a fixed power" + (max != null ? `. Most allowed${where}: ${max} dBm` : "");
  return `<select ${at} data-f="txpower" class="txpower${bad ? " bad" : ""}" title="${esc(title)}">${options(opts, value)}</select>`;
}

// 6 GHz only when some AP has a 6 GHz radio (or 6 GHz settings, to fix): most have none
const has6g = () => draft["access-points"].some((d) => (d.radios && d.radios["6G"]) || capsFor(d.name, "6G"));
const radioBands = () => RADIO_BANDS.filter(([b]) => b !== "6G" || has6g());
// an AP's rows: no 6 GHz row for one known to have no 6 GHz radio (and no 6 GHz settings)
const radioRowBands = (d) => radioBands().filter(([b]) => b !== "6G" || capsFor(d.name, b) !== null || (d.radios && d.radios[b]));

function renderRadios() {
  if (!draft) return;   // config not loaded yet
  renderCountry();
  $("#radio-table tbody").innerHTML = draft["access-points"].map((d, i) => radioRowBands(d).map(([b, label], j) => {
    const r = (d.radios || {})[b] || {};
    const caps = capsFor(d.name, b);
    const at = `data-i="${i}" data-band="${b}"`;
    const head = `<tr${j === 0 ? ' class="first"' : ""}>
      <td>${j === 0 ? `<label class="ap-tick" title="tick it for Set several at once"><input type="checkbox" data-rsel="${esc(d.name)}"${
        radioSel.has(d.name) ? " checked" : ""}> <b>${esc(d.name)}</b></label>` : ""}</td>
      <td><span class="pill ${BAND_CLASS[label] || "unknown"}">${label}</span></td>`;
    if (caps === null) {
      const bad = Object.keys(r).length;
      return `${head}<td class="muted" colspan="3">no ${label} radio</td>
        <td class="chk">${bad ? `has settings for a radio it doesn't have <button class="icon" data-clear="${i}" data-band="${b}">clear</button>` : ""}</td></tr>`;
    }
    const probs = radioRowProblems(d, b, label);
    const has = (word) => probs.some((p) => p.startsWith(word));
    let chCell, wCell, now = "–", pCell;
    if (caps) {
      const cur = caps.current || {};
      now = `ch ${cur.channel ?? "?"} · ${cur.width ?? "?"} MHz · ${cur.txpower ?? "?"} dBm`;
      const { width, list } = validChannels(caps, r.width);
      const pw = (caps.power || {})[String(width)] || {};
      const radarSeen = caps.radar_seen || [];
      const chOpts = [["", "– as is"], ["auto", "auto"], ...list.map((c) => {
        const notes = [];
        if (radarSeen.includes(c)) notes.push("⚠ radar detected here");
        else if (caps.weather.includes(c)) notes.push("weather radar, 10 min wait");
        else if (caps.dfs.includes(c)) notes.push("radar, 1 min wait");
        if (pw[String(c)] != null) notes.push(`max ${pw[String(c)]} dBm`);
        return [String(c), notes.length ? `${c} (${notes.join(", ")})` : String(c)];
      })];
      if (r.channel && !chOpts.some(([v]) => v === String(r.channel))) chOpts.push([String(r.channel), `${r.channel} (not valid at ${width} MHz)`]);
      chCell = `<select ${at} data-f="channel" class="${has("channel") ? "bad" : ""}">${options(chOpts, r.channel ?? "")}</select>`;
      const wOpts = [["", "– as is"], ...caps.widths.map((w) => [String(w), `${w} MHz`])];
      if (r.width && !caps.widths.includes(Number(r.width))) wOpts.push([String(r.width), `${r.width} MHz (not supported)`]);
      wCell = `<select ${at} data-f="width" class="${has("width") ? "bad" : ""}">${options(wOpts, r.width ?? "")}</select>`;
      pCell = txpowerSelect(at, r, caps, has("power"));
    } else {
      chCell = `<input type="text" ${at} data-f="channel" value="${esc(r.channel ?? "")}" placeholder="as is" title="number or auto">`;
      wCell = `<select ${at} data-f="width">${options([["", "– as is"], ["20", "20 MHz"], ["40", "40 MHz"], ["80", "80 MHz"],
        ["160", "160 MHz"], ["320", "320 MHz"]], r.width ?? "")}</select>`;
      pCell = txpowerSelect(at, r, null, false);
      now = radioCaps ? "AP not reachable, can't check" : "reading…";
    }
    const chk = !caps ? "" : probs.length ? probs.map(esc).join("<br>") : Object.keys(r).length ? "✓ fits the radio" : "";
    return `${head}<td>${chCell}</td><td>${wCell}</td><td>${pCell}</td>
      <td class="now"><span class="muted small">${esc(now)}</span>${chk ? `<div class="chk${probs.length ? "" : " ok"}">${chk}</div>` : ""}</td></tr>`;
  }).join("")).join("");
  const probs = radioProblems();
  $("#radio-problems").textContent = probs.length ? `Fix before saving: ${probs.join(" · ")}` : "";
  const names = draft["access-points"].map((d) => d.name);
  $("#radio-sel-all").checked = names.length > 0 && names.every((n) => radioSel.has(n));
  $("#radio-sel-all").indeterminate = !$("#radio-sel-all").checked && names.some((n) => radioSel.has(n));
  renderBulk();
}

// Set several at once: the ticked APs, one band, only the fields picked ("" = no change).
// Offered: what every ticked AP that has the band can use (channels at the width, power up to the lowest max)
const radioSel = new Set();   // AP names ticked
const BULK_KEEP = "";         // no change
const BULK_CLEAR = "-";       // back to "as is"
const GENERIC_CHANNELS = {   // when no ticked AP could be read: the usual ones (each row checks them once read)
  "2_4G": [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13],
  "5G": [36, 40, 44, 48, 52, 56, 60, 64, 100, 104, 108, 112, 116, 120, 124, 128, 132, 136, 140, 144, 149, 153, 157, 161, 165],
  "6G": Array.from({ length: 59 }, (_, k) => 1 + 4 * k),
};
const bulkAps = () => draft["access-points"].filter((d) => radioSel.has(d.name));

function bulkChoices(band, width, channel) {
  const aps = bulkAps();
  const known = aps.map((d) => capsFor(d.name, band)).filter(Boolean);   // read, with that radio
  const inter = (lists) => lists.reduce((a, l) => a.filter((x) => l.includes(x)));
  const widths = known.length ? inter(known.map((c) => c.widths)) : [20, 40, 80, 160, 320].filter((w) => band !== "2_4G" || w <= 40);
  // each AP's width: the one picked here, else its own setting, else what it runs at
  const chans = known.length ? inter(aps.filter((d) => capsFor(d.name, band)).map((d) => {
    const caps = capsFor(d.name, band), r = (d.radios || {})[band] || {};
    return validChannels(caps, width && width !== BULK_CLEAR ? width : r.width).list;
  })) : GENERIC_CHANNELS[band];
  const dfs = new Set(known.flatMap((c) => c.dfs)), weather = new Set(known.flatMap((c) => c.weather));
  const maxes = aps.filter((d) => capsFor(d.name, band)).map((d) => {
    const caps = capsFor(d.name, band), r = (d.radios || {})[band] || {};
    const ch = channel && ![BULK_CLEAR, "auto"].includes(channel) ? channel : r.channel;
    return maxPower(caps, { ...r, channel: ch, width: width && width !== BULK_CLEAR ? width : r.width }).max;
  }).filter((m) => m != null);
  return { aps, known, widths, chans, dfs, weather, maxPower: maxes.length ? Math.min(...maxes) : null };
}

function renderBulk() {
  if (!draft) return;
  const bands = radioBands();
  const band = bands.some(([b]) => b === $("#bulk-band").value) ? $("#bulk-band").value : bands[0][0];
  $("#bulk-band").innerHTML = options(bands, band);
  const keep = (id) => $(id).value;
  const [w0, c0, p0] = [keep("#bulk-width"), keep("#bulk-channel"), keep("#bulk-power")];
  const c = bulkChoices(band, w0, c0);
  const wOpts = [[BULK_KEEP, "no change"], [BULK_CLEAR, "– as is"], ...c.widths.map((w) => [String(w), `${w} MHz`])];
  const cOpts = [[BULK_KEEP, "no change"], [BULK_CLEAR, "– as is"], ["auto", "auto"], ...c.chans.map((x) => {
    const note = c.weather.has(x) ? " (weather radar, 10 min wait)" : c.dfs.has(x) ? " (radar, 1 min wait)" : "";
    return [String(x), `${x}${note}`];
  })];
  const top = c.maxPower ?? TXPOWER_UNKNOWN_MAX;
  const pOpts = [[BULK_KEEP, "no change"], [BULK_CLEAR, "– as is"], ["auto", "auto"], ["max", "max"],
    ...Array.from({ length: top + 1 }, (_, k) => [String(k), `${k} dBm`])];
  // a value picked before that the new choices don't have goes back to "no change"
  const pick = (opts, v) => (opts.some(([x]) => x === v) ? v : BULK_KEEP);
  $("#bulk-width").innerHTML = options(wOpts, pick(wOpts, w0));
  $("#bulk-channel").innerHTML = options(cOpts, pick(cOpts, c0));
  $("#bulk-power").innerHTML = options(pOpts, pick(pOpts, p0));
  const label = (RADIO_BANDS.find(([b]) => b === band) || [, band])[1];
  const without = c.aps.filter((d) => capsFor(d.name, band) === null).map((d) => d.name);
  const unread = c.aps.filter((d) => capsFor(d.name, band) === undefined).map((d) => d.name);
  const all = draft["access-points"].length > 0 && draft["access-points"].every((d) => radioSel.has(d.name));
  $("#bulk-all").textContent = all ? "No APs" : "All APs";
  $("#bulk-who").textContent = !c.aps.length ? "tick the APs in the list below, or All APs"
    : `${c.aps.length} AP${c.aps.length > 1 ? "s" : ""}: ${c.aps.map((d) => d.name).join(", ")}` +
      (without.length ? ` · no ${label} radio, skipped: ${without.join(", ")}` : "") +
      (unread.length ? ` · not read, not checked: ${unread.join(", ")}` : "") +
      (c.maxPower != null ? ` · power up to ${c.maxPower} dBm (the lowest max)` : "");
  const any = [$("#bulk-width"), $("#bulk-channel"), $("#bulk-power")].some((el) => el.value !== BULK_KEEP);
  $("#bulk-set").disabled = !c.aps.length || !any || c.aps.length === without.length;
  $("#bulk-bar").hidden = !can("channels");
}
["#bulk-band", "#bulk-width", "#bulk-channel", "#bulk-power"].forEach((id) => $(id).addEventListener("change", renderBulk));
$("#bulk-set").onclick = () => {
  const band = $("#bulk-band").value;
  const label = (RADIO_BANDS.find(([b]) => b === band) || [, band])[1];
  const set = { width: $("#bulk-width").value, channel: $("#bulk-channel").value, txpower: $("#bulk-power").value };
  const done = [], skipped = [];
  for (const d of bulkAps()) {
    if (capsFor(d.name, band) === null) { skipped.push(d.name); continue; }
    const radios = (d.radios = d.radios || {});
    const r = (radios[band] = radios[band] || {});
    for (const [f, v] of Object.entries(set)) {
      if (v === BULK_KEEP) continue;
      if (v === BULK_CLEAR) delete r[f]; else r[f] = v;
    }
    if (!Object.keys(r).length) delete radios[band];
    if (!Object.keys(radios).length) delete d.radios;
    done.push(d.name);
  }
  renderRadios();
  updateDirty();
  const what = Object.entries(set).filter(([, v]) => v !== BULK_KEEP)
    .map(([f, v]) => `${{ width: "width", channel: "channel", txpower: "power" }[f]} ${v === BULK_CLEAR ? "as is" : v}`).join(", ");
  toast(`${label}: ${what} on ${done.join(", ") || "no AP"}` + (skipped.length ? ` (no ${label} radio: ${skipped.join(", ")})` : "") +
        ". Check the list, then Save.");
};
$("#bulk-all").onclick = () => {
  const all = draft["access-points"].every((d) => radioSel.has(d.name));
  for (const d of draft["access-points"]) all ? radioSel.delete(d.name) : radioSel.add(d.name);
  renderRadios();
};
$("#radio-sel-all").addEventListener("change", (ev) => {
  for (const d of draft["access-points"]) ev.target.checked ? radioSel.add(d.name) : radioSel.delete(d.name);
  renderRadios();
});

function onRadioEdit(ev) {
  const el = ev.target;
  if (el.dataset.rsel !== undefined) {
    if (ev.type !== "change") return;
    el.checked ? radioSel.add(el.dataset.rsel) : radioSel.delete(el.dataset.rsel);
    return renderRadios();
  }
  if (el.dataset.f === undefined) return;
  const d = draft["access-points"][el.dataset.i];
  const radios = (d.radios = d.radios || {});
  const r = (radios[el.dataset.band] = radios[el.dataset.band] || {});
  const v = el.value.trim();
  if (v === "") delete r[el.dataset.f];
  else r[el.dataset.f] = el.dataset.f === "channel" ? v.toLowerCase() : v;
  if (!Object.keys(r).length) delete radios[el.dataset.band];
  if (!Object.keys(radios).length) delete d.radios;
  updateDirty();
  if (ev.type === "change") renderRadios();  // re-check (a new width changes the valid channels)
}
$("#radio-table tbody").addEventListener("input", onRadioEdit);
$("#radio-table tbody").addEventListener("change", onRadioEdit);
$("#radio-table tbody").addEventListener("click", (ev) => {
  const b = ev.target.closest("[data-clear]");
  if (!b) return;
  const d = draft["access-points"][b.dataset.clear];
  delete d.radios[b.dataset.band];
  if (!Object.keys(d.radios).length) delete d.radios;
  renderRadios();
  updateDirty();
});
$("#ch-country").addEventListener("change", (ev) => {
  const v = ev.target.value;
  if (v) draft["wireless-country"] = v; else delete draft["wireless-country"];
  renderRadios();
  updateDirty();
});

let planResult = null;
["#plan-2g", "#plan-5g", "#plan-6g"].forEach((id) => $(id).addEventListener("change", (ev) => {
  $(`#${ev.target.dataset.custom}`).hidden = ev.target.value !== "custom";
}));
$("#plan-run").onclick = async () => {
  const samples = Number($("#plan-samples").value);
  const btn = $("#plan-run");
  btn.disabled = true;
  $("#plan-busy").textContent = `Measuring for about ${samples} s…`;
  try {
    const pick = (id) => {
      const sel = $(id);
      if (sel.value !== "custom") return sel.value;
      const v = $(`#${sel.dataset.custom}`).value.trim();
      if (!/^\d+(\s*,\s*\d+)*$/.test(v)) throw new Error(`enter the ${sel.previousSibling.textContent.trim()} channels as numbers with commas`);
      return v;
    };
    planResult = await api("POST", "/api/channels/plan", {
      samples, channels_2g: pick("#plan-2g"), channels_5g: pick("#plan-5g"), channels_6g: pick("#plan-6g"),
      own_only: $("#plan-own").checked, keep_width: $("#plan-keepw").checked,
      ignore_radar: $("#plan-radar").checked,
    });
    planResult.keep_width = $("#plan-keepw").checked;
    renderPlan();
  } catch (e) {
    toast(`Planning failed: ${e.message}`, true);
  } finally {
    btn.disabled = false;
    $("#plan-busy").textContent = "";
  }
};

function renderPlan() {
  const box = $("#plan-result");
  if (!planResult) { box.innerHTML = ""; return; }
  const p = planResult;
  let html = `<p class="muted small">${p.aps} AP(s) measured${p.missing.length ? `, offline and left out: ${esc(p.missing.join(", "))}` : ""}.</p>`;
  for (const [band, label] of RADIO_BANDS) {
    const b = p.bands[band];
    if (!b) continue;
    const gain = b.current_score ? Math.round((b.score / b.current_score - 1) * 100) : null;
    html += `<div class="plan-band"><h3><span class="pill ${BAND_CLASS[label]}">${label}</span>
      ${b.width ? ` width ${b.width} MHz` : ""}${gain != null ? ` · estimated capacity ${gain >= 0 ? "+" : ""}${gain}%` : ""}</h3>
      <div class="table-wrap"><table class="edit hist"><thead><tr><th>AP</th><th>Channel now → plan</th><th>Width now → plan</th>
        <th>Clients</th><th>Shares with</th><th>Notes</th></tr></thead><tbody>
      ${b.rows.map((r) => {
        const ch = r.plan == null ? "no usable channel" :
          `${r.current ?? "?"} → <b${r.current !== r.plan ? ' class="changed"' : ""}>${r.plan}</b>`;
        const w = `${r.current_width ?? "?"} → <b${r.current_width !== r.width ? ' class="changed"' : ""}>${r.width}</b> MHz`;
        const share = r.shares_with.map((s) => `${esc(s.name)} (${Math.round(s.overlap * 100)}%)`).join(", ") || "–";
        const notes = [r.weather ? "weather radar: 10 min wait at boot" : r.dfs ? "radar channel: 1 min wait at boot" : "",
          r.max_txpower != null ? `max ${r.max_txpower} dBm here` : ""].filter(Boolean).join(" · ");
        return `<tr><td>${esc(r.name)}</td><td>${ch}</td><td>${w}</td><td>${r.clients}</td><td>${share}</td>
          <td class="muted small">${esc(notes)}</td></tr>`;
      }).join("")}</tbody></table></div>
      ${b.radar.length ? `<p class="small">⚠ Radar was detected on channels ${b.radar.join(", ")} (by ${esc(b.radar_by.join(", "))}); the plan avoids them.</p>` : ""}
      ${b.trials.length > 1 ? `<p class="muted small">Widths tried (capacity): ${b.trials.map((t) =>
        `${t.width} MHz ${t.score}${t.width === b.width ? " ✓" : ""}`).join(", ")}</p>` : ""}
      <p class="muted small">${b.conflicts.length ? `Still sharing: ${b.conflicts.map((c) => `${esc(c.a)}–${esc(c.b)} (${c.weight})`).join(", ")}`
        : "No neighbours share a channel."}</p>
      <details><summary>Neighbour table (how much two APs hear the same devices; higher = closer)</summary>
        <div class="table-wrap"><table class="matrix"><thead><tr><th></th>${b.names.map((n) => `<th>${esc(n)}</th>`).join("")}</tr></thead>
        <tbody>${b.weights.map((row, i) => `<tr><th>${esc(b.names[i])}</th>${row.map((v) => `<td>${v == null ? "–" : v}</td>`).join("")}</tr>`).join("")}</tbody></table></div>
      </details></div>`;
  }
  if (p.changes.length) html += `<details><summary>${p.changes.length} field(s) that would be filled in</summary>
    <ul class="small">${p.changes.map((c) => `<li>${esc(c)}</li>`).join("")}</ul></details>`;
  html += `<div class="toolbar" style="margin-top:10px">
    <button id="plan-save" class="primary">Save plan</button>
    <button id="plan-use">Only fill in the table</button>
    <span class="muted small">Save plan keeps it as a pending change. Then Apply (Pending changes) puts it on the APs.</span></div>`;
  box.innerHTML = html;
  $("#plan-use").onclick = () => {
    usePlan();
    toast("Plan put in the table below. Check it, then Save.");
  };
  $("#plan-save").onclick = async () => {
    const otherEdits = !$("#savebar").hidden;
    if (otherEdits && !confirm("You have other unsaved changes. Save them together with the plan?")) return;
    usePlan();
    try {
      await save();
      toast("Plan saved as a pending change: see Pending changes, then Apply.");
    } catch (e) {
      toast(`Not saved: ${e.message}`, true);
    }
  };
}

function usePlan() {
  const sug = Object.fromEntries(planResult.suggested["access-points"].map((d) => [d.name, d.radios || {}]));
  for (const d of draft["access-points"]) {
    const s = sug[d.name];
    if (!s) continue;
    d.radios = d.radios || {};
    for (const [band, cfg] of Object.entries(s)) {
      const r = (d.radios[band] = d.radios[band] || {});
      if (cfg.channel != null) r.channel = cfg.channel;
      if (cfg.width != null && (!planResult.keep_width || r.width == null)) r.width = cfg.width;
      // the planner fills in a missing power, or lowers it to what the new
      // channel allows (AE 5 GHz 36-48: 17 dBm); it never raises it
      if (cfg.txpower != null && (r.txpower == null || Number(r.txpower) > Number(cfg.txpower))) {
        r.txpower = cfg.txpower;
      }
      // and in case the table holds something the planner didn't see
      const caps = capsFor(d.name, band);
      if (caps && r.txpower != null) {
        const { max } = maxPower(caps, r);
        if (max != null && Number(r.txpower) > max) r.txpower = String(max);
      }
    }
  }
  renderRadios();
  updateDirty();
}
