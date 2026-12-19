// SPDX-License-Identifier: AGPL-3.0-only
// The page's script: the Firewall tab: zones and forwardings.

"use strict";

/* firewall zones: "firewall-zones" in network.json, the APs get exactly these */
const POLICIES = ["ACCEPT", "REJECT", "DROP"];
const zones = () => draft["firewall-zones"] || (draft["firewall-zones"] = {});
const zoneUsers = (z) => vlanIds().filter((id) => (draft.vlans[id].firewall || "") === z);
// zone -> zone forwardings (network.json "firewall-forwardings": [{src, dest}])
// (read only: rendering mustn't add the key, or a config without it would look edited)
const forwardings = () => draft["firewall-forwardings"] || [];
const zoneForwardings = (z) => forwardings().filter((f) => f.src === z || f.dest === z);

// the zone a VLAN's interface goes in; the control plane needs one (its policies: rollback.py undoes a lockout)
function zoneSelect(id, v, ctl, dis) {
  const cur = v.firewall || "";
  const opts = [...Object.keys(zones()).map((z) => [z, z]), ["", "none"]];
  if (!opts.some(([z]) => z === cur)) opts.unshift([cur, `${cur} (missing)`]);
  return `<select data-v="${id}" data-k="firewall"${dis} title="the firewall zone of this VLAN's interface on the APs${
    ctl ? " (the control plane: it needs one, and the server must be able to reach the APs through it)" : ""}">${opts.map(([z, l]) => {
      const off = ctl && z === "";
      return `<option value="${esc(z)}"${z === cur ? " selected" : ""}${off ? " disabled" : ""}>${esc(l)}</option>`;
    }).join("")}</select>`;
}

// the control plane's zone can't reach the APs: an apply is rolled back, no image is built (first_boot.reachable)
function zoneBlocks(z) {
  const p = zones()[z];
  return p ? ["input", "output"].filter((k) => p[k] !== "ACCEPT").map((k) => `${k} ${p[k]}`) : [];
}

// a zone as a coloured block, like OpenWrt's (LuCI): lan green, wan red, the others a colour of their own
const ZONE_HUES = [210, 275, 35, 185, 320, 55, 240, 300];   // none near wan's red or lan's green
function zoneHue(z) {
  if (z === "lan") return 120;
  if (z === "wan") return 0;
  let h = 0;
  for (const c of z) h = (h * 31 + c.charCodeAt(0)) % 9973;
  return ZONE_HUES[h % ZONE_HUES.length];
}
const zoneBadge = (z, extra = "") =>
  `<span class="zone-badge${zones()[z] ? "" : " missing"}" style="--zh:${zoneHue(z)}"${extra}>${esc(z)}</span>`;

function renderZones() {
  const edit = can("vlans");
  const dis = edit ? "" : " disabled";
  $("#zone-add").hidden = $("#zone-new").hidden = $("#fw-reset").hidden = !edit;
  const ctlZone = (draft.vlans[controlVlan()] || {}).firewall;
  $("#fw-control").disabled = !edit;
  $("#fw-control").innerHTML = (ctlZone ? "" : '<option value="" selected>none</option>') + Object.keys(zones()).map((z) => {
    const b = zoneBlocks(z);
    return `<option value="${esc(z)}"${z === ctlZone ? " selected" : ""}>${esc(z)}${b.length ? ` (${esc(b.join(", "))})` : ""}</option>`;
  }).join("");
  const blocked = ctlZone ? zoneBlocks(ctlZone) : [];
  $("#fw-problems").hidden = !blocked.length;
  $("#fw-problems").textContent = blocked.length
    ? `⚠ The control plane's zone ${ctlZone} has ${blocked.join(" and ")}: the server can't reach the APs through it ` +
      `(VLAN ${controlVlan()}). Applying it is rolled back on every AP, and no firmware image is built with it.` : "";
  const names = Object.keys(zones());
  $("#zone-table tbody").innerHTML = Object.entries(zones()).map(([z, p]) => {
    const pol = (k) => `<select data-z="${esc(z)}" data-p="${k}"${dis}>${options(POLICIES.map((x) => [x, x]), p[k])}</select>`;
    const out = forwardings().filter((f) => f.src === z).map((f) => f.dest);
    const can_add = names.filter((n) => n !== z && !out.includes(n));
    const dests = out.map((d) => `<span class="zone-fwd">${zoneBadge(d)}${edit
      ? `<button class="zone-x" data-fdel="${esc(z)}" data-fdest="${esc(d)}" title="remove ${esc(z)} ⇒ ${esc(d)}">×</button>` : ""}</span>`).join("");
    const add = edit && can_add.length ? `<select class="fwd-add" data-fsrc="${esc(z)}" aria-label="add a forwarding from ${esc(z)}">
        <option value="">+ add</option>${can_add.map((n) => `<option value="${esc(n)}">${esc(n)}</option>`).join("")}</select>` : "";
    const vlans = zoneUsers(z).map((id) => `<span class="vlan-chip${id === controlVlan() ? " ctl" : ""}"
        title="${id === controlVlan() ? "the control plane" : `VLAN ${id}`}">VLAN ${id}</span>`).join("") || '<span class="muted small">none</span>';
    return `<tr><td><div class="zone-cell">${zoneBadge(z)}${z === ctlZone ? ' <span class="ctl-tag">control</span>' : ""}
        <span class="zone-arrow">⇒</span>${dests || `<span class="muted small" title="no forwardings: its Forward policy">${esc(p.forward)}</span>`}${add}</div></td>
      <td>${pol("input")}</td><td>${pol("output")}</td><td>${pol("forward")}</td>
      <td><div class="zone-vlans">${vlans}</div></td>
      <td>${edit ? `<button class="icon" data-zdel="${esc(z)}" title="delete">✕</button>` : ""}</td></tr>`;
  }).join("") || '<tr><td colspan="6" class="muted">no zones: the APs get none</td></tr>';
}
function setForwardings(list) {
  draft["firewall-forwardings"] = list;
  // none left, on a config that never had any: as it was (not an edit)
  if (!list.length && !("firewall-forwardings" in saved)) delete draft["firewall-forwardings"];
}
$("#zone-table tbody").addEventListener("change", (ev) => {
  const el = ev.target;
  if (el.dataset.fsrc !== undefined) {                       // + add a forwarding
    if (el.value) setForwardings([...forwardings(), { src: el.dataset.fsrc, dest: el.value }]);
  } else if (el.dataset.z) {
    zones()[el.dataset.z][el.dataset.p] = el.value;
  } else return;
  renderVlans(); updateDirty();
});
$("#zone-table tbody").addEventListener("click", (ev) => {
  const x = ev.target.closest("[data-fdel]");
  if (x) {
    setForwardings(forwardings().filter((f) => !(f.src === x.dataset.fdel && f.dest === x.dataset.fdest)));
    renderVlans(); updateDirty();
    return;
  }
  const b = ev.target.closest("[data-zdel]");
  if (!b) return;
  const z = b.dataset.zdel;
  if (z === (draft.vlans[controlVlan()] || {}).firewall) {
    return toast(`${z} is the control plane's zone (VLAN ${controlVlan()}): pick another Control plane zone first`, true);
  }
  const vlans = zoneUsers(z), fw = zoneForwardings(z);
  if (!confirm(`Delete firewall zone ${z}? Apply removes it from the APs.` +
    (vlans.length ? `\n\n${vlans.map((id) => `VLAN ${id}`).join(", ")} then ${vlans.length > 1 ? "have" : "has"} no zone.` : "") +
    (fw.length ? `\n\nIts forwardings go too: ${fw.map((f) => `${f.src} ⇒ ${f.dest}`).join(", ")}.` : ""))) return;
  for (const id of vlans) draft.vlans[id].firewall = "";
  setForwardings(forwardings().filter((f) => f.src !== z && f.dest !== z));
  delete zones()[z];
  renderVlans(); renderWifi(); updateDirty();
});
// the control plane's zone: the control-plane VLAN's "firewall"
$("#fw-control").addEventListener("change", (ev) => {
  const z = ev.target.value, v = draft.vlans[controlVlan()];
  if (!v || !z || z === v.firewall) return;
  const b = zoneBlocks(z);
  if (!confirm(`Put the control plane (VLAN ${controlVlan()}) in zone ${z}?` +
    (b.length ? `\n\n${z} has ${b.join(" and ")}: the server can't reach the APs through it, so applying this is rolled back.` : "") +
    "\n\nNew firmware images are then built with this zone: rebuild before flashing.")) return renderZones();
  v.firewall = z;
  renderVlans(); updateDirty();
});
// back to the firewall of a new install (server/network/defaults.py); VLANs in a zone that goes: see below
$("#fw-reset").onclick = async () => {
  let d;
  try { d = await api("GET", "/api/firewall/defaults"); } catch (e) { return toast(e.message, true); }
  const names = Object.keys(d["firewall-zones"]);
  const ctl = controlVlan();
  // the control plane: lan (else the first zone that lets the server in); the others keep a zone that stays
  const ctlZone = names.includes("lan") ? "lan"
    : names.find((z) => d["firewall-zones"][z].input === "ACCEPT" && d["firewall-zones"][z].output === "ACCEPT") || names[0] || "";
  const moves = [];
  for (const id of vlanIds()) {
    const v = draft.vlans[id], was = v.firewall || "";
    const to = id === ctl ? ctlZone : names.includes(was) ? was : "";
    if (to !== was) moves.push([id, was, to]);
  }
  const fw = d["firewall-forwardings"].map((f) => `${f.src} → ${f.dest}`).join(", ") || "none";
  if (!confirm("Reset the firewall to the defaults?\n\n" +
    `Zones: ${names.map((z) => `${z} (input ${d["firewall-zones"][z].input}, forward ${d["firewall-zones"][z].forward})`).join(", ")}\n` +
    `Forwardings: ${fw}\n` +
    (moves.length ? `\nVLANs:\n${moves.map(([id, a, b]) => `VLAN ${id}: ${a || "none"} → ${b || "none"}`).join("\n")}\n` : "") +
    "\nAny other zones and forwardings are removed. Save, then Apply, to put it on the APs.")) return;
  draft["firewall-zones"] = d["firewall-zones"];
  draft["firewall-forwardings"] = d["firewall-forwardings"];
  for (const [id, , to] of moves) draft.vlans[id].firewall = to;
  renderVlans(); updateDirty();
  toast("Firewall reset to the defaults: Save to keep it.");
};
$("#zone-add").onclick = () => {
  const z = $("#zone-new").value.trim();
  if (!/^[A-Za-z][A-Za-z0-9_]{0,10}$/.test(z)) return toast("Zone name: a letter, then letters, digits or _ (up to 11)", true);
  if (zones()[z]) return toast(`Zone ${z} already exists`, true);
  // a new zone: the AP itself can't be reached from it, nothing is routed
  zones()[z] = { input: "REJECT", output: "ACCEPT", forward: "REJECT" };
  $("#zone-new").value = "";
  renderVlans(); updateDirty();
};
