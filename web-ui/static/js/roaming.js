// SPDX-License-Identifier: AGPL-3.0-only
// The page's script: the Roaming tab: usteer's settings.

"use strict";

// usteer's settings, in groups: [title, note, [[key, label, help, type, unit]]]
const STEER_GROUPS = [
  ["Moving clients to a better AP", "when a client is asked to look, and moved", [
    ["roam_scan_snr", "Look for a better AP below", "the client is asked to scan when its signal drops under this", "num", "dBm"],
    ["roam_trigger_snr", "Move to a better AP below", "under this the client is moved if another AP is better", "num", "dBm"],
    ["signal_diff_threshold", "Other AP must be better by", "avoids clients bouncing between two APs", "num", "dB"],
    ["roam_trigger_interval", "Roaming check interval", "", "num", "ms"],
  ]],
  ["Band steering to 5 GHz", "strong 2.4 GHz clients to 5 GHz", [
    ["band_steering_min_snr", "Move to 5 GHz when 2.4 GHz is above", "only clients this strong on 2.4 GHz are moved to 5 GHz", "num", "dBm"],
    ["band_steering_interval", "Band steering interval", "", "num", "ms"],
  ]],
  ["Between the APs", "how the APs talk to each other", [
    ["network", "Network the APs talk on", "the VLAN usteer uses to find the other APs (it needs an address there: static or dhcp)", "vlan", ""],
    ["link_measurement_interval", "Link measurement interval", "how often clients are asked how well they hear the AP (802.11k)", "num", "ms"],
    ["local_mode", "Local mode", "on: don't talk to the other APs (no roaming between them)", "bool", ""],
    ["ipv6", "Use IPv6", "", "bool", ""],
  ]],
  ["Logging", "what usteer writes down", [
    ["syslog", "Log to syslog", "usteer's messages in the AP's log (logread)", "bool", ""],
  ]],
];
const STEER_FIELDS = STEER_GROUPS.flatMap(([, , fields]) => fields);

function steerShow(v, type) {
  if (v == null || v === "") return "–";
  if (Array.isArray(v)) return v.join(", ") || "–";
  if (type === "bool") return String(v) === "1" ? "on" : "off";
  if (type === "vlan") {
    const id = String(v).replace(/^vlan/, ""), d = draft.vlans[id];
    return d ? `VLAN ${id}${d.description ? ` · ${d.description}` : ""}` : String(v);
  }
  return String(v);
}

// a value that isn't its default (nothing to compare to: not marked)
function steerDiffers(k) {
  const defs = steerDefaults || {};
  return k in defs && JSON.stringify(defs[k]) !== JSON.stringify((draft.usteer || {})[k]);
}
const steerSeconds = (v, unit) => (unit === "ms" && /^\d+$/.test(String(v ?? "")) ? `${+v / 1000} s` : "");

function steerInput(k, type) {
  const v = (draft.usteer || {})[k];
  if (type === "bool") return `<input type="checkbox" id="steer-${k}" data-s="${k}" data-type="bool" ${v === "1" ? "checked" : ""}>`;
  if (type === "vlan") {
    // VLANs without an address (mode none) can't carry usteer's messages
    const opts = vlanIds().map((id) => {
      const d = draft.vlans[id], off = d.proto === "none";
      return `<option value="vlan${id}"${v === `vlan${id}` ? " selected" : ""}${off ? " disabled" : ""}>VLAN ${id}${d.description ? ` · ${esc(d.description)}` : ""}${off ? " (no address)" : ""}</option>`;
    });
    if (v && !vlanIds().some((id) => v === `vlan${id}`)) opts.unshift(`<option value="${esc(v)}" selected>${esc(v)} (not a VLAN)</option>`);
    // not set: say so, instead of the browser showing the first VLAN as if it were picked
    if (!v) opts.unshift(`<option value="" selected>– not set</option>`);
    return `<select id="steer-${k}" data-s="${k}">${opts.join("")}</select>`;
  }
  if (type === "list") return `<input type="text" id="steer-${k}" data-s="${k}" data-type="list" value="${esc((v || []).join(", "))}">`;
  return `<input type="${type === "num" ? "number" : "text"}" id="steer-${k}" data-s="${k}" value="${esc(v ?? "")}">`;
}

// the line under a setting: its default, when the value differs, and ↺ to put it back
function steerDefault(k, type) {
  if (!steerDiffers(k)) return "";
  return `default: ${esc(steerShow(steerDefaults[k], type))}
    <button class="icon steer-undo" data-sreset="${k}" title="put the default back">↺</button>`;
}

function steerRow([k, label, help, type, unit]) {
  const v = (draft.usteer || {})[k];
  return `<div class="steer-row${steerDiffers(k) ? " differs" : ""}" data-srow="${k}" data-stype="${type}" data-sunit="${unit || ""}">
    <label for="steer-${k}">${esc(label)}${help ? `<small>${esc(help)}</small>` : ""}</label>
    <div class="steer-input">${steerInput(k, type)}${unit ? `<span class="steer-unit">${unit}<span class="steer-sec">${steerSeconds(v, unit) ? ` (${steerSeconds(v, unit)})` : ""}</span></span>` : ""}</div>
    <div class="steer-def">${steerDefault(k, type)}</div>
  </div>`;
}

function renderSteer() {
  const u = draft.usteer || {};
  const known = new Set(STEER_FIELDS.map((f) => f[0]));
  // other usteer options (set by hand in network.json): shown as they are
  const extra = Object.keys(u).filter((k) => !known.has(k)).map((k) => [k, k, "", Array.isArray(u[k]) ? "list" : "text", ""]);
  const groups = extra.length ? [...STEER_GROUPS, ["Other options", "set by hand in network.json", extra]] : STEER_GROUPS;
  $("#steer-groups").innerHTML = groups.map(([title, note, fields]) =>
    `<div class="steer-card"><h3>${esc(title)} <span class="set-note">${esc(note)}</span></h3>${fields.map(steerRow).join("")}</div>`).join("");
}

function onSteerEdit(ev) {
  const el = ev.target;
  const k = el.dataset.s;
  if (!k) return;
  draft.usteer = draft.usteer || {};
  if (el.dataset.type === "bool") draft.usteer[k] = el.checked ? "1" : "0";
  else if (el.dataset.type === "list") draft.usteer[k] = el.value.split(",").map((x) => x.trim()).filter(Boolean);
  else if (el.value === "") delete draft.usteer[k];
  else draft.usteer[k] = el.value;
  // only this setting's marks, in place: redrawing on change would lose a click that made the box
  // leave (e.g. on its ↺)
  const row = el.closest("[data-srow]");
  if (row) {
    const differs = steerDiffers(k);
    if (row.classList.contains("differs") !== differs) {
      row.classList.toggle("differs", differs);
      row.querySelector(".steer-def").innerHTML = steerDefault(k, row.dataset.stype);
    }
    const sec = row.querySelector(".steer-sec");
    if (sec) sec.textContent = steerSeconds(el.value, row.dataset.sunit) ? ` (${steerSeconds(el.value, row.dataset.sunit)})` : "";
  }
  if (ev.type === "change" && k === "network") renderVlans();   // the VLANs' "used by"
  updateDirty();
}
$("#steer-groups").addEventListener("input", onSteerEdit);
$("#steer-groups").addEventListener("change", onSteerEdit);
$("#steer-groups").addEventListener("click", (ev) => {
  const b = ev.target.closest("[data-sreset]");
  if (!b || !steerDefaults) return;
  const k = b.dataset.sreset;
  draft.usteer = draft.usteer || {};
  if (k in steerDefaults) draft.usteer[k] = clone(steerDefaults[k]);
  renderSteer();
  if (k === "network") renderVlans();
  updateDirty();
});

$("#steer-reset").onclick = () => {
  if (!steerDefaults) return toast("The defaults haven't loaded yet.", true);
  if (!confirm("Replace the usteer values with the defaults?")) return;
  draft.usteer = clone(steerDefaults);
  renderSteer();
  updateDirty();
};
