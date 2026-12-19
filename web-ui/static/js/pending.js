// SPDX-License-Identifier: AGPL-3.0-only
// The page's script: Pending changes: saved edits not in network.json yet.

"use strict";

const SECTION_NAMES = {
  "access-points": "Devices", "wifi-networks": "Wi-Fi networks", vlans: "VLANs", "firewall-zones": "Firewall zones", "firewall-forwardings": "Firewall forwardings",
  usteer: "Roaming", "wifi-defaults": "Wi-Fi defaults", "control-vlan": "Control VLAN", "wireless-country": "Wireless country",
};
async function loadPendingEdits() {
  try { pendingEdits = await api("GET", "/api/pending"); }
  catch (e) { return; }
  $("#pending-n").textContent = pendingEdits.pending ? String(pendingEdits.diff.length) : "";
  updateQuickApply();
  const note = $("#apply-has-pending");
  note.hidden = !pendingEdits.pending;
  note.textContent = pendingEdits.pending
    ? `⚠ ${pendingEdits.diff.length} pending change${pendingEdits.diff.length === 1 ? "" : "s"} not in network.json yet: Apply changes applies them, all or nothing (see Pending changes).` : "";
  if ($("#tab-pending").classList.contains("active")) renderPending();
}
async function loadPending() { await loadPendingEdits(); renderPending(); }

// a value as people read it (HTML): an object as "name: value" lines (empty ones left out),
// what's inside it on one line; forwardings as zone → zone; on / off for true / false
function showValue(v, inner = false) {
  if (v === null || v === undefined) return "–";
  if (Array.isArray(v) && v.length && v.every((f) => f && typeof f.src === "string" && typeof f.dest === "string")) {
    return esc(v.map((f) => `${f.src} → ${f.dest}`).join(", "));        // firewall-forwardings
  }
  if (Array.isArray(v)) return v.length ? v.map((x) => showValue(x, true)).join(", ") : "none";
  if (typeof v === "boolean") return v ? "on" : "off";
  if (typeof v === "object") {
    const parts = Object.entries(v).filter(([, x]) => x !== "" && x !== null && !(Array.isArray(x) && !x.length))
      .map(([k, x]) => `${esc(k)}: ${showValue(x, true)}`);
    if (!parts.length) return "(empty)";
    return inner ? `(${parts.join(", ")})` : parts.join("<br>");
  }
  return v === "" ? "(empty)" : esc(String(v));
}
function renderPending() {
  const p = pendingEdits;
  $("#pending-unsaved").hidden = $("#savebar").hidden;
  $("#pending-apply").hidden = !can("apply");
  $("#pending-apply").disabled = jobRunning || (!p.pending && $("#savebar").hidden);
  $("#pending-discard").disabled = !p.pending;
  $("#pending-meta").textContent = p.pending && p.by
    ? `saved by ${p.by}${p.time ? `, ${new Date(p.time * 1000).toLocaleString()}` : ""}` : "";
  if (!p.pending) {
    $("#pending-diff").innerHTML = `<p class="ok-text">✓ Nothing pending: network.json has every saved change.</p>`;
    $("#pending-aps").innerHTML = "";
    return;
  }
  const bySection = {};
  for (const e of p.diff) (bySection[e.path[0]] = bySection[e.path[0]] || []).push(e);
  $("#pending-diff").innerHTML = Object.entries(bySection).map(([section, list]) => `
    <h3>${esc(SECTION_NAMES[section] || section)}</h3>
    <table>${list.map((e) => {
      const rest = e.path.slice(1).filter((k) => k !== "_order");
      if (section === "vlans" && rest.length) rest[0] = `VLAN ${rest[0]}`;
      const what = rest.join(" › ") || SECTION_NAMES[section] || section;
      const order = e.path[e.path.length - 1] === "_order";
      const change = e.secret ? `<span class="muted">password changed</span>`
        : order ? `order: ${esc((e.new || []).join(", "))}`
        : e.kind === "added" ? `<span class="new">${showValue(e.new)}</span>`
        : e.kind === "removed" ? `<span class="old">${showValue(e.old)}</span>`
        : `<span class="old">${showValue(e.old)}</span> → <span class="new">${showValue(e.new)}</span>`;
      return `<tr><td class="what">${esc(what)} ${e.kind !== "changed" ? `<span class="tag ${e.kind}">${esc(e.kind)}</span>` : ""}</td>
        <td>${change}</td>
        <td class="pending-revert"><button class="small-btn" data-revert="${p.diff.indexOf(e)}" title="undo this change: back to what network.json has"${jobRunning ? " disabled" : ""}>Revert</button></td></tr>`;
    }).join("")}</table>`).join("");
  $("#pending-diff").querySelectorAll("[data-revert]").forEach((b) => (b.onclick = () => revertEdit(p.diff[+b.dataset.revert])));
  const names = Object.keys(p.aps || {});
  $("#pending-aps").innerHTML = names.length ? names.map((n) => `<div class="change-row"><b>${esc(n)}</b>
      ${Object.entries(p.aps[n]).map(([step, why]) => `<span class="tag" title="${esc(why)}">${esc(step)}</span>`).join("")}
    </div>`).join("")
    : `<p class="muted small">No AP uses these changes: Apply only saves them to network.json.</p>`;
}
$("#pending-apply").onclick = async () => {
  if (!$("#savebar").hidden) {
    try { await save(); } catch (e) { return toast(`Not saved: ${e.message}`, true); }
    await loadPending();
  }
  const names = Object.keys(pendingEdits.aps || {});
  if (!confirm(names.length
    ? `Apply the pending changes to ${names.join(", ")}?\n\nAll or nothing: if one of these APs fails, or can't be reached ` +
      "afterwards, every one goes back to its previous settings and network.json isn't changed. " +
      "Every one of them must be reachable. Some steps restart wifi or the network on them."
    : "Save the pending changes to network.json? No AP uses them.")) return;
  try {
    const job = await api("POST", "/api/jobs", { changed: true });
    if (!job.id) { toast("Saved to network.json."); loadPending(); loadChanges(); return; }
    showTab("apply");
    resetLog();
    followJob(job.id);
  } catch (e) {
    toast(e.message, true);
    loadPending();
  }
};
async function revertEdit(e) {
  if (!$("#savebar").hidden && !confirm("You have unsaved edits: reverting reloads the saved ones and drops them. Go on?")) return;
  try {
    await api("POST", "/api/pending/revert", { key: e.key });
    saved = await api("GET", "/api/config");
    draft = clone(saved);
    renderAll();
    toast(`Reverted: ${e.path.join(" › ")}`);
  } catch (err) { toast(`Not reverted: ${err.message}`, true); }
  loadPending();
}
$("#pending-discard").onclick = async () => {
  if (!confirm("Discard all the pending changes? network.json stays as it is.")) return;
  try {
    await api("DELETE", "/api/pending");
    saved = await api("GET", "/api/config");
    draft = clone(saved);
    renderAll();
    toast("Pending changes discarded.");
  } catch (e) { toast(e.message, true); }
  loadPending();
};

// the job's output: All, or one AP's lines ("[name]: ..." from runner.py, without the tag) in its tab
let jobLog = "", jobAps = {}, logTab = "all";
const AP_STATE_TEXT = { waiting: "waiting", running: "running", ok: "done", failed: "failed",
  unreachable: "unreachable", undone: "undone (back to its previous settings)" };
function resetLog() {
  jobLog = ""; jobAps = {}; logTab = "all";
  renderLog();
}
function apLines(name) {
  const tag = `[${name}]`;
  return jobLog.split("\n").filter((l) => l.startsWith(tag))
    .map((l) => l.slice(tag.length).replace(/^:?\s?/, "")).join("\n");
}
function renderLog() {
  const names = Object.keys(jobAps);
  if (logTab !== "all" && !jobAps[logTab]) logTab = "all";
  $("#log-tabs").hidden = names.length < 1;
  $("#log-tabs").innerHTML = [["all", "All", ""], ...names.map((n) => [n, n, jobAps[n].state])].map(([key, label, state]) =>
    `<button class="log-tab${key === logTab ? " active" : ""}" data-logtab="${esc(key)}"
      title="${state ? esc(`${AP_STATE_TEXT[state] || state}${jobAps[key].error ? `: ${jobAps[key].error}` : ""}`) : "everything"}">${
      state ? `<span class="ap-dot ${esc(state)}"></span>` : ""}${esc(label)}</button>`).join("");
  const log = $("#log");
  const stick = log.scrollTop + log.clientHeight >= log.scrollHeight - 30;    // at the bottom: stay there
  log.textContent = logTab === "all" ? jobLog : apLines(logTab);
  if (stick) log.scrollTop = log.scrollHeight;
}
$("#log-tabs").addEventListener("click", (ev) => {
  const b = ev.target.closest("[data-logtab]");
  if (!b) return;
  logTab = b.dataset.logtab;
  renderLog();
  $("#log").scrollTop = $("#log").scrollHeight;
});

let jobFollower = 0;   // the newest followJob: an older one stops (else two jobs write into one log)
async function followJob(id, offset = 0) {
  const mine = ++jobFollower;
  setJobStatus("running");
  while (true) {
    let job;
    try { job = await api("GET", `/api/jobs/${id}?offset=${offset}`); }
    catch (e) { await new Promise((r) => setTimeout(r, 2000)); if (mine !== jobFollower) return; continue; }
    if (mine !== jobFollower) return;
    if (job.log || JSON.stringify(job.aps || {}) !== JSON.stringify(jobAps)) {
      jobLog += job.log || "";
      jobAps = job.aps || {};
      renderLog();
    }
    offset = job.offset;
    if (job.status !== "running") {
      setJobStatus(job.status);
      loadStatus();
      loadChanges();
      return;
    }
    await new Promise((r) => setTimeout(r, 700));
    if (mine !== jobFollower) return;
  }
}

$("#run").onclick = async () => {
  const steps = chosenSteps();
  if (!steps.length) return toast("Pick at least one thing to apply.", true);
  const devices = $("#all-devices").checked ? [] :
    [...document.querySelectorAll("#apply-devices input:checked")].map((i) => i.value);
  if (!$("#all-devices").checked && !devices.length) return toast("Pick at least one AP.", true);
  try {
    if (!$("#savebar").hidden) await save();
    const job = await api("POST", "/api/jobs", { steps, devices, skip_unreachable: !$("#need-all").checked });
    resetLog();
    followJob(job.id);
  } catch (e) {
    toast(e.message, true);
  }
};
