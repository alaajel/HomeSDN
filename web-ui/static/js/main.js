// SPDX-License-Identifier: AGPL-3.0-only
// The page's script: starting the page (loads the config and the status): loaded last.

"use strict";

// the page waits (a "Loading" message, the pages hidden) until the config and the
// APs' first status are in, so it never shows half-filled fields
function setLoading(text) {
  $("main").classList.toggle("loading", !!text);
  if (text) $("#loading-text").textContent = text;
}

// phones: the editing tables show each row as a card (style.css, table.stack), so every cell
// gets its column's name from the table's header; again whenever the table body is redrawn
function labelCells(table) {
  const heads = [...table.tHead.rows[0].cells].map((th) => th.textContent.trim());
  for (const tr of table.tBodies[0].rows) {
    let col = 0;
    for (const td of tr.cells) {
      td.dataset.label = td.colSpan > 1 ? "" : heads[col] || "";
      col += td.colSpan;
    }
  }
}
document.querySelectorAll("table.stack").forEach((t) => {
  labelCells(t);
  new MutationObserver(() => labelCells(t)).observe(t.tBodies[0], { childList: true });
});

async function init() {
  setLoading("Loading your network…");
  await showUser();
  if (!me || !me.permissions.length) return setLoading(null);   // nothing to load: the "no permission" page shows
  try {
    saved = await api("GET", "/api/config");
    draft = clone(saved);
    if (can("roaming")) steerDefaults = await api("GET", "/api/usteer/defaults").catch(() => null);
    renderAll();
    if ($("#tab-devices").classList.contains("active")) loadDiscovery();   // opened on Devices: it waited for the config
  } catch (e) {
    toast(`Could not load config: ${e.message}`, true);
  }
  if (canStatus()) {
    setLoading("Reading the APs' status…");
    await loadStatus();
  }
  setLoading(null);
  if (can("apply")) {
    try {
      const { steps, current_job } = await api("GET", "/api/steps");
      $("#steps").innerHTML = steps.map((s) =>
        `<label class="check"><input type="checkbox" value="${esc(s)}" checked> ${esc(STEP_LABELS[s] || s)}</label>` +
        (s === "wifi" ? '<div id="steps-wifi" class="checks sub-checks" hidden></div>' : "")).join("");
      renderStepWifi();
      if (current_job) followJob(current_job);
    } catch (e) { /* no apply permission */ }
  }
  scheduleStatus();
}
init();
