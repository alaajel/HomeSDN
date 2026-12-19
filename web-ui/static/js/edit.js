// SPDX-License-Identifier: AGPL-3.0-only
// The page's script: editing network.json: the draft, Save / Discard, renderAll.

"use strict";

function deviceNames() { return draft["access-points"].map((d) => d.name); }

function updateDirty() {
  $("#savebar").hidden = JSON.stringify(draft) === JSON.stringify(saved);
  updateQuickApply();
}

function options(list, value) {
  return list.map(([v, l]) => `<option value="${esc(v)}"${String(v) === String(value) ? " selected" : ""}>${esc(l)}</option>`).join("");
}

// options from network.json that wifi.py sets; they can come from "wifi-defaults"
const WIFI_OPTIONS = [
  ["ieee80211r", "802.11r fast roaming", "bool"],
  ["ft-over-ds", "FT over DS", "bool"],
  ["ft-psk-generate-local", "Generate FT keys locally (PSK)", "bool"],
  ["ieee80211k", "802.11k neighbor reports", "bool"],
  ["bss-transition", "802.11v BSS transition", "bool"],
  ["time-advertisement", "Time advertisement", "bool", "2"],
  ["time-zone", "Time zone (POSIX, e.g. <+04>-4)", "text"],
  ["mode", "Mode", [["ap", "Access point"]]],
];
const WIFI_OPTION_DEFAULTS = {
  mode: "ap", ieee80211r: "1", "ft-over-ds": "0", "ft-psk-generate-local": "1", ieee80211k: "1",
  "bss-transition": "1", "time-advertisement": "2", "time-zone": "UTC0",
};
const wifiOpen = new Set();  // the networks (objects of draft) with the options row open

function optionFields(obj, attrs, disabled) {
  const dis = disabled ? " disabled" : "";
  return WIFI_OPTIONS.map(([k, label, type, on = "1"]) => {
    const v = obj[k] ?? "";
    if (type === "bool") {
      return `<label><input type="checkbox" ${attrs} data-o="${k}" data-on="${on}"
        ${String(v) !== "0" && v !== "" ? "checked" : ""}${dis}> ${esc(label)}</label>`;
    }
    if (type === "text") {
      return `<label class="field"><span>${esc(label)}</span>
        <input type="text" ${attrs} data-o="${k}" value="${esc(v)}"${dis}></label>`;
    }
    return `<label class="field"><span>${esc(label)}</span>
      <select ${attrs} data-o="${k}"${dis}>${options(type, v)}</select></label>`;
  }).join("");
}

function optionValue(el) {
  return el.type === "checkbox" ? (el.checked ? el.dataset.on : "0") : el.value;
}

function renderAll() {
  renderRadios();
  renderSteer();
  renderWifiDefaults();
  renderWifi();
  renderVlans();
  renderDevices();
  renderApplyDevices();
  updateDirty();
}

async function save(config = draft) {
  if (config === draft) {
    const probs = radioProblems();
    if (probs.length) throw new Error(`fix the Channels tab first: ${probs.join("; ")}`);
    const types = typeProblems();
    if (types.length) throw new Error(`fix the AP types on the Devices tab: ${types.join("; ")}`);
    const vp = vlanProblems();
    if (vp.length) throw new Error(`fix the VLANs tab first: ${vp.join("; ")}`);
    const hp = hostProblems();
    if (hp.length) throw new Error(`fix the AP addresses on the Devices tab: ${hp.join("; ")}`);
    const clash = wifiClashes().msgs;
    if (clash.length) throw new Error(`fix the Wi-Fi tab first: ${clash.join("; ")}: give one of them another band`);
    // only what this user can fix: someone without "wifi" can't change the networks (the server
    // keeps them as they are), so a problem there mustn't stop them saving e.g. a VLAN
    const wp = can("wifi") ? wifiProblems() : [];
    if (wp.length) throw new Error(`fix the Wi-Fi tab first: ${wp.join("; ")}`);
    const np = can("access-points") ? apNameProblems() : [];
    if (np.length) throw new Error(`fix the AP names on the Devices tab: ${np.join("; ")}`);
  }
  await api("PUT", "/api/config", config);
  saved = clone(config);
  draft = clone(config);
  renderAll();
  loadChanges();
  refreshPending();
}

$("#save").onclick = async () => {
  try { await save(); toast("Saved as pending changes: see Pending changes, then Apply."); }
  catch (e) { toast(`Not saved: ${e.message}`, true); }
};
$("#discard").onclick = () => { draft = clone(saved); renderAll(); };
window.addEventListener("beforeunload", (ev) => { if (!$("#savebar").hidden) ev.preventDefault(); });
