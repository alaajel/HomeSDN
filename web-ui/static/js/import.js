// SPDX-License-Identifier: AGPL-3.0-only
// The page's script: Import from router: VLANs, zones and forwardings read from it.

"use strict";

let importResult = null;
$("#imp-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const btn = $("#imp-run");
  btn.disabled = true;
  $("#imp-busy").textContent = "Reading the router…";
  try {
    // worked out onto your edits as they are now (also unsaved ones)
    importResult = await api("POST", "/api/router/import", {
      address: $("#imp-address").value.trim(), username: $("#imp-user").value.trim() || "root",
      port: Number($("#imp-port").value) || 22, password: $("#imp-password").value, config: draft,
    });
    importResult.base = JSON.stringify(draft);
  } catch (e) {
    importResult = null;
    toast(`Not read: ${e.message}`, true);
  } finally {
    $("#imp-password").value = "";          // used once, not kept here either
    btn.disabled = false;
    $("#imp-busy").textContent = "";
  }
  renderImport();
});

function renderImport() {
  const box = $("#imp-result");
  const r = importResult;
  if (!r) { box.innerHTML = ""; return; }
  const found = r.router;
  const val = (v) => (v == null || v === "" ? "–" : Array.isArray(v)
    ? v.map((f) => `${f.src} ⇒ ${f.dest}`).join(", ") || "none" : String(v));
  // (the router's zones as they are: not marked missing because your network doesn't have them yet)
  const badge = (z) => `<span class="zone-badge" style="--zh:${zoneHue(z)}">${esc(z)}</span>`;
  const vlans = Object.entries(found.vlans).map(([id, v]) => `<tr><td><b>${esc(id)}</b></td><td>${esc(v.name)}</td>
      <td>${esc(v.network)}</td><td>${esc(v.gateway)}</td><td>${v.dhcp ? "✓ serves DHCP" : '<span class="muted">no</span>'}</td>
      <td>${v.zone ? badge(v.zone) : '<span class="muted">none</span>'}</td></tr>`).join("");
  const zonesTxt = Object.entries(found.zones).map(([z, p]) =>
    `<span class="imp-zone">${badge(z)} <span class="muted small">in ${esc(p.input)} · out ${esc(p.output)} · fwd ${esc(p.forward)}</span></span>`).join("");
  const label = (c) => c.part === "vlan" ? `VLAN ${c.key}` : c.part === "zone" ? `zone ${c.key}` : "forwardings";
  const changes = r.changes.map((c) => `<tr><td>${esc(label(c))} <span class="tag ${c.kind}">${esc(c.kind)}</span></td>
      <td>${Object.entries(c.fields).map(([k, [a, b]]) => `${c.part === "forwardings" ? "" : `${esc(k)}: `}${
        a == null ? "" : `<span class="old">${esc(val(a))}</span> → `}<span class="new">${esc(val(b))}</span>`).join("<br>")}</td></tr>`).join("");
  box.innerHTML = `<div class="panel">
      <h2>On the router</h2>
      ${vlans ? `<div class="table-wrap"><table class="edit"><thead><tr><th>VLAN</th><th>Name</th><th>Network</th><th>Gateway (the router)</th>
        <th>DHCP</th><th>Firewall</th></tr></thead><tbody>${vlans}</tbody></table></div>`
        : '<p class="muted">No network with an address on the router that HomeSDN could tell the VLAN of.</p>'}
      ${zonesTxt ? `<p class="small">Firewall zones: ${zonesTxt}</p>` : ""}
      <p class="small">Forwardings: ${esc(val(found.forwardings))}</p>
      ${found.skipped.length ? `<details><summary class="muted small">${found.skipped.length} left out</summary><ul class="small">${
        found.skipped.map((s) => `<li>${esc(s.text)}</li>`).join("")}</ul></details>` : ""}
    </div>
    <div class="panel" style="margin-top:16px">
      <h2>What it changes in your network</h2>
      ${changes ? `<div class="table-wrap"><table class="edit pending-diff"><tbody>${changes}</tbody></table></div>`
        : '<p class="ok-text">✓ Your network already matches the router.</p>'}
      ${r.problems.length ? `<p class="warn-text small">Still to fix before saving: ${r.problems.map((p) => esc(p.error)).join(" · ")}</p>` : ""}
      ${changes ? `<div class="toolbar" style="margin-top:10px"><button id="imp-use" class="primary">Use these</button>
        <span class="muted small">Puts them into your edits: check the VLANs and Firewall tabs, then Save; Apply puts them on the APs.</span></div>` : ""}
    </div>`;
  const use = $("#imp-use");
  if (use) use.onclick = () => {
    if (JSON.stringify(draft) !== r.base &&
        !confirm("You changed something since the router was read: those edits would be replaced. Use the import anyway?")) return;
    draft = clone(r.suggested);
    renderAll();
    importResult = null;
    renderImport();
    toast("Imported into your edits: check the VLANs and Firewall tabs, then Save.");
  };
}
