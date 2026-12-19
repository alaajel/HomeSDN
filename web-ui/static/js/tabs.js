// SPDX-License-Identifier: AGPL-3.0-only
// The page's script: the tabs and sub-tabs, and the address (/vlans, ...).

"use strict";

// which permission(s) a tab needs (any one of them)
const TAB_PERMS = {
  overview: ["overview"], history: ["history"], wifi: ["wifi"], vlans: ["vlans"], firewall: ["vlans"], devices: ["access-points", "reboot"],
  channels: ["channels"], usteer: ["roaming"], import: ["vlans"], apply: ["apply"], users: ["admin"],
  pending: ["apply", "wifi", "vlans", "access-points", "channels", "roaming"],
  firmware: ["firmware"], settings: ["admin"],
};
// Profile: every logged-in user (there's none with login off)
const tabAllowed = (name) => (name === "profile" ? !!me.login : (TAB_PERMS[name] || []).some(can) || !TAB_PERMS[name]);
const canStatus = () => ["overview", "access-points", "reboot"].some(can);

// 403: this user may not open any tab (log out and change password still work)
function showForbidden() {
  document.querySelectorAll("#tabs button, #subtabs button").forEach((b) => b.classList.remove("active"));
  $("#subtabs").hidden = true;
  document.querySelectorAll(".tab").forEach((s) => s.classList.toggle("active", s.id === "tab-forbidden"));
  $("#forbidden-msg").textContent = "You have no permission to see anything yet.";
}

// the tab named by the address: /history -> "history" (null for / or an unknown one)
function tabFromPath() {
  const name = location.pathname.slice(1);
  return document.querySelector(`#subtabs button[data-tab="${CSS.escape(name)}"]`) ? name : null;
}

// the navbar's groups: each holds pages (the second row shows them)
const groupOf = (tab) => (document.querySelector(`#subtabs button[data-tab="${CSS.escape(tab)}"]`) || {}).dataset?.group;
const groupTabs = (group) => [...document.querySelectorAll(`#subtabs button[data-group="${group}"]`)]
  .map((b) => b.dataset.tab).filter(tabAllowed);
const lastInGroup = {};   // group -> the page last open in it (a group click goes back there)
try { Object.assign(lastInGroup, JSON.parse(localStorage.getItem("lastInGroup") || "{}")); } catch (e) { /* no storage */ }

function markNav(name) {
  const group = groupOf(name);
  document.querySelectorAll("#tabs button").forEach((b) => b.classList.toggle("active", b.dataset.group === group));
  $("#whoami-box").classList.toggle("active", group === "profile");     // Profile: the name in the navbar
  document.querySelectorAll("#subtabs button").forEach((b) => {
    b.classList.toggle("active", b.dataset.tab === name);
    b.style.display = b.dataset.group === group ? "" : "none";
  });
  $("#subtabs").hidden = groupTabs(group).length < 2;     // one page: no second row
  // on a phone the rows scroll sideways: bring the open group and page into view
  // (only the row scrolls, never the page)
  for (const row of [$("#tabs"), $("#subtabs")]) {
    const b = row.querySelector("button.active");
    if (!b || row.scrollWidth <= row.clientWidth) continue;
    const r = row.getBoundingClientRect(), br = b.getBoundingClientRect();
    row.scrollLeft += (br.left + br.width / 2) - (r.left + r.width / 2);
  }
}

// how = "push" (a click: a new history entry), "replace" (the first tab) or
// "none" (back / forward: the address is already right)
function showTab(name, how = "push") {
  if (how !== "none" && location.pathname !== `/${name}`) {
    // (the #page part only belongs to Help)
    history[how === "replace" ? "replaceState" : "pushState"](null, "", `/${name}${location.search}${name === "help" ? location.hash : ""}`);
  }
  markNav(name);
  if (!tabAllowed(name)) return showForbidden();
  lastInGroup[groupOf(name)] = name;
  try { localStorage.setItem("lastInGroup", JSON.stringify(lastInGroup)); } catch (e) { /* no storage */ }
  document.querySelectorAll(".tab").forEach((s) => s.classList.toggle("active", s.id === `tab-${name}`));
  applyNav();
  if (name === "apply") { renderApplyDevices(); loadChanges(); }
  if (name === "pending") loadPending();
  if (name === "history") loadHistory();
  if (name === "overview") treeShow();
  if (name === "firmware") loadFirmware();
  if (name === "settings") loadSettings();
  if (name === "devices" || name === "firmware") loadProfiles();
  if (name === "devices") loadDiscovery();
  if (name === "channels" && !radioCaps) loadRadioCaps();
  if (name === "wifi") loadApBands();
  if (name === "help") loadHelp();
  if (name === "profile") loadProfile();
  if (name === "users") loadAllSessions();
}
document.querySelectorAll("#subtabs button").forEach((b) => (b.onclick = () => showTab(b.dataset.tab)));
// a group: the page last open in it, else its first one this user may open
document.querySelectorAll("#tabs button").forEach((b) => (b.onclick = () => {
  const tabs = groupTabs(b.dataset.group);
  const last = lastInGroup[b.dataset.group];
  if (tabs.length) showTab(tabs.includes(last) ? last : tabs[0]);
}));
// until the login check picks the tab, highlight the one in the address (no flash of Overview)
document.querySelectorAll("#tabs button").forEach((b) => b.classList.toggle("active", b.dataset.group === groupOf(tabFromPath() || "overview")));
// back / forward between tabs
window.addEventListener("popstate", () => { const t = tabFromPath(); if (t && me) showTab(t, "none"); });
