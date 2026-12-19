// SPDX-License-Identifier: AGPL-3.0-only
// The page's script: custom port configs (Devices > Ports): per-AP ports and the AP's own VLANs.

"use strict";

const portLayouts = {};    // AP name -> {switch, device, ports: [{name, role, link, speed}], time} or {error}
const portLoading = {};    // AP name -> a read is on its way

// how the VLANs' rules put a VLAN on a port of this role (vlans.rule_mode)
const ruleMode = (v, role) => (role === "wan" ? (v["wan-is-tagged"] ? "t" : "u") : (v["lan-untagged"] ? "u" : "t"));
// a port's role on this AP ("wan" / "lan"), from its ports as read (null: not read yet)
function portRole(name, port) {
  const lay = portLayouts[name];
  const p = lay && lay.ports && lay.ports.find((x) => x.name === port);
  return p ? p.role : null;
}

function portProblems() {
  const out = [];
  const c = controlVlan();
  for (const d of draft["access-points"]) {
    for (const id of Object.keys(d["own-vlans"] || {})) {
      if (draft.vlans[id]) out.push(`${d.name}: VLAN ${id} is one of its own VLANs and a VLAN of every AP: give one of them another id`);
    }
    if (!d.ports) continue;
    for (const [port, modes] of Object.entries(d.ports)) {
      // the WAN port follows the rules (what's stored there doesn't count)
      if (portRole(d.name, port) === "wan") continue;
      const untagged = Object.keys(modes).filter((v) => modes[v] === "u");
      if (untagged.length > 1) out.push(`${d.name}: port ${port} has ${untagged.length} untagged VLANs (${untagged.join(", ")}): at most one`);
      for (const v of Object.keys(modes)) if (!draft.vlans[v] && !(d["own-vlans"] || {})[v]) out.push(`${d.name}: port ${port} has VLAN ${v}, which doesn't exist`);
    }
    // the control plane must be on some port (the WAN port always has it, as the rules set it)
    const lay = portLayouts[d.name];
    if (lay && lay.ports && !lay.ports.some((p) => p.role === "wan") &&
        !Object.values(d.ports).some((m) => m[c])) {
      out.push(`${d.name}: VLAN ${c} (the control plane) is on none of its ports, so the server couldn't reach it`);
    }
  }
  return out;
}

// what the rules would set on the LAN ports: the start of a new custom config (the WAN port
// isn't in it: it always follows the rules)
function rulePorts(layout) {
  const out = {};
  for (const p of layout.ports) {
    if (p.role === "wan") continue;
    out[p.name] = {};
    for (const id of vlanIds()) out[p.name][id] = ruleMode(draft.vlans[id], p.role);
  }
  return out;
}

async function readPorts(name) {
  portLoading[name] = true;
  renderPorts();
  try {
    portLayouts[name] = { ...(await api("GET", `/api/devices/ports?name=${encodeURIComponent(name)}`)), time: Date.now() };
  } catch (e) {
    portLayouts[name] = { error: e.message };
  }
  delete portLoading[name];
  renderPorts();
  return portLayouts[name];
}

const SWITCH_NAMES = { swconfig: "swconfig switch", dsa: "DSA switch", nic: "network ports (no switch)" };
const fmtSpeed = (mb) => (mb >= 1000 ? `${mb / 1000}G` : `${mb}M`);

function renderPorts() {
  const edit = can("vlans");
  const custom = draft["access-points"].filter((d) => d.ports);
  const others = draft["access-points"].filter((d) => !d.ports && saved["access-points"].some((x) => x.name === d.name));
  $("#port-add-box").hidden = !edit || !others.length;
  $("#port-add-ap").innerHTML = others.map((d) => `<option value="${esc(d.name)}">${esc(d.name)}</option>`).join("");
  // read each one's ports once (the layout and the links), when the page is drawn
  for (const d of custom) if (!portLayouts[d.name] && !portLoading[d.name]) readPorts(d.name);
  $("#port-configs").innerHTML = custom.map((d) => {
    const lay = portLayouts[d.name];
    const known = lay && lay.ports ? lay.ports : [];
    // the AP's ports, then any in the config that the AP doesn't have (any more)
    const ports = [...known, ...Object.keys(d.ports).filter((p) => !known.some((k) => k.name === p))
      .map((p) => ({ name: p, role: "", missing: !!(lay && lay.ports) }))];
    const where = portLoading[d.name] ? "reading its ports…"
      : !lay ? "" : lay.error ? `<span class="bad-text">ports not read: ${esc(lay.error)}</span> <span class="muted small">(read-only until they are: which port is WAN isn't known)</span>`
      : `${esc(SWITCH_NAMES[lay.switch] || lay.switch)}${lay.device ? ` (${esc(lay.device)})` : ""} · read ${fmtAge(Date.now() - lay.time)}`;
    // editable only once its ports are read: until then it isn't known which one is WAN
    // (where the control plane is locked)
    const ready = !!(lay && lay.ports);
    const head = ports.map((p) => {
      const link = p.link === true ? `<span class="dot on"></span>${p.speed ? fmtSpeed(p.speed) : "up"}`
        : p.link === false ? `<span class="dot"></span>down` : "";
      return `<th class="${p.missing ? "bad-text" : ""}" title="${p.missing ? "not on this AP: set it to – everywhere to remove it" : esc(p.role ? `${p.role} port` : "")}">
        ${esc(p.name)}${p.role && p.role !== p.name ? `<div class="muted small">${esc(p.role)}</div>` : ""}<div class="small port-link">${link}</div></th>`;
    }).join("");
    const own = d["own-vlans"] || {};
    const OWN = { proto: "none", "lan-untagged": false, "wan-is-tagged": true };   // how Apply sets one up (vlans.ap_network)
    const ids = [...vlanIds(), ...Object.keys(own).sort((a, b) => a - b)];
    const rows = ids.map((id) => {
      const mine = id in own && !draft.vlans[id];
      const v = mine ? { ...OWN, description: own[id].description || "" } : draft.vlans[id];
      const ctl = id === controlVlan();
      return `<tr${mine ? ' class="own-vlan"' : ""}><th scope="row">VLAN ${id}${ctl ? " ★" : ""}${mine
        ? ` <span class="ctl-tag" title="a VLAN only ${esc(d.name)} has">only ${esc(d.name)}</span><input type="text" class="own-desc" value="${esc(v.description)}"
            placeholder="description" aria-label="description of VLAN ${id}" data-owndescof="${esc(d.name)}" data-vlan="${id}" maxlength="64"${edit ? "" : " disabled"}>`
        : v.description ? `<div class="muted small">${esc(v.description)}</div>` : ""}</th>${
        ports.map((p) => {
          const rule = p.role ? ruleMode(v, p.role) : "";
          if (p.role === "wan") {
            // locked: the uplink, every VLAN as the rules set it (Apply ignores anything else)
            return `<td><span class="port-mode-fixed mode-${rule}" title="${mine ? "the WAN port (the uplink) carries the AP's own VLANs tagged, to your router"
              : `the WAN port (the uplink) follows the rules above: ${rule === "u" ? "untagged" : "tagged (a trunk)"}`}. The server reaches the AP through it, so it can't be changed here.">🔒 ${rule.toUpperCase()}</span></td>`;
          }
          const m = (d.ports[p.name] || {})[id] || "";
          const diff = !mine && rule && m !== rule;     // (not highlighted: the rule is in its tooltip)
          return `<td><select class="port-mode${m ? ` mode-${m}` : ""}${diff ? " differs" : ""}" data-pap="${esc(d.name)}" data-pport="${esc(p.name)}" data-pvlan="${id}"
            aria-label="VLAN ${id} on port ${esc(p.name)}"${diff ? ` title="the rules: ${rule === "u" ? "untagged" : "tagged"}"` : ""}${edit && ready ? "" : " disabled"}>${
            options([["", "–"], ["u", "U"], ["t", "T"]], m)}</select></td>`;
        }).join("")}<td class="own-del">${mine && edit ? `<button class="icon" data-owndel="${esc(d.name)}" data-vlan="${id}"
          title="remove this VLAN from ${esc(d.name)}">✕</button>` : ""}</td></tr>`;
    }).join("");
    return `<div class="port-card">
      <div class="port-card-head"><b>${esc(d.name)}</b><span class="muted small">${where}</span>
        <div class="right">${edit && ready ? `<span class="own-add"><input type="number" min="1" max="4094" placeholder="id (1-4094)"
            aria-label="id of a VLAN only ${esc(d.name)} has" data-ownid="${esc(d.name)}">
            <button data-ownadd="${esc(d.name)}" title="a VLAN only ${esc(d.name)} has: bridged, tagged on its WAN port; set its LAN ports below">Add VLAN</button></span>` : ""}
          ${edit ? `<button data-pread="${esc(d.name)}" title="read its ports and their links again">Read ports again</button>
          <button data-pdel="${esc(d.name)}" title="back to the rules above">Remove</button>` : ""}</div></div>
      <div class="table-wrap"><table class="port-grid"><thead><tr><th></th>${head}<th></th></tr></thead><tbody>${rows}</tbody></table></div>
    </div>`;
  }).join("") || `<p class="muted small">None: every AP follows the rules above.</p>`;
  const probs = portProblems();
  $("#port-problems").hidden = !probs.length;
  $("#port-problems").textContent = probs.join("; ");
}

$("#port-add").onclick = async () => {
  const name = $("#port-add-ap").value;
  const d = draft["access-points"].find((x) => x.name === name);
  if (!d || d.ports) return;
  $("#port-add").disabled = true;
  const lay = await readPorts(name);
  $("#port-add").disabled = false;
  if (lay.error) return toast(`${name}: can't read its ports: ${lay.error}`, true);
  if (!lay.ports.length) return toast(`${name}: no ports found on it`, true);
  d.ports = rulePorts(lay);
  renderVlans(); updateDirty();
  toast(`${name} has its own port config now, as the rules set it: change what you need, then Save.`);
};
$("#port-configs").addEventListener("input", (ev) => {
  const el = ev.target;
  if (el.dataset.owndescof === undefined) return;
  const d = draft["access-points"].find((x) => x.name === el.dataset.owndescof);
  if (!d || !(d["own-vlans"] || {})[el.dataset.vlan]) return;
  d["own-vlans"][el.dataset.vlan].description = el.value.trim();
  updateDirty();
});
$("#port-configs").addEventListener("change", (ev) => {
  const el = ev.target;
  if (el.dataset.owndescof !== undefined) return;
  if (el.dataset.pap === undefined) return;
  const d = draft["access-points"].find((x) => x.name === el.dataset.pap);
  if (!d || !d.ports) return;
  const port = el.dataset.pport, id = el.dataset.pvlan;
  const modes = d.ports[port] || (d.ports[port] = {});
  const c = controlVlan(), role = portRole(d.name, port);
  if (el.value === "u") {
    // one untagged VLAN per port (the WAN port has no choices: it follows the rules)
    const other = Object.keys(modes).find((o) => o !== id && modes[o] === "u");
    if (other && !confirm(`VLAN ${other}${other === c ? " (the control plane)" : ""} is untagged on port ${port}.\n\n` +
        `Make VLAN ${id} untagged there instead? VLAN ${other} becomes tagged.` +
        (other === c ? `\n\nA computer plugged in there then reaches the control plane only with a tag.` : ""))) {
      el.value = modes[id] || "";
      return;
    }
    if (other) modes[other] = "t";
  }
  // the control plane taken off its last port (an AP without a WAN port): ask first
  if (id === c && !el.value && role !== "wan" && !(portLayouts[d.name] || { ports: [] }).ports.some((p) => p.role === "wan") &&
      !Object.entries(d.ports).some(([p, m]) => p !== port && m[c]) &&
      !confirm(`This is the last port with VLAN ${c}, the control plane.\n\nWithout it the server can't reach ${d.name}: saving is refused until it's on a port again.`)) {
    el.value = modes[id] || "";
    return;
  }
  if (el.value) modes[id] = el.value;
  else delete modes[id];
  // a port the AP doesn't have, now on no VLAN: gone from the config
  const lay = portLayouts[d.name];
  if (!Object.keys(modes).length && lay && lay.ports && !lay.ports.some((p) => p.name === port)) delete d.ports[port];
  renderPorts(); showVlanProblems(); updateDirty();
});
$("#port-configs").addEventListener("click", async (ev) => {
  const oa = ev.target.closest("[data-ownadd]");
  if (oa) {
    const d = draft["access-points"].find((x) => x.name === oa.dataset.ownadd);
    const id = String(Number($(`[data-ownid="${CSS.escape(d.name)}"]`).value));
    if (!/^\d+$/.test(id) || id < 1 || id > 4094) return toast("VLAN id must be a number from 1 to 4094", true);
    if (draft.vlans[id]) return toast(`VLAN ${id} is already a VLAN of every AP (the table above)`, true);
    if ((d["own-vlans"] || {})[id]) return toast(`${d.name} already has VLAN ${id}`, true);
    d["own-vlans"] = { ...(d["own-vlans"] || {}), [id]: { description: "" } };
    renderPorts(); showVlanProblems(); updateDirty();
    toast(`VLAN ${id} added to ${d.name} only: give it a description and pick its LAN ports (its WAN port carries it tagged), then Save.`);
    return;
  }
  const od = ev.target.closest("[data-owndel]");
  if (od) {
    const d = draft["access-points"].find((x) => x.name === od.dataset.owndel), id = od.dataset.vlan;
    if (!confirm(`Remove VLAN ${id} from ${d.name}?\n\nIts ports there stop carrying it (when applied).`)) return;
    delete d["own-vlans"][id];
    if (!Object.keys(d["own-vlans"]).length) delete d["own-vlans"];
    for (const modes of Object.values(d.ports || {})) delete modes[id];
    renderPorts(); showVlanProblems(); updateDirty();
    return;
  }
  const rd = ev.target.closest("[data-pread]");
  if (rd) {
    const lay = await readPorts(rd.dataset.pread);
    const d = draft["access-points"].find((x) => x.name === rd.dataset.pread);
    // a port it has now that the config doesn't: on no VLAN until set
    if (d && d.ports && lay.ports) {
      for (const p of lay.ports) if (!d.ports[p.name]) d.ports[p.name] = {};
      renderPorts(); updateDirty();
    }
    return;
  }
  const del = ev.target.closest("[data-pdel]");
  if (!del) return;
  const d = draft["access-points"].find((x) => x.name === del.dataset.pdel);
  const mine = Object.keys(d ? d["own-vlans"] || {} : {});
  if (!d || !confirm(`Remove the custom port config of ${d.name}?\n\nIts ports then follow the rules above again (when applied).` +
      (mine.length ? `\n\nIts own VLAN${mine.length > 1 ? "s" : ""} (${mine.join(", ")}) go${mine.length > 1 ? "" : "es"} too.` : ""))) return;
  delete d.ports;
  delete d["own-vlans"];
  renderVlans(); updateDirty();
});

$("#vlan-add").onclick = () => {
  const id = String(Number($("#vlan-new-id").value));
  if (!/^\d+$/.test(id) || id < 1 || id > 4094) return toast("VLAN id must be a number from 1 to 4094", true);
  if (draft.vlans[id]) return toast(`VLAN ${id} already exists`, true);
  // an AP's own VLAN with this id (its custom port config): it becomes a VLAN of every AP; the AP keeps
  // its ports for it (they're by VLAN id), the others get it as any new VLAN
  const owners = draft["access-points"].filter((d) => (d["own-vlans"] || {})[id]);
  if (owners.length) {
    const names = owners.map((d) => d.name).join(", ");
    if (!confirm(`VLAN ${id} is ${owners.length > 1 ? "an own VLAN of" : "the own VLAN of"} ${names} (custom port configs).\n\n` +
                 `Make it a VLAN of every AP? ${names} keep${owners.length > 1 ? "" : "s"} its ports for it; the other APs get it ` +
                 `like any new VLAN (by the port rules, or on the WAN port only with a custom port config).`)) return;
  }
  const desc = owners.map((d) => d["own-vlans"][id].description).find(Boolean) || "";
  for (const d of owners) {
    delete d["own-vlans"][id];
    if (!Object.keys(d["own-vlans"]).length) delete d["own-vlans"];
  }
  // a new VLAN: tagged everywhere, no address on the APs
  draft.vlans[id] = { description: desc, "wan-is-tagged": true, "lan-untagged": false, proto: "none", firewall: "",
                      gateway: "", network: "" };
  $("#vlan-new-id").value = "";
  renderVlans(); renderWifi(); renderSteer(); updateDirty();
  if (owners.length) toast(`VLAN ${id} is a VLAN of every AP now; ${owners.map((d) => d.name).join(", ")} kept ${owners.length > 1 ? "their" : "its"} ports for it. Save to keep it.`);
};
