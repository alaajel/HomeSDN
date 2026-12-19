// SPDX-License-Identifier: AGPL-3.0-only
// The page's script: the Wi-Fi tab: the networks and the global Wi-Fi settings.

"use strict";

function wifiDefaults() {
  if (!draft["wifi-defaults"]) draft["wifi-defaults"] = { ...WIFI_OPTION_DEFAULTS };
  return draft["wifi-defaults"];
}

// copy the global values into the networks that use them (the scripts read
// the values from each network)
function syncDefaults() {
  const d = wifiDefaults();
  for (const w of draft["wifi-networks"]) {
    if (w["use-defaults"]) for (const [k] of WIFI_OPTIONS) if (k in d) w[k] = d[k];
  }
}

function renderWifiDefaults() {
  $("#wifi-defaults").innerHTML = optionFields(wifiDefaults(), "data-g", false);
}
function onDefaultsEdit(ev) {
  const el = ev.target;
  if (!el.dataset.o) return;
  wifiDefaults()[el.dataset.o] = optionValue(el);
  syncDefaults();
  renderWifi();
  updateDirty();
}
$("#wifi-defaults").addEventListener("input", onDefaultsEdit);
$("#wifi-defaults").addEventListener("change", onDefaultsEdit);

// one network, one or more bands
// A network has a list of "bands". On the AP each band is its own section: the
// network's name on its first band, name + "_2ghz" / "_5ghz" / "_6ghz" on the
// others (as server/network/wifi.py's wifi_sections). A fixed BSSID (an AP's
// "macaddr") and a cron job name these sections.
const BAND_SUFFIX = { "2_4G": "_2ghz", "5G": "_5ghz", "6G": "_6ghz" };
const BAND_ORDER = ["2_4G", "5G", "6G"];
const bandLabel = (b) => (BAND_OPTS.find(([v]) => v === b) || [, b])[1];
const wifiBands = (w) => (Array.isArray(w.bands) ? w.bands : []);
const wifiSections = (w) => wifiBands(w).map((b, i) => [i ? w.name + (BAND_SUFFIX[b] || `_${b}`) : w.name, b]);

// enabled networks with the same SSID on the same band of the same AP
function wifiClashes() {
  const list = draft["wifi-networks"];
  const bad = new Set(), msgs = [];
  list.forEach((a, i) => list.forEach((b, j) => {
    if (j <= i || a.disabled === "1" || b.disabled === "1" || a.ssid !== b.ssid) return;
    const da = a.devices || [], db = b.devices || [];
    if (da.length && db.length && !da.some((d) => db.includes(d))) return;  // never on the same AP
    for (const band of wifiBands(a).filter((x) => wifiBands(b).includes(x))) {
      bad.add(i); bad.add(j);
      msgs.push(`${a.name} and ${b.name} are both "${a.ssid}" on ${bandLabel(band)} on the same AP`);
    }
  }));
  return { bad, msgs };
}
// one network's problems, found before saving: [field, message], with the server's rules
// (validate_config): the name, the SSID (at most 32 bytes), the password hostapd accepts, and
// 6 GHz only with WPA3 (SAE) or OWE
const SIX_G_SECURITY = new Set(["sae", "owe"]);
const PSK_KEY = new Set(["psk", "psk2", "psk-mixed", "sae-mixed"]);   // WPA-PSK: 8-63 characters, or 64 hex digits
const WIFI_NAME = /^[A-Za-z0-9_]+$/;
function wifiRowProblems(w, list) {
  const out = [];
  const sec = splitEncryption(w.encryption)[0], key = String(w.key ?? "");
  const label = w.name || "(no name)";
  if (!WIFI_NAME.test(w.name || "")) out.push(["name", `${label}: the name may only have letters, digits and _`]);
  else if (list.filter((x) => x.name === w.name).length > 1) out.push(["name", `two networks are called ${w.name}`]);
  else {
    // its other bands' sections must not be another network's
    for (const [name, band] of wifiSections(w).slice(1)) {
      const other = list.find((x) => x !== w && wifiSections(x).some(([n]) => n === name));
      if (other) out.push(["name", `${label}'s ${bandLabel(band)} band is saved as ${name}, which ${other.name} also uses: rename one of them`]);
    }
  }
  const ssidBytes = new TextEncoder().encode(w.ssid || "").length;
  if (!ssidBytes) out.push(["ssid", `${label}: the SSID is empty`]);
  else if (ssidBytes > 32) out.push(["ssid", `${label}: the SSID is longer than 32 bytes`]);
  if (!wifiBands(w).length) out.push(["bands", `${label}: tick at least one band`]);
  if (wifiBands(w).includes("6G") && !SIX_G_SECURITY.has(sec)) out.push(["sec", `${label} is on 6 GHz, which only allows WPA3-SAE or OWE`]);
  if (PSK_KEY.has(sec) && !(key.length >= 8 && key.length <= 63) && !/^[0-9a-fA-F]{64}$/.test(key)) {
    out.push(["key", `${label}: the password needs 8 to 63 characters`]);
  } else if (sec === "sae" && !key) out.push(["key", `${label}: the password is empty`]);
  return out;
}
function wifiProblems() {
  const list = draft["wifi-networks"];
  return [...new Set(list.flatMap((w) => wifiRowProblems(w, list).map(([, m]) => m)))];   // a shared name: said once
}

// the bands each AP has a radio for, from /api/ap-bands: {AP name: [bands] | null (not known)}
let apBands = {};
async function loadApBands() {
  if (!can("wifi")) return;
  try { apBands = await api("GET", "/api/ap-bands"); } catch (e) { return; }
  if (draft) markWifiClashes();
}
// the APs of this network that have no radio for this band: apply skips it there
function apsWithoutBand(w, band) {
  const aps = w.devices && w.devices.length ? w.devices : deviceNames();
  return aps.filter((n) => Array.isArray(apBands[n]) && !apBands[n].includes(band));
}
// warned about only when none of the network's APs has a radio for the band, and only while
// it's being ticked (before saving); some APs without it: only its box's tooltip says where
const bandSaved = (w, band) => (((saved && saved["wifi-networks"]) || []).find((x) => x.name === w.name)?.bands || []).includes(band);
function showBandWarnings() {
  const list = draft["wifi-networks"];
  const notes = [];
  document.querySelectorAll("#wifi-table [data-band]").forEach((el) => {
    const w = list[el.dataset.i], band = el.dataset.band;
    const section = w && wifiSections(w).find(([, b]) => b === band);
    const missing = section ? apsWithoutBand(w, band) : [];
    const label = el.closest("label");
    const all = missing.length > 0 && missing.length === (w.devices && w.devices.length ? w.devices.length : deviceNames().length);
    const warn = all && !bandSaved(w, band);
    label.classList.toggle("band-missing", warn);
    if (missing.length) {
      label.title = all ? `None of its APs has a ${bandLabel(band)} radio: ${w.name} won't be on ${bandLabel(band)}.`
        : `No ${bandLabel(band)} radio on ${missing.join(", ")}: ${w.name} won't be on ${bandLabel(band)} there.`;
      if (warn) notes.push(`${w.name} won't be on ${bandLabel(band)}: none of its APs has a ${bandLabel(band)} radio.`);
    } else if (w) {
      label.title = section ? `saved on the APs as ${section[0]}`
        : `would be saved on the APs as ${wifiBands(w).length ? w.name + BAND_SUFFIX[band] : w.name}`;
    }
  });
  const box = $("#wifi-band-note");
  box.hidden = !notes.length;
  box.textContent = notes.length ? `⚠ ${notes.join(" ")}` : "";
}

function markWifiClashes() {
  showBandWarnings();
  const { bad, msgs: clashes } = wifiClashes();
  const list = draft["wifi-networks"];
  document.querySelectorAll("#wifi-table [data-k=name], #wifi-table [data-k=ssid], #wifi-table [data-k=key], #wifi-table [data-sec], #wifi-table .bands")
    .forEach((el) => {
      const field = el.dataset.k || (el.classList.contains("bands") ? "bands" : "sec");
      const hit = wifiRowProblems(list[el.dataset.i], list).filter(([f]) => f === field).map(([, m]) => m);
      if (field === "bands") {
        const clash = bad.has(Number(el.dataset.i));
        if (clash) hit.push(...clashes.filter((m) => m.includes(list[el.dataset.i].name)));
      }
      el.classList.toggle("bad", hit.length > 0);
      if (field === "sec" || hit.length) el.title = hit.join("\n") || "security";
      else if (field === "name") el.title = "letters, digits and _";
      else el.removeAttribute("title");
    });
  const msgs = clashes.length
    ? [`Same SSID on the same band: ${clashes.join("; ")}. Untick that band on one of them.`] : [];
  msgs.push(...wifiProblems());
  const box = $("#wifi-clash");
  box.hidden = !msgs.length;
  box.textContent = msgs.join(" · ");
}

function renderWifi() {
  const vlans = Object.entries(draft.vlans).map(([id, v]) => [id, `${id} · ${v.description || ""}`]);
  const names = deviceNames();
  $("#wifi-table tbody").innerHTML = draft["wifi-networks"].map((w, i) => {
    const all = !w.devices || w.devices.length === 0;
    const global = !!w["use-defaults"];
    const open = wifiOpen.has(w);
    const [sec, cipher] = splitEncryption(w.encryption);
    const ciphers = NO_TKIP.has(sec) ? CIPHERS.filter(([v]) => !v.includes("tkip")) : CIPHERS;
    const picks = names.map((n) => `<label><input type="checkbox" data-i="${i}" data-dev="${esc(n)}"
        ${all || w.devices.includes(n) ? "checked" : ""}${all ? " disabled" : ""}> ${esc(n)}</label>`).join("");
    const odd = wifiBands(w).filter((b) => !BAND_SUFFIX[b]);   // written by hand: shown, not changeable here
    const bands = BAND_ORDER.map((b) => `<label><input type="checkbox" data-i="${i}" data-band="${b}"
        ${wifiBands(w).includes(b) ? "checked" : ""}> ${esc(bandLabel(b))}</label>`).join("")
      + odd.map((b) => `<span class="muted small">${esc(b)} (custom)</span>`).join("");
    const sections = wifiSections(w);
    const row = `<tr${open ? ' class="has-details"' : ""}>
      <td><div class="vlan-net wifi-net">
        <label><span>SSID</span><input type="text" data-i="${i}" data-k="ssid" value="${esc(w.ssid)}" title="the name devices see"></label>
        <label><span>name</span><input type="text" data-i="${i}" data-k="name" value="${esc(w.name)}" pattern="[A-Za-z0-9_]+"
          title="HomeSDN's name for it, and its section on the APs: letters, digits and _"></label></div></td>
      <td><div class="devpick bands" data-i="${i}">${bands}</div></td>
      <td><select data-i="${i}" data-k="vlan">${options(vlans, w.vlan)}</select></td>
      <td><div class="sec">
        <select data-i="${i}" data-sec title="security">${options(withCurrent(SECURITY, sec), sec)}</select>
        <select data-i="${i}" data-cipher title="${NO_CIPHER.has(sec) ? "no cipher to pick for this security" : "cipher"}"
          ${NO_CIPHER.has(sec) ? "disabled" : ""}>${options(withCurrent(ciphers, cipher), cipher)}</select>
        ${sec === "owe" ? `<label class="check owe-tr" title="also an open network with the same SSID, for devices without OWE: devices that can do OWE connect encrypted (OpenWrt 25.12 or newer on the AP; not on 6 GHz, which allows no open network)">
          <input type="checkbox" data-i="${i}" data-owe-tr${w["owe-transition"] === true ? " checked" : ""}> Transition mode</label>` : ""}
        <div class="pw"><input type="password" data-i="${i}" data-k="key" value="${esc(w.key)}" autocomplete="off" aria-label="password"
          placeholder="${NO_CIPHER.has(sec) ? "no password" : "password"}">
          <button class="icon" data-show="${i}" title="show / hide">👁</button></div></div></td>
      <td><div class="vlan-rules">
        <label title="the network is broadcast"><input type="checkbox" data-i="${i}" data-k="enabled" ${w.disabled === "1" ? "" : "checked"}> on</label>
        <label title="roam / band steer this network (usteer)"><input type="checkbox" data-i="${i}" data-usteer ${w.usteer === true ? "checked" : ""}> usteer</label>
        <label title="AP isolation: devices on this network can't reach each other through the AP"><input type="checkbox" data-i="${i}" data-k="isolate" ${w.isolate === "1" ? "checked" : ""}> isolated</label>
      </div></td>
      <td><div class="devpick"><label><b><input type="checkbox" data-i="${i}" data-all ${all ? "checked" : ""}> All</b></label>${picks}</div></td>
      <td><div class="optcell">
        <select data-i="${i}" data-use>${options([["1", "Global"], ["0", "Custom"]], global ? "1" : "0")}</select>
        <button data-more="${i}">${open ? "Hide" : "More"} options</button></div></td>
      <td><button class="icon" data-del="${i}" title="delete">✕</button></td>
    </tr>`;
    if (!open) return row;
    return row + `<tr class="details"><td colspan="8">
      <h4>${esc(w.name)}: ${global ? "using the global settings (pick Custom to change them here)" : "custom settings"}</h4>
      ${sections.length ? `<p class="muted small">On the APs: ${sections.map(([n, b]) => `${esc(bandLabel(b))} is wireless.${esc(n)}`).join(", ")}.</p>` : ""}
      <div class="opts">${optionFields(w, `data-i="${i}"`, global)}</div>
      <div class="cron"><h4>Cron jobs on the APs that have this network (one line each)${
        can("admin") ? "" : ": only an admin can change them (they run as root on the APs)"}</h4>
        ${sections.length > 1 ? `<p class="muted small">Each band is its own section: to switch the whole network, name them all
          (${sections.map(([n]) => `wireless.${esc(n)}`).join(", ")}).</p>` : ""}
        <textarea data-i="${i}" data-cron spellcheck="false" placeholder="0 1 * * * uci set wireless.${esc(w.name)}.disabled=1 &amp;&amp; uci commit wireless &amp;&amp; wifi reload"${
          can("admin") ? "" : " readonly"}>${esc((w.crontab || []).join("\n"))}</textarea></div>
    </td></tr>`;
  }).join("");
  markWifiClashes();
}

// fixed BSSIDs (an AP's "macaddr") are per section: they follow when the sections are renamed
function moveMacaddr(rename) {
  for (const d of draft["access-points"]) {
    if (!d.macaddr) continue;
    const next = {};
    for (const [k, v] of Object.entries(d.macaddr)) if (!(k in rename)) next[k] = v;
    for (const [from, to] of Object.entries(rename)) if (to && from in d.macaddr) next[to] = d.macaddr[from];
    if (Object.keys(next).length) d.macaddr = next; else delete d.macaddr;
  }
}

// tick or untick a band; returns an error, or "" when done
function setWifiBand(w, band, on) {
  const list = draft["wifi-networks"];
  const bands = wifiBands(w);
  if (on) {
    if (bands.includes(band)) return "";
    if (band === "6G" && !SIX_G_SECURITY.has(splitEncryption(w.encryption)[0])) {
      return `6 GHz only allows WPA3-SAE or OWE: change ${w.name}'s security first (every band of a network has the same security).`;
    }
    const name = bands.length ? w.name + BAND_SUFFIX[band] : w.name;
    const owner = list.find((x) => x !== w && wifiSections(x).some(([n]) => n === name));
    if (owner) return `${w.name}'s ${bandLabel(band)} band would be saved on the APs as ${name}, which ${owner.name} already uses: rename or delete it first.`;
    const mine = w.devices || [];
    const other = list.find((x) => x !== w && x.ssid === w.ssid && wifiBands(x).includes(band)
      && (!mine.length || !(x.devices || []).length || mine.some((d) => x.devices.includes(d))));
    if (other) return `${other.name} already has "${w.ssid}" on ${bandLabel(band)}: untick it there first.`;
    w.bands = [...bands, band];
    return "";
  }
  if (!bands.includes(band)) return "";
  if (bands.length === 1) return "A network needs at least one band: delete it instead.";
  // the sections are worked out from the order: the ones after it get new names
  const before = Object.fromEntries(wifiSections(w).map(([n, b]) => [b, n]));
  w.bands = bands.filter((b) => b !== band);
  const after = Object.fromEntries(wifiSections(w).map(([n, b]) => [b, n]));
  const rename = { [before[band]]: null };
  for (const b of w.bands) if (before[b] !== after[b]) rename[before[b]] = after[b];
  moveMacaddr(rename);
  return "";
}

function onWifiEdit(ev) {
  const el = ev.target;
  const i = el.dataset.i;
  if (i === undefined) return;
  const w = draft["wifi-networks"][i];
  if (el.dataset.band !== undefined) {
    if (ev.type !== "change") return;
    const err = setWifiBand(w, el.dataset.band, el.checked);
    if (err) { el.checked = !el.checked; toast(err, true); return; }
    renderWifi();
  } else if (el.dataset.oweTr !== undefined) {
    // (not saved when off: a network without it has no "owe-transition")
    if (el.checked) w["owe-transition"] = true; else delete w["owe-transition"];
  } else if (el.dataset.k === "enabled") w.disabled = el.checked ? "0" : "1";
  else if (el.dataset.k === "isolate") w.isolate = el.checked ? "1" : "0";
  else if (el.dataset.k === "name") {
    const before = wifiSections(w);
    w.name = el.value;
    const after = wifiSections(w);
    moveMacaddr(Object.fromEntries(before.map(([n], j) => [n, after[j][0]]).filter(([a, b]) => a !== b)));
  } else if (el.dataset.sec !== undefined || el.dataset.cipher !== undefined) {
    if (ev.type !== "change") return;
    // security and cipher are one OpenWrt value: "psk2", "psk2+ccmp", ...
    const cell = el.closest(".sec");
    const sec = cell.querySelector("[data-sec]").value;
    let cipher = cell.querySelector("[data-cipher]").value;
    if (NO_CIPHER.has(sec) || (NO_TKIP.has(sec) && cipher.includes("tkip"))) cipher = "";
    if (wifiBands(w).includes("6G") && !SIX_G_SECURITY.has(sec)) {
      toast(`${w.name} is on 6 GHz, which only allows WPA3-SAE or OWE: untick 6 GHz first.`, true);
      renderWifi();
      return;
    }
    w.encryption = cipher ? `${sec}+${cipher}` : sec;
    if (sec !== "owe") delete w["owe-transition"];   // only for OWE
    renderWifi();     // the cipher list depends on the security
  } else if (el.dataset.k) w[el.dataset.k] = el.value;
  else if (el.dataset.o) w[el.dataset.o] = optionValue(el);
  else if (el.dataset.usteer !== undefined) w.usteer = el.checked;
  else if (el.dataset.cron !== undefined) w.crontab = el.value ? el.value.split("\n") : [];
  else if (el.dataset.use !== undefined) {
    if (ev.type !== "change") return;
    w["use-defaults"] = el.value === "1";
    syncDefaults();
    renderWifi();
  } else if (el.dataset.all !== undefined) {
    w.devices = el.checked ? [] : deviceNames();
    renderWifi();
  } else if (el.dataset.dev !== undefined) {
    const set = new Set(w.devices);
    el.checked ? set.add(el.dataset.dev) : set.delete(el.dataset.dev);
    w.devices = deviceNames().filter((n) => set.has(n));
  }
  markWifiClashes();
  updateDirty();
}
$("#wifi-table tbody").addEventListener("input", onWifiEdit);
$("#wifi-table tbody").addEventListener("change", onWifiEdit);
$("#wifi-table tbody").addEventListener("click", (ev) => {
  const show = ev.target.closest("[data-show]");
  if (show) {
    const input = show.parentElement.querySelector("input");
    input.type = input.type === "password" ? "text" : "password";
  }
  const more = ev.target.closest("[data-more]");
  if (more) {
    const w = draft["wifi-networks"][more.dataset.more];
    wifiOpen.has(w) ? wifiOpen.delete(w) : wifiOpen.add(w);
    renderWifi();
  }
  const del = ev.target.closest("[data-del]");
  if (del) {
    const list = draft["wifi-networks"];
    const w = list[del.dataset.del];
    if (confirm(`Delete wifi network "${w.name}" (${w.ssid})?`)) {
      list.splice(del.dataset.del, 1);
      moveMacaddr(Object.fromEntries(wifiSections(w).map(([n]) => [n, null])));
      wifiOpen.delete(w);
      renderWifi();
      updateDirty();
    }
  }
});
$("#wifi-add").onclick = () => {
  const list = draft["wifi-networks"];
  let n = 1;
  while (list.some((w) => wifiSections(w).some(([s]) => s === `new_wifi_${n}` || s.startsWith(`new_wifi_${n}_`)))) n++;
  list.push({ ...WIFI_OPTION_DEFAULTS, ...wifiDefaults(), "use-defaults": true,
    name: `new_wifi_${n}`, ssid: "", encryption: "psk2", key: "", bands: ["2_4G"],
    vlan: Object.keys(draft.vlans)[0] || "1", disabled: "0", isolate: "0", usteer: false, devices: [], crontab: [] });
  renderWifi();
  updateDirty();
};
