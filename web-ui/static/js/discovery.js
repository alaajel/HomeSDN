// SPDX-License-Identifier: AGPL-3.0-only
// The page's script: discovery: APs built here, found by multicast, to adopt.

"use strict";

const discNames = {};          // address -> the name typed for it (kept across refreshes)
let discLastEvent = 0;         // the newest event seen: a newer "moved" / "adopted" reloads the config
const AP_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/;

async function loadDiscovery() {
  // (not before the config: it needs the control plane; init loads it once the config is there)
  if (!can("access-points") || !draft) return;
  let d;
  try { d = await api("GET", "/api/discovery"); } catch (e) { return; }
  renderDiscovery(d);
  // an AP followed to its new DHCP address (or adopted elsewhere): show the saved config, unless edits are open
  const fresh = d.events.filter((e) => e.time > discLastEvent);
  if (discLastEvent && fresh.some((e) => / moved from | adopted at /.test(e.text)) && $("#savebar").hidden) {
    try { saved = await api("GET", "/api/config"); draft = clone(saved); renderAll(); } catch (e) { /* next time */ }
  }
  if (d.events.length) discLastEvent = Math.max(discLastEvent || 0, d.events[0].time);
  else if (!discLastEvent) discLastEvent = Date.now() / 1000;
}

function renderDiscovery(d) {
  $("#disc-panel").hidden = false;
  const c = controlVlan();
  const n = d.pending.length;
  $("#disc-summary").innerHTML = (!d.enabled
    ? `Off (Settings &gt; Server &gt; <i>Find new APs on the network</i>).`
    : n ? `${n} new AP${n > 1 ? "s" : ""} found.` : "No new APs found.") +
    (d.ignored ? ` <button class="link" id="disc-unignore">Show ${d.ignored} hidden</button>` : "");
  const alerts = [
    d.listening && `<span class="warn-text">⚠ ${esc(d.listening)}</span>`,
    d.foreign && `<span class="muted">${d.foreign} AP${d.foreign > 1 ? "s" : ""} of another HomeSDN ${d.foreign > 1 ? "are" : "is"} ` +
      `ignored: only APs flashed with firmware built here can be adopted.</span>`,
  ].filter(Boolean);
  $("#disc-alerts").innerHTML = alerts.join("<br>");
  $("#disc-alerts").hidden = !alerts.length;
  $("#disc-found").hidden = !n;
  $("#disc-note").innerHTML = `APs flashed with firmware built here announce themselves on the control plane (VLAN ${esc(c)}); ` +
    `each one is checked over SSH with the server's key before it shows here. Adopting adds it on VLAN ${esc(c)} by DHCP ` +
    `at the address it has now (reserve it in your router), and sets it up by itself.`;
  const edit = can("access-points");
  const rows = d.pending.map((e) => {
    const a = esc(e.address);
    const seen = e.seen ? fmtAge(Date.now() - e.seen * 1000) : "–";
    const model = `${esc(e.model || "?")}<br><span class="muted small">${esc(e.release || "")}</span><br>${buildTag(e)}`;
    if (e.known) {
      return `<tr data-disc="${a}"><td>${a}</td><td>${model}</td><td>${e.mac ? `<code>${esc(e.mac)}</code>` : '<span class="muted">–</span>'}</td><td>${fmtDur(e.uptime)}</td><td>${seen}</td>
        <td colspan="2" class="small warn-text" title="its address on the control plane is static, so it isn't changed by itself">
          this is <b>${esc(e.known)}</b> at another address, but its address on the control plane is static, so it isn't
          followed: set it to dhcp below, or fix the address on the AP</td></tr>`;
    }
    const name = discNames[e.address] ?? e.name;
    const bad = !AP_NAME.test(name) || deviceNames().includes(name);
    return `<tr data-disc="${a}"><td>${a}</td><td>${model}</td><td>${e.mac ? `<code>${esc(e.mac)}</code>` : '<span class="muted">–</span>'}</td><td>${fmtDur(e.uptime)}</td><td>${seen}</td>
      <td><input type="text" data-discname="${a}" value="${esc(name)}" class="${bad ? "bad" : ""}" spellcheck="false"${edit ? "" : " disabled"}></td>
      <td class="dev-actions"><button data-adopt="${a}"${edit ? "" : " disabled"}>Adopt</button>
        <button class="icon" data-discignore="${a}" title="hide it (until the server restarts)"${edit ? "" : " disabled"}>✕</button></td></tr>`;
  }).join("") || `<tr><td colspan="7" class="muted">${d.enabled ? "no new APs found" : "–"}</td></tr>`;
  discRows(rows);
  $("#disc-events ul").innerHTML = d.events.map((e) =>
    `<li><span class="muted">${esc(new Date(e.time * 1000).toLocaleString())}</span> ${esc(e.text)}</li>`).join("") ||
    `<li class="muted">nothing yet</li>`;
}

// the Discovered rows, every 5 s: while the cursor is in a row's box (typing its name) and the
// same APs are listed, only the cells around the box are updated, so the box keeps the focus
function discRows(html) {
  const body = $("#disc-table tbody");
  const focused = document.activeElement && body.contains(document.activeElement);
  const tpl = document.createElement("tbody");
  tpl.innerHTML = html;
  const same = [...tpl.rows].map((r) => r.dataset.disc || "").join() === [...body.rows].map((r) => r.dataset.disc || "").join();
  if (!focused || !same) { body.innerHTML = html; return; }
  [...tpl.rows].forEach((r, i) => [...r.cells].forEach((cell, j) => {
    const old = body.rows[i].cells[j];
    if (old && !old.querySelector("input") && old.innerHTML !== cell.innerHTML) old.innerHTML = cell.innerHTML;
  }));
}
$("#disc-table tbody").addEventListener("input", (ev) => {
  const el = ev.target;
  if (el.dataset.discname === undefined) return;
  discNames[el.dataset.discname] = el.value.trim();
  el.classList.toggle("bad", !AP_NAME.test(el.value.trim()) || deviceNames().includes(el.value.trim()));
});
$("#disc-table tbody").addEventListener("click", async (ev) => {
  const ig = ev.target.closest("[data-discignore]");
  if (ig) {
    try { await api("POST", "/api/discovery/ignore", { address: ig.dataset.discignore }); }
    catch (e) { toast(e.message, true); }
    return loadDiscovery();
  }
  const b = ev.target.closest("[data-adopt]");
  if (!b) return;
  const address = b.dataset.adopt;
  const input = $(`#disc-table input[data-discname="${CSS.escape(address)}"]`);
  const name = (input ? input.value : "").trim();
  if (!AP_NAME.test(name)) return toast("Name: letters, digits, - and _ only (up to 63, no spaces)", true);
  if (deviceNames().includes(name)) return toast(`There is an AP called ${name} already`, true);
  if (!$("#savebar").hidden) return toast("Save or discard your edits first: adopting changes network.json", true);
  if (!confirm(`Adopt the AP at ${address} as ${name}?\n\nIt's added to the APs on VLAN ${controlVlan()} by DHCP, at ${address}: ` +
               `reserve that address for it in your router. Then all the settings are applied to it ` +
               `(by itself when automatic setup is on, else with Apply changes).`)) return;
  b.disabled = true;
  try {
    await api("POST", "/api/discovery/adopt", { address, name });
    delete discNames[address];
    saved = await api("GET", "/api/config");
    draft = clone(saved);
    renderAll();
    loadStatus();
    toast(`${name} adopted: the server sets it up by itself in about a minute (with automatic setup off: use Apply changes).`);
  } catch (e) { toast(`Not adopted: ${e.message}`, true); }
  b.disabled = false;
  loadDiscovery();
});
$("#disc-panel").addEventListener("click", async (ev) => {
  if (ev.target.id !== "disc-unignore") return;
  try { await api("POST", "/api/discovery/ignore", { reset: true }); } catch (e) { toast(e.message, true); }
  loadDiscovery();
});
$("#disc-scan").onclick = async (ev) => {
  ev.target.disabled = true;
  try {
    await api("POST", "/api/discovery/scan");
    toast("Searching: APs that answer show up in a few seconds.");
    setTimeout(loadDiscovery, 3000);
    setTimeout(loadDiscovery, 8000);
  } catch (e) { toast(e.message, true); }
  ev.target.disabled = false;
};
// while the Devices page is open (and the browser tab visible): every 5 s
setInterval(() => {
  if (!document.hidden && me && $("#tab-devices").classList.contains("active")) loadDiscovery();
}, 5000);
