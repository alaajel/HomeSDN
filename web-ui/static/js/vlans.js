// SPDX-License-Identifier: AGPL-3.0-only
// The page's script: the VLANs tab.

"use strict";

const PROTO_OPTS = [["static", "static (own address)"], ["dhcp", "dhcp (from the router)"], ["none", "none (bridge only)"]];
const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const vlanIds = () => Object.keys(draft.vlans).sort((a, b) => a - b);
// what uses a VLAN, by kind: wifi networks and usteer keep it from being
// deleted; APs with an address on it lose that address when it's deleted
const vlanUsers = (id) => [
  ...draft["wifi-networks"].filter((w) => String(w.vlan) === String(id)).map((w) => ({ kind: "Wi-Fi", name: w.name, blocks: true })),
  ...((draft.usteer || {}).network === `vlan${id}` ? [{ kind: "usteer", name: "", blocks: true }] : []),
  ...draft["access-points"].filter((d) => apAddress(d, id)).map((d) => ({ kind: "AP", name: d.name })),
  ...draft["access-points"].filter((d) => Object.values(d.ports || {}).some((m) => m[id])).map((d) => ({ kind: "ports", name: d.name })),
];
const blockers = (id) => vlanUsers(id).filter((u) => u.blocks);
// "Wi-Fi: home, home_5ghz" / "usteer" / "AP: ap-office, ap-hall"
function usersByKind(users, html = true) {
  const groups = new Map();
  for (const u of users) groups.set(u.kind, [...(groups.get(u.kind) || []), u.name].filter(Boolean));
  return [...groups].map(([kind, names]) => html
    ? `<div><span class="kind">${esc(kind)}</span> ${esc(names.join(", "))}</div>`
    : `${kind}${names.length ? `: ${names.join(", ")}` : ""}`).join(html ? "" : "; ");
}

const ip2n = (s) => s.split(".").reduce((a, x) => a * 256 + Number(x), 0);
const n2ip = (n) => [24, 16, 8, 0].map((b) => Math.floor(n / 2 ** b) % 256).join(".");
// "192.168.0.0/24" -> {net, bcast, cidr} as numbers, or an error string
function vlanPrefix(v) {
  const m = /^([\d.]+)\/(\d{1,2})$/.exec(v.network || "");
  if (!m || !IPV4.test(m[1]) || Number(m[2]) > 32) return "its network needs the prefix length, e.g. 192.168.0.0/24";
  const size = 2 ** (32 - Number(m[2]));
  const net = ip2n(m[1]);
  if (net % size) return `${v.network} is not a network: it would be ${n2ip(net - (net % size))}/${m[2]}`;
  return { net, bcast: net + size - 1, cidr: v.network };
}
const inPrefix = (p, ip) => IPV4.test(ip || "") && ip2n(ip) > p.net && ip2n(ip) < p.bcast;

// the control-plane VLAN ("control-vlan", 1 when not set): the APs' addresses are on it
const controlVlan = () => String(draft["control-vlan"] ?? "1");

// every AP's addresses ("addresses": VLAN id -> address): one on the control
// plane (its "host", the server manages it there), and any on other static VLANs
function hostProblems() {
  const c = controlVlan();
  const out = [];
  for (const d of draft["access-points"]) {
    const own = d.addresses || {};
    if (!own[c]) out.push(`${d.name}: needs an address on VLAN ${c} (the control plane)`);
    for (const [id, m] of Object.entries(d.proto || {})) {
      const v = draft.vlans[id];
      if (!v) out.push(`${d.name}: mode for VLAN ${id}, which doesn't exist`);
      else if (!AP_PROTOS.includes(v.proto)) out.push(`${d.name}: VLAN ${id} is ${v.proto} (only bridged): no ${m} on it`);
    }
    for (const [id, a] of Object.entries(own)) {
      const v = draft.vlans[id];
      if (!v) { out.push(`${d.name}: address for VLAN ${id}, which doesn't exist`); continue; }
      if (!AP_PROTOS.includes(v.proto)) { out.push(`${d.name}: VLAN ${id} is ${v.proto}: no addresses on it`); continue; }
      if (apMode(d, id) === "dhcp") {
        // its address from the router: only the control plane's is kept (reserve it there, the server connects to it)
        if (id !== c) out.push(`${d.name}: VLAN ${id} is dhcp on this AP: no address of its own (pick static)`);
        else if (!IPV4.test(a)) out.push(`${d.name}: ${a} is not an IPv4 address (VLAN ${id})`);
        continue;
      }
      if (!hasPrefix(v)) { out.push(`${d.name}: a static address on VLAN ${id} needs the VLAN's network and gateway (VLANs page)`); continue; }
      const p = vlanPrefix(v);
      if (typeof p === "string") continue;
      if (!inPrefix(p, a)) out.push(`${d.name}: ${a} is not an address in VLAN ${id} (${p.cidr})`);
      else if (a === v.gateway) out.push(`${d.name}: ${a} is VLAN ${id}'s gateway`);
    }
  }
  // two APs can't share an address on a VLAN
  for (const id of vlanIds()) {
    const seen = new Map();
    for (const d of draft["access-points"]) {
      const a = apAddress(d, id);
      if (a && seen.has(a)) out.push(`VLAN ${id}: ${seen.get(a)} and ${d.name} both have ${a}`);
      if (a) seen.set(a, d.name);
    }
  }
  return out;
}
// the AP's address on a VLAN ("" = none: the AP only bridges it)
const apAddress = (d, id) => (d.addresses || {})[id] || "";
// what an AP can pick on a VLAN that isn't none: its own address, or one from the router
const AP_PROTOS = ["static", "dhcp"];
// the AP's mode on a VLAN: its own ("proto": {id: "dhcp"}), else the VLAN's; "none" on a none VLAN
function apMode(d, id) {
  const base = (draft.vlans[id] || {}).proto;
  if (!AP_PROTOS.includes(base)) return "none";
  const own = (d.proto || {})[id];
  return AP_PROTOS.includes(own) ? own : base;
}
// set it: kept only when it differs from the VLAN's mode
function setApMode(d, id, mode) {
  d.proto = { ...(d.proto || {}), [id]: mode };
  if (mode === (draft.vlans[id] || {}).proto) delete d.proto[id];
  if (!Object.keys(d.proto).length) delete d.proto;
}
// a network and gateway: always on static, optional on dhcp (for APs that pick static there)
const hasPrefix = (v) => v.proto === "static" || (v.proto === "dhcp" && !!(v.network || v.gateway));
// "host" (what the server connects to) is the address on the control plane
function syncHost(d) {
  d.host = apAddress(d, controlVlan());
}
// the AP names: the server's rules (they become hostnames), and no two the same
function apNameProblems() {
  const names = deviceNames();
  return [...new Set(names.flatMap((n) => !AP_NAME.test(n || "") ? [`AP name "${n}": letters, digits, - and _ only (up to 63, no spaces)`]
    : names.filter((x) => x === n).length > 1 ? [`two APs are called ${n}`] : []))];
}
function markHosts() {
  const names = deviceNames();
  document.querySelectorAll('#dev-table input[data-k="name"]').forEach((el) => {
    const n = names[el.dataset.i] ?? "";
    const why = !AP_NAME.test(n) ? "letters, digits, - and _ only (up to 63, no spaces)"
      : names.filter((x) => x === n).length > 1 ? `another AP is called ${n}` : "";
    el.classList.toggle("bad", !!why);
    el.title = why;
  });
  const probs = hostProblems();
  document.querySelectorAll("#dev-table input[data-addr]").forEach((el) => {
    const d = draft["access-points"][el.dataset.i];
    const id = el.dataset.addr;
    el.classList.toggle("bad", !!d && probs.some((m) => m.startsWith(`${d.name}:`) &&
      (m.includes(`VLAN ${id} `) || m.includes(`VLAN ${id}'`) || m.includes(`VLAN ${id}:`) || m.includes(`VLAN ${id} (`) || m.includes(`VLAN ${id})`))));
  });
}

// the same rules as network/vlans.py (the server checks them again)
function vlanProblems() {
  const out = [];
  const c = controlVlan();
  if (!draft.vlans[c]) out.push(`VLAN ${c} is the control plane: pick another one before removing it`);
  for (const id of vlanIds()) {
    const v = draft.vlans[id];
    if (v.firewall && !zones()[v.firewall]) out.push(`VLAN ${id}: firewall zone ${v.firewall} doesn't exist`);
    if (id === c && !v.firewall) out.push(`VLAN ${id} is the control plane: it needs a firewall zone`);
    if (id === c && v.proto === "none") out.push(`VLAN ${id} is the control plane: it needs an address (static or dhcp), not none`);
    if (v.proto === "none" && (draft.usteer || {}).network === `vlan${id}`) out.push(`VLAN ${id}: usteer talks on it, so it needs static or dhcp (or pick another VLAN on the Roaming tab)`);
    if (hasPrefix(v)) {
      const p = vlanPrefix(v);
      if (typeof p === "string") out.push(`VLAN ${id}: ${p}`);
      else if (!inPrefix(p, v.gateway)) out.push(`VLAN ${id}: gateway ${v.gateway || "(empty)"} is not an address in ${p.cidr}`);
    }
    if (/\n/.test(v.description || "")) out.push(`VLAN ${id}: the description must be one line`);
  }
  return [...out, ...portProblems()];
}

function apAddressList(id) {
  const list = draft["access-points"].map((d) => apAddress(d, id)).filter(Boolean);
  return `<div class="muted small" title="${esc(draft["access-points"].map((d) => `${d.name}: ${apAddress(d, id) || "no address (bridge only)"}`).join("\n"))}">${
    list.length ? `APs: ${esc(list.join(", "))}` : "no AP has an address here"}</div>`;
}

// the control-plane dropdown (its labels have the descriptions)
function renderVlanControl() {
  $("#vlan-control").innerHTML = vlanIds().map((id) => {
    const v = draft.vlans[id];
    return `<option value="${id}"${id === controlVlan() ? " selected" : ""}>VLAN ${id}${v.description ? ` · ${esc(v.description)}` : ""}</option>`;
  }).join("");
}

function renderVlans() {
  const edit = can("vlans");
  const dis = edit ? "" : " disabled";
  $("#vlan-add").hidden = $("#vlan-new-id").hidden = !edit;
  $("#vlan-control").disabled = !edit;
  renderVlanControl();
  $("#vlan-table tbody").innerHTML = vlanIds().map((id) => {
    const v = draft.vlans[id];
    const users = vlanUsers(id);
    const ip = AP_PROTOS.includes(v.proto);         // network / gateway: required on static, optional on dhcp
    const chk = hasPrefix(v);
    const opt = v.proto === "dhcp" ? "optional: for APs set to static · " : "";
    const ctl = id === controlVlan();
    const del = ctl ? `<span class="muted" title="the control plane: pick another one to remove this">🔒</span>`
      : blockers(id).length ? `<button class="icon" disabled title="used by ${esc(usersByKind(blockers(id), false))}: move them to another VLAN first">✕</button>`
      : `<button class="icon" data-vdel="${id}" title="delete"${dis}>✕</button>`;
    return `<tr>
      <td><b>${id}</b>${ctl ? ' <span class="ctl-tag" title="the control plane">control</span>' : ""}</td>
      <td><input type="text" data-v="${id}" data-k="description" value="${esc(v.description || "")}"${dis}></td>
      <td><select data-v="${id}" data-k="proto"${dis}>${options(PROTO_OPTS.filter(([p]) => !ctl || p !== "none"), v.proto)}</select></td>
      <td><div class="vlan-net">
        <label><span>network</span><input type="text" data-v="${id}" data-k="network" value="${esc(v.network || "")}" placeholder="${opt ? "optional" : "192.168.x.0/24"}"
          title="${opt}the network with its prefix, e.g. 192.168.x.0/24"${ip ? "" : " disabled"}${dis}
          class="${chk && typeof vlanPrefix(v) === "string" ? "bad" : ""}"></label>
        <label><span>gateway</span><input type="text" data-v="${id}" data-k="gateway" value="${esc(v.gateway || "")}" placeholder="${opt ? "optional" : "192.168.x.1"}"
          title="${opt}the router's address on it"${ip ? "" : " disabled"}${dis}
          class="${chk && !IPV4.test(v.gateway || "") ? "bad" : ""}"></label>
        ${ip ? apAddressList(id) : ""}</div></td>
      <td>${zoneSelect(id, v, ctl, dis)}</td>
      <td><div class="vlan-rules">
        <label title="the LAN ports carry it without a tag (at most one VLAN)"><input type="checkbox" data-v="${id}" data-k="lan-untagged" ${v["lan-untagged"] ? "checked" : ""}${dis}> LAN untagged</label>
        <label title="the uplink carries it with a tag (off: untagged, at most one VLAN)"><input type="checkbox" data-v="${id}" data-k="wan-is-tagged" ${v["wan-is-tagged"] ? "checked" : ""}${dis}> WAN tagged</label>
      </div></td>
      <td class="small used-by">${users.length ? usersByKind(users) : '<span class="muted">nothing</span>'}</td>
      <td class="vlan-del">${del}</td>
    </tr>`;
  }).join("");
  // who the LAN untagged / WAN tagged columns are for
  const own = draft["access-points"].filter((d) => d.ports).map((d) => d.name);
  const rest = draft["access-points"].length - own.length;
  $("#vlan-rules-note").textContent = !draft["access-points"].length ? "LAN untagged and WAN tagged: the port rules every AP will follow."
    : !own.length ? `LAN untagged and WAN tagged: the port rules for all ${rest} AP${rest === 1 ? "" : "s"} (none has a custom port config).`
    : `LAN untagged and WAN tagged: the port rules for ${rest} AP${rest === 1 ? "" : "s"}. ` +
      `${own.join(", ")} ${own.length === 1 ? "has its own" : "have their own"} (custom port configs below; ` +
      `their WAN port still follows these).`;
  renderZones();
  renderPorts();
  showVlanProblems();
}
function showVlanProblems() {
  const probs = [...vlanProblems(), ...hostProblems()];
  $("#vlan-problems").hidden = !probs.length;
  $("#vlan-problems").textContent = probs.join("; ");
  // the Devices tab: its own problems (the AP names and addresses), not only red outlines
  const devProbs = [...apNameProblems(), ...hostProblems()];
  $("#dev-problems").hidden = !devProbs.length;
  $("#dev-problems").textContent = devProbs.join("; ");
  markHosts();
}

// the control-plane VLAN: picked from the dropdown above the table, after a confirm
$("#vlan-control").addEventListener("change", (ev) => {
  const id = ev.target.value, v = draft.vlans[id];
  if (!v || id === controlVlan()) return;
  const ok = confirm(`Make VLAN ${id} the control plane?\n\nThe server then manages the APs by their address on VLAN ${id} ` +
    `(Devices tab: every AP needs one), and must be able to reach them there, or they are cut off until reset.` +
    `\n\nNew firmware images are then built for VLAN ${id}: rebuild before flashing.` +
    (v.proto === "none" ? `\n\nIt is switched to dhcp (the APs get their address from the router).` : ""));
  if (!ok) return renderVlans();          // back to the current one
  if (v.proto === "none") v.proto = "dhcp";
  if (!v.firewall) {
    v.firewall = Object.keys(zones()).find((z) => zones()[z].input === "ACCEPT") || Object.keys(zones())[0] || "";
  }
  draft["control-vlan"] = id;
  for (const d of draft["access-points"]) syncHost(d);
  renderVlans(); renderWifi(); renderSteer(); renderDevices(); updateDirty();
});

function onVlanEdit(ev) {
  const el = ev.target;
  const id = el.dataset.v;
  if (!id || !el.dataset.k) return;
  const v = draft.vlans[id];
  const k = el.dataset.k;
  if (k === "lan-untagged") {
    // only one VLAN can be untagged on the LAN ports: the others become tagged
    if (el.checked) for (const o of vlanIds()) draft.vlans[o]["lan-untagged"] = false;
    v[k] = el.checked;
  } else if (k === "wan-is-tagged") {
    // only one VLAN can be untagged on the uplink: the others become tagged
    if (!el.checked) for (const o of vlanIds()) draft.vlans[o]["wan-is-tagged"] = true;
    v[k] = el.checked;
  } else {
    if (k === "proto" && el.value === "none" && v.proto !== "none") {
      // only bridged from now on: no network, gateway, firewall zone, AP addresses or AP modes on it
      // (the control plane can't be none)
      const had = draft["access-points"].filter((d) => apAddress(d, id)).map((d) => `${d.name} ${apAddress(d, id)}`);
      if (!confirm(`Switch VLAN ${id} to none (only bridged)?\n\nThis removes its network${v.network ? ` (${v.network})` : ""}, ` +
                   `gateway${v.gateway ? ` (${v.gateway})` : ""} and firewall zone${v.firewall ? ` (${v.firewall})` : ""}` +
                   (had.length ? `, and the APs' addresses on it:\n${had.join("\n")}` : "."))) return renderVlans();
      delete v.network; delete v.gateway;
      v.firewall = "";
      for (const d of draft["access-points"]) {
        if (d.addresses) delete d.addresses[id];
        if (d.proto) { delete d.proto[id]; if (!Object.keys(d.proto).length) delete d.proto; }
      }
    } else if (k === "proto" && v.proto === "static" && el.value === "dhcp" && id !== controlVlan()) {
      // the APs that follow the VLAN get their address from the router now: their own goes
      // (the ones set to static on the Devices page keep theirs; the control plane keeps all: they're reservations)
      const follow = draft["access-points"].filter((d) => apAddress(d, id) && !(d.proto || {})[id]);
      if (follow.length && !confirm(`Switch VLAN ${id} to dhcp?\n\nThese APs then get their address from the router, ` +
          `so their own is removed (set an AP to static on the Devices page to keep it):\n` +
          follow.map((d) => `${d.name} ${apAddress(d, id)}`).join("\n"))) return renderVlans();
      for (const d of follow) delete d.addresses[id];
    }
    v[k] = el.value.trim();
    if (k === "proto") {
      // an AP's own mode that is now the VLAN's anyway isn't kept
      for (const d of draft["access-points"]) if (d.proto && d.proto[id]) setApMode(d, id, d.proto[id]);
    }
    // a gateway typed into an empty network: suggest its /24
    if (k === "gateway" && !v.network && IPV4.test(v.gateway)) {
      v.network = `${v.gateway.split(".").slice(0, 3).join(".")}.0/24`;
      const n = $(`#vlan-table input[data-v="${id}"][data-k="network"]`);
      if (n) n.value = v.network;
    }
  }
  // re-render on change only (typing keeps the focus); the wifi VLAN lists use the descriptions.
  // A text box leaving focus doesn't redraw this table: a click that made it leave (e.g. on ✕)
  // would land on a button that's gone; only its row's checks are updated
  if (ev.type === "change" && el.type === "text") {
    const net = $(`#vlan-table input[data-v="${id}"][data-k="network"]`), gw = $(`#vlan-table input[data-v="${id}"][data-k="gateway"]`);
    if (draft.vlans[id] && net && gw) {
      const chk = hasPrefix(draft.vlans[id]);
      net.classList.toggle("bad", chk && typeof vlanPrefix(draft.vlans[id]) === "string");
      gw.classList.toggle("bad", chk && !IPV4.test(draft.vlans[id].gateway || ""));
    }
    renderVlanControl(); renderZones(); renderPorts(); showVlanProblems(); renderWifi(); renderSteer(); renderDevices();
  } else if (ev.type === "change") { renderVlans(); renderWifi(); renderSteer(); renderDevices(); }
  else showVlanProblems();
  updateDirty();
}
$("#vlan-table tbody").addEventListener("input", onVlanEdit);
$("#vlan-table tbody").addEventListener("change", onVlanEdit);
$("#vlan-table tbody").addEventListener("click", (ev) => {
  const b = ev.target.closest("[data-vdel]");
  if (!b) return;
  const id = b.dataset.vdel;
  if (id === controlVlan() || blockers(id).length) return;
  if (!confirm(`Delete VLAN ${id} (${draft.vlans[id].description || "no description"})?`)) return;
  delete draft.vlans[id];
  for (const d of draft["access-points"]) {
    if (d.addresses) delete d.addresses[id];
    if (d.proto) { delete d.proto[id]; if (!Object.keys(d.proto).length) delete d.proto; }
    for (const modes of Object.values(d.ports || {})) delete modes[id];
  }
  renderVlans(); renderWifi(); renderSteer(); renderDevices(); updateDirty();
});
// Enter in the "new VLAN id" / "zone name" box adds it, like the button next to it
for (const [box, btn] of [["#vlan-new-id", "#vlan-add"], ["#zone-new", "#zone-add"]]) {
  $(box).addEventListener("keydown", (ev) => { if (ev.key === "Enter") { ev.preventDefault(); $(btn).click(); } });
}
// Custom port configs: an AP's own ports ("ports" in network.json: {port: {VLAN id: "u" or "t"}}),
// instead of the VLANs' rules (lan-untagged, wan-is-tagged). Its ports are read from the AP
// (GET /api/devices/ports); the server checks the same as portProblems (vlans.port_problems).
