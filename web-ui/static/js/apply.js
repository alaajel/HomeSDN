// SPDX-License-Identifier: AGPL-3.0-only
// The page's script: the Apply tab: changes since the last apply, jobs and their output.

"use strict";

function renderApplyDevices() {
  if (!draft) return;
  renderStepWifi();
  const all = $("#all-devices").checked;
  const checked = new Set([...document.querySelectorAll("#apply-devices input:checked")].map((i) => i.value));
  $("#apply-devices").innerHTML = all ? "" : deviceNames().map((n) =>
    `<label class="check"><input type="checkbox" value="${esc(n)}" ${checked.has(n) ? "checked" : ""}> ${esc(n)}</label>`).join("");
}
$("#all-devices").onchange = renderApplyDevices;

// "Wi-Fi networks" in Apply selected: one box per network under it (all ticked: the whole wifi step)
function renderStepWifi() {
  const box = $("#steps-wifi");
  if (!box || !draft) return;
  const parent = document.querySelector('#steps input[value="wifi"]');
  const known = new Set([...box.querySelectorAll("input")].map((i) => i.value));
  const off = new Set([...box.querySelectorAll("input:not(:checked)")].map((i) => i.value));
  box.innerHTML = (draft["wifi-networks"] || []).map((w) => {
    const on = known.has(w.name) ? !off.has(w.name) : !parent || parent.checked;    // a new one follows the parent
    return `<label class="check"><input type="checkbox" value="${esc(w.name)}"${on ? " checked" : ""}> ${esc(w.name)}
      <span class="muted small">${esc(w.ssid || "")}</span></label>`;
  }).join("");
  box.hidden = !box.children.length;
}
$("#steps").addEventListener("change", (ev) => {
  const el = ev.target;
  if (el.value === "wifi" && !el.closest("#steps-wifi")) {             // the parent: all networks or none
    document.querySelectorAll("#steps-wifi input").forEach((i) => (i.checked = el.checked));
  } else if (el.closest("#steps-wifi")) {
    const subs = [...document.querySelectorAll("#steps-wifi input")];
    const parent = document.querySelector('#steps input[value="wifi"]');
    parent.checked = subs.some((i) => i.checked);
    parent.indeterminate = parent.checked && !subs.every((i) => i.checked);
  }
});
// the steps Apply selected sends: the whole wifi step, or some networks ("wifi:<network>")
function chosenSteps() {
  const subs = [...document.querySelectorAll("#steps-wifi input")];
  return [...document.querySelectorAll("#steps > label > input:checked")].flatMap((i) =>
    i.value !== "wifi" || subs.every((s) => s.checked) ? [i.value]
      : subs.filter((s) => s.checked).map((s) => `wifi:${s.value}`));
}

function setJobStatus(status) {
  const b = $("#job-status");
  b.className = `badge ${status || ""}`;
  b.textContent = status || "";
  $("#run").disabled = status === "running";
  $("#run-changed").disabled = status === "running";
  jobRunning = status === "running";
  updateQuickApply();
  if (status && status !== "running") refreshPending();   // a job ended: what's left
}

// the navbar's "Apply changes" button: shown when something is waiting
async function refreshPending() {
  clearTimeout(pendingTimer);
  loadPendingEdits();
  if (!can("apply")) return;
  try { const r = await api("GET", "/api/changes"); setPending(r.changes, r.auto_setup); } catch (e) { /* keep the last one */ }
  pendingTimer = setTimeout(refreshPending, 15000);
}
function setPending(changes, auto) {
  pending = changes || {};
  autoPending = (auto || []).filter((a) => a.state !== "off");   // flashed APs the server sets up by itself
  updateQuickApply();
}
function updateQuickApply() {
  const b = $("#quick-apply");
  if (!b) return;
  const aps = Object.keys(pending).length;
  const unsaved = !$("#savebar").hidden || !!pendingEdits.pending;
  // flashed APs: the server applies everything to them by itself once they're back
  const auto = new Set(autoPending.map((a) => a.name));
  const byHand = Object.keys(pending).filter((n) => !auto.has(n));
  const onlyAuto = !unsaved && aps > 0 && !byHand.length;
  b.hidden = !can("apply") || (!aps && !unsaved);
  b.disabled = jobRunning;
  b.classList.toggle("primary", !onlyAuto);          // grey while the server will do it anyway
  $("#quick-apply-n").textContent = jobRunning ? "…" : aps ? `${aps} AP${aps === 1 ? "" : "s"}` : "";
  b.title = jobRunning ? "a job is running"
    : onlyAuto ? "the server applies these by itself once the flashed APs are back (you can still apply now)"
    : unsaved && !aps ? "save your edits and apply what they change"
    : `${aps} AP${aps === 1 ? "" : "s"} with changes: ${Object.keys(pending).join(", ")}`;
  // the note next to it: which flashed APs will be set up automatically, and how far they are
  const note = $("#auto-note");
  note.hidden = !can("apply") || !autoPending.length;
  if (autoPending.length) {
    const states = [...new Set(autoPending.map((a) => a.state))];
    note.textContent = `⚙ auto setup: ${autoPending.map((a) => a.name).join(", ")}`;
    note.title = autoPending.map((a) => `${a.name}: ${autoState(a.state)} (${a.detail})`).join("\n") +
      "\n\nAfter flashing, the server applies all the settings by itself once each AP is back.";
    note.classList.toggle("busy", states.includes("applying"));
    note.classList.toggle("bad", states.includes("gave_up"));
  }
}
$("#quick-apply").onclick = async () => {
  // saved or unsaved edits: review them first
  if (!$("#savebar").hidden || pendingEdits.pending) {
    if (!$("#savebar").hidden) {
      try { await save(); } catch (e) { return toast(`Not saved: ${e.message}`, true); }
    }
    return showTab("pending");
  }
  const lines = Object.entries(pending).map(([ap, steps]) => `  ${ap}: ${Object.keys(steps).join(", ")}`);
  const unsaved = !$("#savebar").hidden;
  const msg = (lines.length ? `Apply the changes?\n\n${lines.join("\n")}` : "Apply the changes?") +
    (unsaved ? "\n\nYour unsaved edits are saved first (and applied too)." : "") +
    (autoPending.length ? `\n\n${autoPending.map((a) => a.name).join(", ")} ${autoPending.length === 1 ? "was" : "were"} flashed: ` +
      "the server sets them up by itself once they're back, so you don't have to apply for them." : "") +
    "\n\nOffline APs are skipped and stay pending. Some steps restart wifi or the network on those APs.";
  if (!confirm(msg)) return;
  try {
    if (unsaved) await save();
    const job = await api("POST", "/api/jobs", { changed: true });
    showTab("apply");
    resetLog();
    followJob(job.id);
  } catch (e) {
    toast(e.message, true);
    refreshPending();
  }
};

// what changed since the last apply (worked out on the server)
let changesTimer = null;
async function loadChanges() {
  clearTimeout(changesTimer);
  if (!can("apply") || !$("#tab-apply").classList.contains("active")) return;
  try {
    const { changes, auto_setup } = await api("GET", "/api/changes");
    renderChanges(changes);
    setPending(changes, auto_setup);
    renderAutoSetup(auto_setup || []);
  } catch (e) {
    $("#changes").innerHTML = `<p class="error">could not check: ${esc(e.message)}</p>`;
  }
  changesTimer = setTimeout(loadChanges, 10000);
}
// flashed APs the server sets up by itself once they're back
const AUTO_ICON = { waiting: "⏳", settling: "⏳", queued: "🕒", applying: "⚙", retry: "↻", gave_up: "⚠", off: "–" };
const autoState = (state) => String(state).replace(/_/g, " ");     // "gave_up" -> "gave up"
function renderAutoSetup(list) {
  const box = $("#auto-setup");
  box.hidden = !list.length;
  box.innerHTML = list.length ? `<h4 class="apply-sub">After flashing</h4>` + list.map((a) => `<div class="change-row">
      <b>${esc(a.name)}</b> <span class="tag${a.state === "gave_up" ? " bad" : ""}">${AUTO_ICON[a.state] || ""} ${esc(autoState(a.state))}</span>
      <span class="muted small">${esc(a.detail)} · flashed ${esc(new Date(a.flashed * 1000).toLocaleTimeString())}</span>
      ${a.job ? `<button class="link" data-autojob="${a.job}">log</button>` : ""}</div>`).join("") : "";
}
$("#auto-setup").addEventListener("click", (ev) => {
  const b = ev.target.closest("[data-autojob]");
  if (b) { resetLog(); followJob(Number(b.dataset.autojob)); }
});

function renderChanges(changes) {
  const names = Object.keys(changes);
  const unsaved = !$("#savebar").hidden
    ? `<p class="muted small">⚠ You have unsaved edits: they're saved, and included, when you press Apply changes.</p>` : "";
  if (!names.length) {
    $("#changes").innerHTML = `<p class="ok-text">✓ Everything is applied.</p>${unsaved}`;
    return;
  }
  $("#changes").innerHTML = names.map((n) => `<div class="change-row"><b>${esc(n)}</b>
    ${Object.entries(changes[n]).map(([step, why]) =>
      `<span class="tag" title="${esc(why)}">${esc(step)}</span>`).join("")}
    <span class="muted small">${esc([...new Set(Object.values(changes[n]))].join(" · "))}</span></div>`).join("") + unsaved;
}
$("#run-changed").onclick = async () => {
  try {
    if (!$("#savebar").hidden) await save();
    const job = await api("POST", "/api/jobs", { changed: true, skip_unreachable: !$("#need-all").checked });
    if (!job.id) { toast("Saved to network.json (no AP uses these changes)."); loadPendingEdits(); loadChanges(); return; }
    resetLog();
    followJob(job.id);
  } catch (e) {
    toast(e.message, true);
    loadChanges();
  }
};
