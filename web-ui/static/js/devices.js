// SPDX-License-Identifier: AGPL-3.0-only
// The page's script: the Devices tab: APs, addresses, types, status.

"use strict";

// per VLAN with an address (static or dhcp): the AP's mode there (the VLAN's
// by default) and its address: static = its own (empty: the AP only bridges
// that VLAN), dhcp = from the router (on the control plane: the address
// reserved there, the server manages the AP on it)
function devAddresses(d, i) {
  const c = controlVlan();
  const ids = vlanIds().filter((id) => AP_PROTOS.includes(draft.vlans[id].proto) || id === c || apAddress(d, id));
  return `<div class="addr-list">${ids.map((id) => {
    const ctl = id === c, v = draft.vlans[id];
    const mode = apMode(d, id);
    const hint = typeof vlanPrefix(v) === "object" ? v.network : "";
    const pick = mode === "none" ? "" : `<select data-i="${i}" data-mode="${id}" title="how this AP gets its address on VLAN ${id} (default: the VLAN's mode, ${esc(v.proto)})">${
      AP_PROTOS.map((p) => `<option value="${p}"${p === mode ? " selected" : ""}>${p}${p === v.proto ? " (default)" : ""}</option>`).join("")}</select>`;
    let input;
    if (mode === "dhcp" && !ctl && !apAddress(d, id)) {
      input = `<input type="text" disabled placeholder="from the router" title="it gets its address on VLAN ${id} from the router (DHCP)">`;
    } else {
      const title = mode === "dhcp"
        ? `the address the router gives it on VLAN ${id} (reserve it there): required, the server manages it here`
        : `its address on VLAN ${id}${hint ? ` (${hint})` : ""}${ctl ? ": required, the server manages it here" : ": empty = no address, the AP only bridges it"}`;
      input = `<input type="text" data-i="${i}" data-addr="${id}" value="${esc(apAddress(d, id))}"
        placeholder="${ctl ? (mode === "dhcp" ? "required (reserved)" : "required") : "none (bridge only)"}" title="${esc(title)}">`;
    }
    return `<label><span${ctl ? ' class="ctl" title="the control plane: the server manages the AP on this address"' : ""}>VLAN ${id}${ctl ? " ★" : ""}</span>
      ${pick}${input}</label>`;
  }).join("")}</div>`;
}

function renderDevices() {
  $("#dev-table tbody").innerHTML = draft["access-points"].map((d, i) => `<tr>
    <td><input type="text" data-i="${i}" data-k="name" value="${esc(d.name)}" data-prev="${esc(d.name)}"></td>
    <td>${devAddresses(d, i)}</td>
    <td class="dev-type"><div class="type-cell">${devType(d, i)}</div></td>
    <td class="dev-st" data-i="${i}"></td>
    <td class="dev-actions"><div class="dev-buttons">${can("admin") ? `<button data-term="${i}" title="a shell on this AP (as root), like ssh">Terminal</button>` : ""}
      <div><button data-reboot="${i}" title="restart this AP">Reboot</button>
      <button class="icon" data-del="${i}" title="stop managing this AP">✕</button></div></div></td></tr>`).join("");
  // only "reboot": the list is read-only (also from the keyboard, not only the mouse: see body.no-ap-edit)
  if (!can("access-points")) document.querySelectorAll("#dev-table input, #dev-table select").forEach((el) => (el.disabled = true));
  updateDeviceStatus();
  updateTypeChecks();
  markHosts();
}

// The AP's type (its OpenWrt device, which firmware is built for it): shown,
// never typed in. Detect reads it from the AP, only while it has none: once
// set (also by a save still pending) it can't be changed, and the server
// refuses that too (network_config.check_ap_types).
function savedType(d) {
  const old = saved["access-points"].find((x) => x.name === d.name) ||
              saved["access-points"].find((x) => d.host && x.host === d.host);
  return (old && old.type) || "";
}
function devType(d, i) {
  const detect = savedType(d) ? "" : `<button data-detect="${i}" title="read the type from the AP (it can't be changed after saving)">Detect</button>`;
  return `<span class="type-box"><input type="text" value="${esc(d.type || "")}" readonly placeholder="not set" spellcheck="false"
      title="read from the AP (Detect); can't be changed"><span class="type-check" data-typecheck="${i}"></span></span>${detect}`;
}

// ✓ / ✗ next to each AP type: is it a device in OpenWrt's list?
let knownProfiles = null;   // Set of profile ids, once loaded
function typeProblem(type) {
  if (!type || !knownProfiles) return null;
  return knownProfiles.has(type) ? null : `${type} is not an OpenWrt device`;
}
function updateTypeChecks() {
  document.querySelectorAll("#dev-table [data-typecheck]").forEach((s) => {
    const d = draft["access-points"][s.dataset.typecheck];
    const t = d && d.type;
    const bad = typeProblem(t);
    s.textContent = !t || !knownProfiles ? "" : bad ? "✗" : "✓";
    s.className = `type-check ${bad ? "bad-text" : "ok-text"}`;
    s.title = bad ? `${bad} (in the current stable release)` : t && knownProfiles ? "an OpenWrt device" : "";
    s.previousElementSibling.classList.toggle("bad", !!bad);
  });
}
function typeProblems() {
  return draft["access-points"].map((d) => typeProblem(d.type) && `${d.name}: ${typeProblem(d.type)}`).filter(Boolean);
}

// An AP's Status cell: online or offline (and why), then its model, its
// OpenWrt and build, and where it saves its settings.
function devStatus(d, s) {
  if (rebooting[d.host]) return `<span class="dot warn"></span> rebooting…`;
  if (s && !s.online && s.reflashing) {
    return `<span class="dot warn"></span> reflashing…<div class="muted small"
      title="it was flashed: it comes back with a new SSH host key, which is accepted once">new SSH key will be accepted</div>`;
  }
  if (!s) return `<span class="muted">${d.host ? "not checked yet" : "no IP"}</span>`;
  if (!s.online) {
    let html = `<span class="dot"></span> offline<div class="muted small" title="${esc(s.error_detail || s.error || "")}">${esc(s.error || "")}</div>`;
    if (s.host_key_changed && can("admin")) {
      html += `<button class="small-btn" data-forgetkey="${esc(d.name)}" title="only if you reflashed or reset this AP">Forget key</button>`;
    }
    return html;
  }
  const storage = !s.storage ? ""
    : s.storage === "ram" ? `<span class="bad-text" title="the settings partition can't be used (usually: the image is too big for the flash). Every reboot loses the settings.">✗ settings in RAM only</span>`
    : `<span class="ok-text" title="its settings are saved in flash (filesystem: ${esc(s.storage)})">✓ flash</span>`;
  return `<span class="dot on"></span> online <span class="muted">· up ${fmtDur(s.uptime)}</span>
    <div class="small">${esc(s.model || "?")}</div>
    ${s.release ? `<div class="muted small">${esc(s.release)}</div>` : ""}
    <div class="muted small">${[buildTag(s), storage].filter(Boolean).join(" · ")}</div>`;
}

// live status cells (only these are redrawn, so typing in the name / IP isn't disturbed)
const rebooting = {};   // host -> time the reboot was asked
function updateDeviceStatus() {
  if (!draft) return;
  const byHost = new Map(((lastStatus && lastStatus.devices) || []).map((s) => [s.host, s]));
  document.querySelectorAll("#dev-table .dev-st").forEach((td) => {
    const d = draft["access-points"][td.dataset.i];
    if (!d) return;
    const s = byHost.get(d.host);
    const since = rebooting[d.host];
    if (since && s && s.online && s.uptime != null && s.uptime < (Date.now() - since) / 1000 + 5) delete rebooting[d.host];
    const html = devStatus(d, s);
    if (td.innerHTML !== html) td.innerHTML = html;
  });
  document.querySelectorAll("#dev-table [data-reboot], #dev-table [data-term]").forEach((b) => {
    const d = draft["access-points"][b.dataset.reboot ?? b.dataset.term];
    const s = d && byHost.get(d.host);
    b.disabled = !s || !s.online || !!rebooting[d.host];
  });
}
$("#dev-table tbody").addEventListener("input", (ev) => {
  const el = ev.target;
  if (el.dataset.i === undefined || el.dataset.mode !== undefined) return;   // the mode: on change
  if (el.dataset.addr !== undefined) {
    // its address on a VLAN; empty = none there (the AP only bridges it)
    const d = draft["access-points"][el.dataset.i];
    d.addresses = { ...(d.addresses || {}), [el.dataset.addr]: el.value.trim() };
    if (!d.addresses[el.dataset.addr]) delete d.addresses[el.dataset.addr];
    syncHost(d);
    showVlanProblems();
    updateDirty();
    return;
  }
  draft["access-points"][el.dataset.i][el.dataset.k] = el.value.trim();
  if (el.dataset.k === "host" || el.dataset.k === "name") showVlanProblems();
  updateDirty();
});
$("#dev-table tbody").addEventListener("change", (ev) => {
  const el = ev.target;
  if (el.dataset.mode !== undefined) {
    // static / dhcp on a VLAN for this AP: by DHCP it has no address of its own
    // (except on the control plane: the one reserved in the router, the server connects to it)
    const d = draft["access-points"][el.dataset.i], id = el.dataset.mode;
    setApMode(d, id, el.value);
    if (el.value === "dhcp" && id !== controlVlan() && d.addresses) delete d.addresses[id];
    renderDevices();
    showVlanProblems();
    renderVlans();
    updateDirty();
    return;
  }
  // keep wifi "devices" lists pointing at a renamed AP
  if (el.dataset.k !== "name") return;
  const prev = el.dataset.prev, now = el.value.trim();
  if (prev && prev !== now) {
    for (const w of draft["wifi-networks"]) w.devices = (w.devices || []).map((n) => (n === prev ? now : n));
  }
  el.dataset.prev = now;
  renderWifi();
  updateDirty();
});
$("#dev-table tbody").addEventListener("click", async (ev) => {
  const fk = ev.target.closest("[data-forgetkey]");
  if (fk) {
    const name = fk.dataset.forgetkey;
    if (!confirm(`Forget the SSH host key of ${name}?\n\nDo this only if you reflashed or reset it. ` +
                 `Otherwise a changed key can mean something is pretending to be this AP.`)) return;
    try {
      await api("POST", "/api/devices/forget-key", { name });
      toast(`${name}: old key forgotten, its new key is recorded on the next connection.`);
      setTimeout(loadStatus, 1500);
    } catch (e) { toast(e.message, true); }
    return;
  }
  const det = ev.target.closest("[data-detect]");
  if (det) {
    const d = draft["access-points"][det.dataset.detect];
    det.disabled = true;
    try {
      const r = await api("POST", "/api/firmware/detect", { name: d.name, host: d.host });
      d.type = r.type;
      renderDevices();
      updateDirty();
      toast(`${d.name}: ${r.model} (${r.type}). Save to keep it: it can't be changed after that.`);
    } catch (e) { toast(e.message, true); }
    det.disabled = false;
    return;
  }
  const tb = ev.target.closest("[data-term]");
  if (tb) {
    const d = draft["access-points"][tb.dataset.term];
    const savedDev = saved["access-points"].find((x) => x.name === d.name && x.host === d.host);
    if (!savedDev) return toast("Save this AP first, then open its terminal.", true);
    openTerminal(d.name);
    return;
  }
  const rb = ev.target.closest("[data-reboot]");
  if (rb) {
    const d = draft["access-points"][rb.dataset.reboot];
    const savedDev = saved["access-points"].find((x) => x.name === d.name && x.host === d.host);
    if (!savedDev) return toast("Save this AP first, then reboot it.", true);
    if (!confirm(`Reboot ${d.name} (${d.host})?\nIts wifi is off for about a minute.`)) return;
    try {
      await api("POST", "/api/devices/reboot", { name: d.name });
      rebooting[d.host] = Date.now();
      updateDeviceStatus();
      toast(`${d.name} is rebooting.`);
    } catch (e) {
      toast(`Could not reboot ${d.name}: ${e.message}`, true);
    }
    return;
  }
  const del = ev.target.closest("[data-del]");
  if (!del) return;
  const d = draft["access-points"][del.dataset.del];
  if (!confirm(`Stop managing ${d.name} (${d.host})?`)) return;
  draft["access-points"].splice(del.dataset.del, 1);
  for (const w of draft["wifi-networks"]) w.devices = (w.devices || []).filter((n) => n !== d.name);
  renderDevices();
  renderWifi();
  updateDirty();
});
