// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const clone = (o) => JSON.parse(JSON.stringify(o));

let saved = null;   // network.json as on disk
let draft = null;   // what is being edited

const BANDS = ["2.4 GHz", "5 GHz", "6 GHz", "unknown"];
const BAND_CLASS = { "2.4 GHz": "b24", "5 GHz": "b5", "6 GHz": "b6", unknown: "unknown" };
const BAND_OPTS = [["2_4G", "2.4 GHz"], ["5G", "5 GHz"], ["6G", "6 GHz"]];
// as OpenWrt's web interface (LuCI) names them; the personal (password) ones,
// WEP and WPA-Enterprise need settings wifi.py doesn't write
const SECURITY = [
  ["psk2", "WPA2-PSK (strong security)"],
  ["psk-mixed", "WPA-PSK/WPA2-PSK Mixed Mode (medium security)"],
  ["psk", "WPA-PSK (weak security)"],
  ["sae", "WPA3-SAE (strong security)"],
  ["sae-mixed", "WPA2-PSK/WPA3-SAE Mixed Mode (strong security)"],
  ["owe", "OWE (open network)"],
  ["none", "No Encryption (open network)"],
];
// the cipher, as OpenWrt's suffix of "encryption" ("psk2+ccmp"), named as in LuCI;
// "" = no suffix: OpenWrt picks (CCMP / AES). CCMP-256 and GCMP need the radio and the clients to support them
const CIPHERS = [
  ["", "auto"],
  ["ccmp", "Force CCMP (AES)"],
  ["ccmp256", "Force CCMP-256 (AES)"],
  ["gcmp", "Force GCMP (AES)"],
  ["gcmp256", "Force GCMP-256 (AES)"],
  ["tkip", "Force TKIP"],
  ["tkip+ccmp", "Force TKIP and CCMP (AES)"],
];
const NO_CIPHER = new Set(["none", "owe"]);           // no cipher to pick
const NO_TKIP = new Set(["sae", "sae-mixed", "owe"]); // WPA3 doesn't allow TKIP
// "psk2+tkip+ccmp" -> ["psk2", "tkip+ccmp"]
function splitEncryption(value) {
  const s = String(value ?? "");
  const i = s.indexOf("+");
  return i < 0 ? [s, ""] : [s.slice(0, i), s.slice(i + 1)];
}
// a value that isn't in the list (e.g. written by hand in network.json) is shown as it
// is, instead of the browser showing the first entry as if it were picked
function withCurrent(list, value) {
  return list.some(([v]) => String(v) === String(value ?? "")) ? list
    : [...list, [value ?? "", `${value || "not set"} (custom)`]];
}
const STEP_LABELS = {
  hostname: "Hostname",
  vlans: "VLANs (restarts network if changed)",
  firewall: "Firewall zones",
  wifi: "Wi-Fi networks",
  radios: "Channels and transmit power",
  usteer: "usteer (band steering / roaming)",
  crontab: "Cron jobs",
};

async function api(method, url, body) {
  const r = await fetch(url, {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json" } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (r.status === 401) {          // session ended (or no users yet): log in / set up
    const d = await r.clone().json().catch(() => ({}));
    location.replace(d.setup ? "/setup" : `/login?next=${encodeURIComponent(location.pathname)}`);
    throw new Error("login required");
  }
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || r.statusText);
  return data;
}

// ---- who is logged in, and what they may do ----
let me = { login: false, user: "", permissions: [], all_permissions: {} };
// the navbar's "Apply changes" button (see refreshPending)
let pending = {};          // {AP name: {step: reason}} from the server
let pendingEdits = { pending: false, diff: [], aps: {} };   // saved edits not in network.json yet (/api/pending)
let pendingTimer = null;
let autoPending = [];      // flashed APs waiting for the automatic setup (auto_setup.state())
let jobRunning = false;
let navHidden = false;     // the Overview's "Hide navbar" (see applyNav)
let steerDefaults = null;  // usteer's defaults, from the server (network/usteer.py)
const can = (perm) => me.permissions.includes(perm);

async function showUser() {
  try {
    me = await api("GET", "/api/me");
  } catch (e) { return; }
  // the navbar only shows the pages (and groups) this user may open
  document.querySelectorAll("#subtabs button").forEach((b) => (b.hidden = !tabAllowed(b.dataset.tab)));
  document.querySelectorAll("#tabs button").forEach((b) => (b.hidden = !groupTabs(b.dataset.group).length));
  // Devices with only "reboot": the list is read-only
  const apEdit = can("access-points");
  $("#dev-add").hidden = !apEdit;
  document.body.classList.toggle("no-ap-edit", !apEdit);
  $("#my-password").hidden = !me.login;
  // password length from the server's settings
  document.querySelectorAll('input[type="password"][minlength]').forEach((i) => (i.minLength = me.min_password || 8));
  // the right side of the navbar: Apply changes (when allowed), and who is logged in (when there are logins)
  $("#userbox").hidden = false;
  for (const id of ["#whoami-box", "#logout"]) $(id).hidden = !me.login;
  if (me.login) {
    $("#whoami").textContent = me.user;
  }
  // start on the first tab this user may open (Overview if allowed);
  // nothing at all: the 403 page (log out / change password still work)
  // the tab in the address (/history) when there is one and it may be opened
  const first = [...document.querySelectorAll("#subtabs button")].find((b) => tabAllowed(b.dataset.tab));
  const asked = tabFromPath();
  if (first) showTab(asked && tabAllowed(asked) ? asked : first.dataset.tab, "replace");
  else showForbidden();
  if (can("admin")) loadUsers();
  refreshPending();
  loadAbout();
}

// ---- password dialog (own password, or an admin setting someone's) ----
function askPassword({ title, current }) {
  return new Promise((resolve) => {
    const dlg = $("#pw-dialog");
    $("#pw-title").textContent = title;
    $("#pw-current-row").hidden = !current;
    ["#pw-current", "#pw-new", "#pw-new2"].forEach((id) => ($(id).value = ""));
    $("#pw-error").hidden = true;
    const done = (value) => { dlg.close(); resolve(value); };
    $("#pw-ok").onclick = (ev) => {
      ev.preventDefault();
      const err = (m) => { $("#pw-error").textContent = m; $("#pw-error").hidden = false; };
      const min = me.min_password || 8;
      if ($("#pw-new").value.length < min) return err(`At least ${min} characters.`);
      if ($("#pw-new").value !== $("#pw-new2").value) return err("The two new passwords don't match.");
      done({ current: $("#pw-current").value, new: $("#pw-new").value });
    };
    dlg.onclose = () => resolve(null);
    dlg.showModal();
    (current ? $("#pw-current") : $("#pw-new")).focus();
  });
}
$("#my-password").onclick = async () => {
  const v = await askPassword({ title: "Change your password", current: true });
  if (!v) return;
  try {
    await api("POST", "/api/me/password", v);
    toast("Password changed. Your other logins are logged out.");
  } catch (e) { toast(`Not changed: ${e.message}`, true); }
  loadProfile();
};

// ---- Profile: your account and your sessions ----
$("#whoami-box").onclick = () => showTab("profile");

// "Firefox on Linux" from a User-Agent (the whole text on hover)
function agentName(ua) {
  if (!ua) return "unknown";
  const browser = /Edg\//.test(ua) ? "Edge" : /OPR\//.test(ua) ? "Opera" : /Firefox\//.test(ua) ? "Firefox"
    : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : (/^([\w.-]+)\//.exec(ua) || [, "an app"])[1];
  const os = /Android/.test(ua) ? "Android" : /iPhone|iPad|iOS/.test(ua) ? "iOS" : /Windows/.test(ua) ? "Windows"
    : /Mac OS X|Macintosh/.test(ua) ? "macOS" : /CrOS/.test(ua) ? "ChromeOS" : /Linux/.test(ua) ? "Linux" : "";
  return os ? `${browser} on ${os}` : browser;
}
const fmtWhen = (t) => (t ? new Date(t * 1000).toLocaleString() : "–");
function sessionRow(s, withUser) {
  return `<tr${s.current ? ' class="current"' : ""}>
    ${withUser ? `<td><b>${esc(s.user)}</b></td>` : ""}
    <td title="${esc(s.agent)}">${esc(agentName(s.agent))}${s.current ? ' <span class="pill current-pill">this one</span>' : ""}</td>
    <td>${esc(s.address || "–")}</td>
    <td class="small">${esc(fmtWhen(s.created))}</td>
    <td class="small">${esc(fmtWhen(s.last))}</td>
    <td class="small" title="if it isn't used before then">${s.expires ? esc(fmtWhen(s.expires)) : "when logged out"}</td>
    <td><button data-end-session="${esc(s.id)}" data-current="${s.current ? 1 : ""}">${s.current ? "Log out" : "End"}</button></td></tr>`;
}
async function loadProfile() {
  if (!me.login) return;
  $("#prof-who").innerHTML = `Logged in as <b>${esc(me.user)}</b>.`;
  $("#prof-perms").innerHTML = can("admin") ? "Permissions: <b>admin</b> (everything)."
    : me.permissions.length ? `Permissions: ${me.permissions.map((p) => `<b>${esc(p)}</b>`).join(", ")}.
      Pages that need others aren't shown; ask an admin for them.`
    : "You have no permissions yet: ask an admin for the pages you need.";
  try {
    const r = await api("GET", "/api/sessions");
    $("#my-sessions tbody").innerHTML = r.sessions.map((s) => sessionRow(s, false)).join("")
      || '<tr><td colspan="6" class="muted">No sessions.</td></tr>';
    $("#end-others").disabled = r.sessions.length < 2;
  } catch (e) { toast(e.message, true); }
}
async function loadAllSessions() {
  if (!can("admin")) return;
  try {
    const r = await api("GET", "/api/sessions/all");
    $("#all-sessions tbody").innerHTML = r.sessions.map((s) => sessionRow(s, true)).join("")
      || '<tr><td colspan="7" class="muted">Nobody is logged in.</td></tr>';
  } catch (e) { /* not an admin */ }
}
// End / Log out in either list
async function endSession(ev) {
  const b = ev.target.closest("[data-end-session]");
  if (!b) return;
  if (b.dataset.current) return $("#logout").click();       // this one: log out
  try {
    await api("DELETE", `/api/sessions/${encodeURIComponent(b.dataset.endSession)}`);
    toast("Session ended: that browser or app is logged out.");
  } catch (e) { toast(e.message, true); }
  loadProfile();
  loadAllSessions();
}
$("#my-sessions").addEventListener("click", endSession);
$("#all-sessions").addEventListener("click", endSession);
$("#end-others").onclick = async () => {
  if (!confirm("Log out every other browser and app logged in as you?")) return;
  try {
    const r = await api("POST", "/api/sessions/end-others");
    toast(r.ended ? `Logged out ${r.ended} other session${r.ended === 1 ? "" : "s"}.` : "There were no other sessions.");
  } catch (e) { toast(e.message, true); }
  loadProfile();
  loadAllSessions();
};

// ---- Users tab (admin) ----
let usersData = [];
async function loadUsers() {
  try {
    const r = await api("GET", "/api/users");
    usersData = r.users;
    renderUsers(r.permissions);
  } catch (e) { /* not an admin */ }
}
const permPicks = (perms, selected, attrs = "") => Object.entries(perms).map(([p, help]) =>
  `<label class="perm" title="${esc(help)}"><input type="checkbox" value="${esc(p)}" ${attrs}
    ${selected.includes(p) || (p !== "admin" && selected.includes("admin")) ? "checked" : ""}
    ${p !== "admin" && selected.includes("admin") ? "disabled" : ""}> ${esc(p)}</label>`).join("");
function renderUsers(perms) {
  $("#users-table tbody").innerHTML = usersData.map((u) => `<tr>
    <td><b>${esc(u.name)}</b>${u.name === me.user ? ' <span class="muted small">(you)</span>' : ""}</td>
    <td><div class="perm-picks">${permPicks(perms, u.permissions, `data-user="${esc(u.name)}"`)}</div>
      ${u.permissions.length ? "" : '<span class="muted small">no permissions</span>'}</td>
    <td class="muted small">${u.created ? new Date(u.created * 1000).toLocaleDateString() : "–"}</td>
    <td style="white-space:nowrap"><button data-setpw="${esc(u.name)}">Set password</button>
      <button class="icon" data-deluser="${esc(u.name)}" title="delete user">✕</button></td></tr>`).join("") ||
    `<tr><td colspan="4" class="muted">No users yet, so there is no login: add one below (with admin) to turn it on.</td></tr>`;
  if (!$("#nu-perms").innerHTML) $("#nu-perms").innerHTML = permPicks(perms, []);
}
$("#users-table").addEventListener("change", async (ev) => {
  const box = ev.target.closest("input[data-user]");
  if (!box) return;
  const name = box.dataset.user;
  const perms = [...document.querySelectorAll(`#users-table input[data-user="${CSS.escape(name)}"]:checked:not(:disabled)`)]
    .map((i) => i.value);
  try {
    await api("PUT", `/api/users/${encodeURIComponent(name)}`, { permissions: perms.includes("admin") ? ["admin"] : perms });
    toast(`${name}: ${perms.includes("admin") ? "admin" : perms.join(", ") || "no permissions"}`);
  } catch (e) { toast(e.message, true); }
  await loadUsers();
  if (name === me.user) showUser();   // your own permissions changed
});
$("#users-table").addEventListener("click", async (ev) => {
  const pw = ev.target.closest("[data-setpw]");
  if (pw) {
    const v = await askPassword({ title: `New password for ${pw.dataset.setpw}`, current: false });
    if (!v) return;
    try {
      await api("PUT", `/api/users/${encodeURIComponent(pw.dataset.setpw)}`, { password: v.new });
      toast(`Password of ${pw.dataset.setpw} set; their logins were logged out.`);
    } catch (e) { toast(e.message, true); }
    return;
  }
  const del = ev.target.closest("[data-deluser]");
  if (del) {
    const name = del.dataset.deluser;
    if (!confirm(`Delete user ${name}?${name === me.user ? " That's you: you'll be logged out." : ""}`)) return;
    try {
      await api("DELETE", `/api/users/${encodeURIComponent(name)}`);
      toast(`${name} deleted.`);
    } catch (e) { toast(e.message, true); }
    loadUsers();
  }
});
$("#nu-perms").addEventListener("change", (ev) => {
  if (ev.target.value !== "admin") return;
  document.querySelectorAll("#nu-perms input").forEach((i) => {
    if (i.value !== "admin") { i.disabled = ev.target.checked; i.checked = ev.target.checked; }
  });
});
$("#user-add").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  if ($("#nu-pass").value !== $("#nu-pass2").value) return toast("The two passwords don't match.", true);
  const perms = [...document.querySelectorAll("#nu-perms input:checked:not(:disabled)")].map((i) => i.value);
  try {
    await api("POST", "/api/users", { name: $("#nu-name").value.trim(), password: $("#nu-pass").value, permissions: perms });
    toast(`Added ${$("#nu-name").value.trim()}.`);
    ev.target.reset();
    document.querySelectorAll("#nu-perms input").forEach((i) => (i.disabled = false));
    loadUsers();
  } catch (e) { toast(e.message, true); }
});
$("#logout").onclick = async () => {
  if (!$("#savebar").hidden && !confirm("You have unsaved changes. Log out anyway?")) return;
  try { await api("POST", "/api/logout"); } catch (e) { /* ignore */ }
  location.replace("/login");
};

let toastTimer;
function toast(msg, bad = false) {
  const t = $("#toast");
  t.textContent = msg;
  t.className = bad ? "bad" : "";
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), bad ? 8000 : 3500);
}

/* ---------------- tabs ---------------- */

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

/* ---------------- overview ---------------- */

function fmtBytes(n) {
  if (n == null) return "–";
  const u = ["B", "KiB", "MiB", "GiB", "TiB"];   // steps of 1024
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i ? 1 : 0)} ${u[i]}`;
}
function fmtDur(s) {
  if (s == null) return "–";
  s = Math.floor(s);
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${m}m`;
  return `${m}m ${s % 60}s`;
}
// bit/s with a unit that fits: 850 bit/s, 49.7 kbit/s, 866.7 Mbit/s, 1.2 Gbit/s
function fmtBps(bps) {
  if (bps == null) return "–";
  if (bps < 1000) return `${Math.round(bps)} bit/s`;
  const [div, unit] = bps < 1e6 ? [1e3, "kbit/s"] : bps < 1e9 ? [1e6, "Mbit/s"] : [1e9, "Gbit/s"];
  const v = bps / div;
  return `${v.toFixed(v < 10 ? 2 : v < 100 ? 1 : 0)} ${unit}`;
}
// hostapd reports link rates in units of 10 bit/s (86670000 = 866.7 Mbit/s)
function fmtRate(v) { return v ? fmtBps(v * 10) : "–"; }
function fmtLink(b) {
  if (!b) return "–";
  const parts = [`${b.mbit} Mbit/s`];
  if (b.mcs != null) parts.push(`${b.mode} MCS ${b.mcs}`);
  if (b.nss) parts.push(`${b.nss} stream${b.nss > 1 ? "s" : ""}`);
  if (b.width) parts.push(`${b.width} MHz`);
  if (b.short_gi) parts.push("short GI");
  return parts.join(" · ");
}
const yesNo = (v) => (v ? "✓" : "✗");
const fmtAge = (ms) => (ms < 60000 ? `${Math.round(ms / 1000)} s ago` : `${Math.round(ms / 60000)} min ago`);

// AP name and band for a usteer node ("hostapd.phy0-ap0" = the AP the device is on,
// "192.168.0.3#hostapd.phy1-ap0" = another AP)
function nodeAp(node, hereHost) {
  const [host, obj] = node.includes("#") ? node.split("#") : [hereHost, node];
  const d = lastStatus && lastStatus.devices.find((x) => x.host === host);
  const r = d && d.radios.find((x) => `hostapd.${x.iface}` === obj);
  return { name: d ? d.name : host || "?", band: r ? r.band : "" };
}

// "also hears": one entry per AP and band (each network name has its own BSS)
function hearsList(c) {
  const seen = new Map();
  for (const h of c.hears || []) {
    const { name, band } = nodeAp(h.node, c.host);
    const key = `${name}|${band}`;
    if (!seen.has(key) || seen.get(key).signal < h.signal) seen.set(key, { name, band, signal: h.signal });
  }
  return [...seen.values()].sort((a, b) => b.signal - a.signal);
}

// a neutral "device" icon (any kind of client: laptop, phone, TV, sensor...)
const DEVICE_ICON = `<svg class="dev-icon" viewBox="0 0 16 16" aria-hidden="true"><rect x="2.5" y="2.5" width="11" height="8" rx="1.5"/><path d="M6 13.5h4M8 10.5v3"/></svg>`;

// the client's own reading (802.11k), when it reports one: for its bars, use the
// SNR it reports (its own noise floor), otherwise the usual assumption
function clientCtx(c) {
  const r = c.reported;
  return { noise: r && r.snr != null ? r.signal - r.snr : null, width: c.width };
}

// device icon + bars + dBm next to the AP's reading
function clientSignal(c) {
  const r = c.reported;
  if (!r) return "";
  const title = `What the device reports hearing from the AP (802.11k), ${fmtAge(r.age_ms)}` +
    (r.snr != null ? `, SNR ${r.snr} dB` : "");
  return `<span class="client-sig" title="${esc(title)}">${DEVICE_ICON}${signal(r.signal, clientCtx(c))}</span>`;
}

// the client's Wi-Fi generation as an icon (static/icons/wifi-*.svg, drawn in the text colour
// through a CSS mask): 4, 5, 6, 6E (Wi-Fi 6 on 6 GHz), 7, or legacy a/b/g
const WIFI_GEN_NAMES = { legacy: "Wi-Fi a/b/g (before Wi-Fi 4)", 4: "Wi-Fi 4 (802.11n)", 5: "Wi-Fi 5 (802.11ac)",
  6: "Wi-Fi 6 (802.11ax)", "6e": "Wi-Fi 6E (802.11ax on 6 GHz)", 7: "Wi-Fi 7 (802.11be)",
  8: "Wi-Fi 8 (802.11bn)" };       // 8: not reported by hostapd yet (the standard isn't done): ready for when it is
// (a generation this page doesn't know yet, e.g. one the server reports first: "unknown")
function wifiGen(c) {
  const g = String(c.wifi ?? "");
  return !g ? "" : g === "6" && c.band === "6 GHz" ? "6e" : g in WIFI_GEN_NAMES ? g : "unknown";
}
const wifiGenName = (c) => wifiGen(c) === "unknown" ? `Wi-Fi ${c.wifi} (this page doesn't know it yet)` : WIFI_GEN_NAMES[wifiGen(c)];
function wifiGenIcon(c) {
  const g = wifiGen(c);
  if (!g) return "";
  const name = wifiGenName(c);
  return `<i class="wifi-gen" role="img" aria-label="${esc(name)}" title="${esc(name)}"
    style="--icon:url(/static/icons/wifi-${g}.svg)"></i>`;
}

// everything we know about one connected client
function clientDetails(c) {
  const sent = c.tx_packets, retr = c.tx_retries;
  const retryPct = sent ? ` (${((retr / sent) * 100).toFixed(1)}%)` : "";
  const item = (label, value, title = "") => `<div${title ? ` title="${esc(title)}"` : ""}><span>${label}</span><b>${value}</b></div>`;
  return `<div class="found-grid">
    ${item("Wi-Fi generation", `<span class="gen-val">${wifiGenIcon(c)}<span>${c.wifi === "legacy" ? "legacy (a/b/g)" : wifiGen(c) === "6e" ? "Wi-Fi 6E"
      : wifiGen(c) === "unknown" ? `Wi-Fi ${esc(c.wifi)} <span class="muted small">(new to this page)</span>` : `Wi-Fi ${esc(c.wifi ?? "?")}`}</span></span>`)}
    ${item("Link to client ↓", esc(fmtLink(c.tx_bitrate)), "the speed the AP sends at")}
    ${item("Link from client ↑", esc(fmtLink(c.rx_bitrate)), "the speed the client sent its last frames at")}
    ${item("Expected throughput", c.expected_mbit != null ? `${c.expected_mbit.toFixed(0)} Mbit/s` : "–", "the driver's estimate of real speed on this link")}
    ${item("Speed now ↓ / ↑", `${fmtBps(c.tx_bps)} / ${fmtBps(c.rx_bps)}`, "actual traffic since the last update")}
    ${item("Signal at the AP ↑ now / avg", `${signal(c.signal, c)} <span class="muted small">avg ${c.signal_avg ?? "–"} dBm</span>`,
      "how strongly the AP hears the client: decides upload")}
    ${item("Signal at the client ↓", c.reported
      ? `${DEVICE_ICON}${signal(c.reported.signal, clientCtx(c))}${c.reported.snr != null ? ` <span class="muted small">SNR ${c.reported.snr} dB</span>` : ""}
         <span class="muted small">${fmtAge(c.reported.age_ms)}</span>`
      : `<span class="muted">${c.k_link === false ? "not reported (no 802.11k link measurement)" : "not reported"}</span>`,
      "what the client says it hears from the AP (802.11k): decides download, and is what its own bars show")}

    ${(() => {
      if (c.signal == null) return "";
      const { snr, penalty, eff, assumed, noise, clamped } = effectiveSnr(c.signal, c.noise, c.width || 20);
      return item("Signal to noise", `${snr} dB${penalty ? ` <span class="muted small">(${eff} dB at ${c.width} MHz)</span>` : ""}`,
        `noise floor ${noise} dBm${assumed ? " (assumed)" : clamped != null ? ` (the AP reports ${clamped}, which can't be real)` : ""}; bars use the width-adjusted value`);
    })()}
    ${item("Connected for", fmtDur(c.connected_s))}
    ${item("Idle for", c.inactive_ms != null ? fmtDur(c.inactive_ms / 1000) : "–", "time since the client last sent anything")}
    ${item("Data ↓ / ↑", `${fmtBytes(c.tx_bytes)} / ${fmtBytes(c.rx_bytes)}`)}
    ${item("Packets ↓ / ↑", `${c.tx_packets ?? "–"} / ${c.rx_packets ?? "–"}`)}
    ${item("Retries / failed", `${retr ?? "–"}${retryPct} / ${c.tx_failed ?? "–"}`, "frames to the client that had to be sent again / were given up")}
    ${item("Supports", `<span class="nowrap">802.11k ${yesNo(c.k)}</span> · <span class="nowrap">802.11v ${yesNo(c.v)}</span> · <span class="nowrap">MFP ${yesNo(c.mfp)}</span>`,
      "k: neighbour reports, v: BSS transition (usteer can ask it to move), MFP: protected management frames")}
    ${(() => {
      const list = hearsList(c);
      if (!list.length) return "";
      const chips = list.map((h) => `<span class="hear-chip">${esc(h.name)}
        <span class="pill band-pill ${BAND_CLASS[h.band] || "unknown"}">${esc(BAND_SHORT[h.band] || "?")}</span>${signal(h.signal)}</span>`).join("");
      return `<div class="wide" title="the APs in the device's own 802.11k reports, strongest first">
        <span>Device also hears</span><div class="hears">${chips}</div></div>`;
    })()}
  </div>`;
}
// Signal bars from the signal-to-noise ratio (SNR), adjusted for channel width.
// There is no Wi-Fi standard for bars. These steps come from the 802.11 minimum
// receiver sensitivities (20 MHz: MCS 0 -82 dBm, MCS 7 -64, VHT MCS 9 -57) on a
// typical quiet noise floor of -92 dBm, written as SNR: a bar for each step.
const ASSUMED_NOISE = -92;
// thermal noise on 20 MHz is -101 dBm and every receiver adds at least ~3 dB:
// some chipsets report less (e.g. -107), which can't be real, so never go below this
const NOISE_MIN = -98;
const SNR_STEPS = [10, 16, 22, 28, 35, 42];   // dB, for 1..6 bars
const SIGNAL_STEPS = SNR_STEPS.map((s) => s + ASSUMED_NOISE);   // the same on a quiet channel, in dBm

// SNR with the width penalty: wider channels spread the power, so each doubling
// above 20 MHz needs 3 dB more for the same speed level (40: -3, 80: -6, 160: -9)
function effectiveSnr(dbm, noise, width) {
  const used = noise == null ? ASSUMED_NOISE : Math.max(noise, NOISE_MIN);
  const snr = dbm - used;
  const penalty = width > 20 ? Math.round(3 * Math.log2(width / 20)) : 0;
  return { snr, penalty, eff: snr - penalty, noise: used, assumed: noise == null,
           clamped: noise != null && noise < NOISE_MIN ? noise : null };
}
function signalBars(dbm, noise = null, width = 20) {
  const { eff } = effectiveSnr(dbm, noise, width);
  return SNR_STEPS.filter((s) => eff >= s).length;
}
// ctx: the client (or anything with .noise and .width) for SNR; without it the
// usual quiet noise floor and 20 MHz are assumed
function signal(dbm, ctx = {}) {
  if (dbm == null) return "–";
  const width = ctx.width || 20;
  const { snr, penalty, eff, assumed, noise, clamped } = effectiveSnr(dbm, ctx.noise, width);
  const n = SNR_STEPS.filter((s) => eff >= s).length;
  const level = ["none", "weak", "poor", "fair", "good", "great", "excellent"][n];
  const bars = SNR_STEPS.map((_, i) => `<i class="${i < n ? "on" : ""}"></i>`).join("");
  const title = `${level} signal (${n}/6)\n` +
    `signal ${dbm} dBm, noise ${noise} dBm${assumed ? " (assumed)" : clamped != null ? ` (the AP says ${clamped}, which can't be real)` : ""}\n` +
    `SNR ${snr} dB` + (penalty ? `, ${width} MHz channel: -${penalty} dB = ${eff} dB` : ` (${width} MHz)`);
  return `<span class="sig ${level}" title="${esc(title)}"><span class="bars">${bars}</span><span>${dbm} dBm</span></span>`;
}

function renderStatus(st) {
  const devs = st.devices || [];
  if (!st.updated) {
    $("#aps").innerHTML = `<p class="muted">Connecting to the APs…</p>`;
    return;
  }
  const perBand = { "2.4 GHz": 0, "5 GHz": 0, "6 GHz": 0 };
  let online = 0, total = 0;
  for (const d of devs) {
    if (d.online) online++;
    for (const r of d.radios) {
      total += r.clients.length;
      if (r.band in perBand) perBand[r.band] += r.clients.length;
    }
  }
  $("#summary").innerHTML = [
    [`${online}/${devs.length}`, "APs online"],
    [total, "clients"],
    ...Object.entries(perBand).map(([b, n]) => [n, b]),     // every band, 0 too
  ].map(([v, l]) => `<div class="tile"><b>${esc(v)}</b><span>${esc(l)}</span></div>`).join("");
  $("#updated").textContent = `updated ${new Date(st.updated * 1000).toLocaleTimeString()}`;

  lastStatus = st;
  fwStatusChanged();
  renderFound(st);           // (before the tree: with a device selected, the tree fits around its card)
  if (treeVisible()) renderTree(st);
  else tree.quiet = true;
  updateDeviceStatus();
  // searching: only the APs that have a matching client
  const shown = ovQuery ? devs.filter((d) => d.online && d.radios.some((r) => r.clients.some((c) => macMatch(c.mac)))) : devs;
  $("#aps").innerHTML = shown.map(renderAp).join("") ||
    (ovQuery ? "" : `<p class="muted">No APs yet: add them on Network &gt; Devices.</p>`);
}

let lastStatus = null;

// ---- find a client by MAC ----
const macKey = (s) => String(s || "").toLowerCase().replace(/[^0-9a-f]/g, "");
let ovQuery = "";       // normalised search ("" = not searching)
let ovHist = null;      // recent moves of the searched client(s), from the history
const macMatch = (mac) => ovQuery && macKey(mac).includes(ovQuery);

// one entry per device: while it moves, the old AP still lists it for a few seconds; the
// strongest one counts (as in the tree), the others are in "alsoOn"
function findClients(st) {
  const byMac = new Map();
  for (const d of st.devices || []) {
    if (!d.online) continue;
    for (const r of d.radios || []) {
      for (const c of r.clients) {
        if (!macMatch(c.mac)) continue;
        const e = { ...c, ap: d.name, host: d.host, ssid: r.ssid, band: r.band, channel: r.channel, alsoOn: [] };
        const prev = byMac.get(c.mac);
        if (!prev) byMac.set(c.mac, e);
        else if ((c.signal ?? -999) > (prev.signal ?? -999)) {
          byMac.set(c.mac, { ...e, alsoOn: [...prev.alsoOn, prev.ap].filter((n) => n !== d.name) });
        } else if (prev.ap !== d.name && !prev.alsoOn.includes(d.name)) prev.alsoOn.push(d.name);
      }
    }
  }
  return [...byMac.values()].sort((a, b) => a.mac.localeCompare(b.mac));
}

function renderFound(st) {
  const box = $("#ov-found");
  if (!ovQuery) { box.innerHTML = ""; $("#ov-mac-note").textContent = ""; return; }
  const found = findClients(st);
  const moves = (ovHist && ovHist.q === ovQuery) ? ovHist.data : null;
  $("#ov-mac-note").textContent = found.length ? `connected now: ${found.length}` : "not connected to any AP right now";
  const cards = found.map((c) => {
    const mine = moves ? moves.moves.filter((m) => m.type === "move" && m.mac === c.mac) : [];
    const usteer = mine.filter((m) => m.trigger === "usteer").length;
    const ft = mine.filter((m) => m.method === "ft").length;
    return `<div class="card found">
      <div class="card-head"><span class="dot on"></span><h3 class="mac">${esc(c.mac)}</h3>
        <span class="muted">on <b>${esc(c.ap)}</b> (${esc(c.host)})${c.alsoOn.length ? ` · also seen on ${esc(c.alsoOn.join(", "))} (moving)` : ""}</span></div>
      <div class="found-grid">
        <div><span>Network</span><b>${esc(c.ssid)}</b></div>
        <div><span>Band / channel</span><b><span class="pill ${BAND_CLASS[c.band]}">${esc(c.band)}</span> ch ${esc(c.channel ?? "?")}</b></div>
        <div><span>Moves, last 24 h</span><b>${moves ? `${mine.length} <span class="muted small">(${usteer} by usteer, ${ft} with 802.11r)</span>` : "…"}</b></div>
      </div>
      ${clientDetails(c)}
      ${mine.length ? `<div class="small muted">Recent: ${mine.slice(0, 5).map((m) =>
        `${fmtTime(m.ts)} ${esc(m.from.name)} ${esc(BAND_SHORT[m.from.band] || "")} → ${esc(m.to.name)} ${esc(BAND_SHORT[m.to.band] || "")}`).join(" · ")}</div>` : ""}
      <button class="linkish small" data-hist="${esc(c.mac)}">show all its moves in History →</button>
    </div>`;
  }).join("");
  let gone = "";
  if (!found.length && moves && moves.moves.length) {
    const last = moves.moves.find((m) => m.type === "move");
    if (last) gone = `<p class="muted">Last seen moving to <b>${esc(last.to.name)}</b> (${esc(last.to.band)}) at ${fmtTime(last.ts)}.
      <button class="linkish" data-hist="${esc(last.mac)}">History →</button></p>`;
  }
  box.innerHTML = cards || gone;
}

let ovTimer;
$("#ov-mac").addEventListener("input", () => {
  clearTimeout(ovTimer);
  ovTimer = setTimeout(() => {
    const q = macKey($("#ov-mac").value);
    ovQuery = q.length >= 2 ? q : "";
    ovHist = null;
    if (lastStatus) renderStatus(lastStatus);
    if (ovQuery) loadOvHistory();
  }, 200);
});
async function loadOvHistory() {
  if (!can("history")) return;   // the moves part of the search card needs it
  const q = ovQuery;
  try {
    const data = await api("GET", `/api/history?${new URLSearchParams({ hours: 24, mac: q })}`);
    if (q === ovQuery) { ovHist = { q, data }; if (lastStatus) renderStatus(lastStatus); }
  } catch (e) { /* history is optional here */ }
}
setInterval(() => { if (ovQuery) loadOvHistory(); }, 30000);
$("#ov-found").addEventListener("click", (ev) => {
  const b = ev.target.closest("[data-hist]");
  if (!b) return;
  $("#hist-mac").value = b.dataset.hist;
  saveHistFilters();
  showTab("history");
});
const apTab = {};  // AP name -> selected SSID ("" = all), kept across refreshes
const BAND_SHORT = { "2.4 GHz": "2.4G", "5 GHz": "5G", "6 GHz": "6G", unknown: "?" };
const bandOrder = (r) => BANDS.indexOf(r.band);
const clientCount = (radios) => radios.reduce((n, r) => n + r.clients.length, 0);

// usteer should run on every AP when a wifi network uses it (network.json)
function usteerWanted() {
  return !!(saved && saved["wifi-networks"].some((w) => w.usteer === true));
}
const EXIT_TEXT = { 139: "it crashed (segmentation fault)", 134: "it crashed (abort)", 137: "it was killed" };
function usteerWarning(d) {
  const u = d.usteer;
  if (!u || !usteerWanted() || u.running) return "";
  let why;
  if (!u.installed) why = "usteer is not installed on this AP";
  else if (u.exit_code) why = `usteer is not running: ${EXIT_TEXT[u.exit_code] || `it stopped with exit code ${u.exit_code}`}`;
  else if (!u.enabled) why = "usteer is not running and is disabled at boot";
  else why = "usteer is not running";
  return `<div class="ap-warn" title="No band steering or roaming help on this AP, and devices aren't asked for 802.11k signal reports. Restart it on the AP: /etc/init.d/usteer restart, or Apply &quot;usteer&quot;.">⚠ ${esc(why)}</div>`;
}

// the AP's /etc/ap-setup marker: "build c2637dfc894c" (the full ids on hover)
function buildTag(s) {
  if (s.build_id) {
    return `<span class="build-tag" title="${esc(`build ${s.build_id}\nsetup ${s.setup_id || "?"}\n(from the AP's /etc/ap-setup)`)}">build <code>${esc(s.build_id.slice(0, 12))}</code></span>`;
  }
  return `<span class="build-tag muted" title="no build marker in the AP's /etc/ap-setup: not flashed with an image built here">no build marker</span>`;
}

function renderAp(d) {
  const head = `<div class="card-head"><span class="dot ${d.online ? "on" : ""}"></span>
    <h3>${esc(d.name)}</h3><span class="muted">${esc(d.host)}</span>
    ${d.slow ? `<span class="slow-tag" title="it hasn't answered for ${d.slow} s (busy, e.g. restarting its wifi during an apply): this is its last reading">no answer for ${d.slow} s</span>` : ""}
    ${d.online ? `<span class="count">${clientCount(d.radios)} clients</span>` : ""}</div>`;
  if (!d.online) {
    if (d.reflashing) {
      return `<div class="card offline">${head}<div class="warn-text small" title="it comes back with a new SSH host key, which is accepted once">
        reflashing: back in a few minutes (then use Apply changes)</div></div>`;
    }
    return `<div class="card offline">${head}<div class="error" title="${esc(d.error_detail || d.error || "")}">offline: ${esc(d.error)}</div></div>`;
  }
  const meta = `<div class="meta">${esc(d.model || "unknown model")} · up ${fmtDur(d.uptime)} · ${buildTag(d)}</div>${usteerWarning(d)}`;
  if (!d.radios.length) return `<div class="card">${head}${meta}<p class="empty">No active wifi interfaces</p></div>`;

  // one tab per SSID (both bands together), plus "All"
  const bySsid = new Map();
  for (const r of d.radios) {
    if (!bySsid.has(r.ssid)) bySsid.set(r.ssid, []);
    bySsid.get(r.ssid).push(r);
  }
  let sel = ovQuery ? "" : (apTab[d.name] ?? "");   // searching: all SSIDs
  if (sel && !bySsid.has(sel)) sel = "";
  const tabs = [["", "All", d.radios], ...[...bySsid.keys()].sort().map((s) => [s, s, bySsid.get(s)])]
    .map(([value, label, radios]) => `<button class="ssid-tab${value === sel ? " active" : ""}"
        data-ap="${esc(d.name)}" data-ssid="${esc(value)}">${esc(label)}<span class="n">${clientCount(radios)}</span></button>`)
    .join("");

  const radios = [...(sel ? bySsid.get(sel) : d.radios)].sort((a, b) => bandOrder(a) - bandOrder(b));
  const channels = sel ? `<div class="radios">${radios.map((r) =>
      `<span><span class="pill ${BAND_CLASS[r.band] || "unknown"}">${esc(r.band)}</span> ch ${esc(r.channel ?? "?")} · ${r.clients.length}</span>`).join("")}</div>` : "";

  const clients = radios.flatMap((r) => r.clients.map((c) => ({ ...c, ssid: r.ssid, band: r.band, host: d.host, ap: d.name })))
    .filter((c) => !ovQuery || macMatch(c.mac))
    .sort((a, b) => (b.signal ?? -999) - (a.signal ?? -999));
  const cols = sel ? 9 : 10;
  const rows = clients.map((c) => {
    const key = `${d.name}|${c.mac}`;
    const open = openClients.has(key);
    return `<tr class="client-row${open ? " open" : ""}" data-open="${esc(key)}" title="click for details">
      <td class="mac"><button class="linkish mac" data-find="${esc(c.mac)}" title="find this client">${esc(c.mac)}</button></td>
      ${sel ? "" : `<td class="c-ssid">${esc(c.ssid)}</td>`}
      <td class="c-band"><span class="pill band-pill ${BAND_CLASS[c.band] || "unknown"}">${BAND_SHORT[c.band] || "?"}</span></td>
      <td class="c-gen">${wifiGenIcon(c)}</td>
      <td class="c-sig">${signal(c.signal, c)}${clientSignal(c)}</td>
      <td class="c-stat" data-label="Speed now ↓/↑">${fmtBps(c.tx_bps)} / ${fmtBps(c.rx_bps)}</td>
      <td class="c-stat" data-label="Link ↓/↑">${fmtRate(c.tx_rate)} / ${fmtRate(c.rx_rate)}</td>
      <td class="c-stat" data-label="Data ↓/↑">${fmtBytes(c.tx_bytes)} / ${fmtBytes(c.rx_bytes)}</td>
      <td class="c-stat" data-label="Connected">${fmtDur(c.connected_s)}</td>
      <td class="c-more muted">${open ? "▴" : "▾"}</td></tr>
      ${open ? `<tr class="client-details"><td colspan="${cols}">${clientDetails(c)}</td></tr>` : ""}`;
  }).join("");
  const table = clients.length ? `<div class="clients-wrap"><table class="clients"><thead><tr>
      <th>MAC</th>${sel ? "" : "<th>SSID</th>"}<th>Band</th><th title="the client's Wi-Fi generation (what it supports)">Generation</th><th title="first: how the AP hears the device (upload). With the device icon: what the device reports hearing (802.11k, download), when it supports it">Signal</th>
      <th title="actual traffic right now (↓ to the client, ↑ from it)">Speed now ↓/↑</th>
      <th title="the speed the radio link runs at (↓ to the client, ↑ from it)">Link ↓/↑</th>
      <th>Data ↓/↑</th><th>Connected</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>`
    : `<p class="empty">No clients</p>`;

  return `<div class="card">${head}${meta}<div class="ssid-tabs">${tabs}</div>${channels}${table}</div>`;
}

const openClients = new Set();   // "AP|mac" rows showing details (kept across updates)
$("#aps").addEventListener("click", (ev) => {
  const row = ev.target.closest("[data-open]");
  if (row && !ev.target.closest("[data-find]")) {
    const k = row.dataset.open;
    openClients.has(k) ? openClients.delete(k) : openClients.add(k);
    if (lastStatus) renderStatus(lastStatus);
    return;
  }
  const find = ev.target.closest("[data-find]");
  if (find) {
    const box = $("#ov-mac");
    box.value = macKey(box.value) === macKey(find.dataset.find) ? "" : find.dataset.find;  // click again to clear
    box.dispatchEvent(new Event("input"));
    return;
  }
  const tab = ev.target.closest(".ssid-tab");
  if (!tab || !lastStatus) return;
  apTab[tab.dataset.ap] = tab.dataset.ssid;
  renderStatus(lastStatus);
});

async function loadStatus() {
  if (!canStatus()) return;
  try { renderStatus(await api("GET", "/api/status")); } catch (e) { /* server restarting */ }
}

// how often the overview updates: the "every …" select (remembered in this browser)
let statusTimer = null;
try {
  const every = localStorage.getItem("ovEvery");
  if (every && [...$("#ov-every").options].some((o) => o.value === every)) $("#ov-every").value = every;
} catch (e) { /* default */ }
function scheduleStatus() {
  clearTimeout(statusTimer);
  const ms = Number($("#ov-every").value);
  if (!ms) return;  // paused
  statusTimer = setTimeout(async () => {
    // only while the page is visible: a background tab doesn't need updates
    if (!document.hidden) await loadStatus();
    scheduleStatus();
  }, ms);
}
$("#ov-every").addEventListener("change", (ev) => {
  try { localStorage.setItem("ovEvery", ev.target.value); } catch (e) { /* ignore */ }
  loadStatus();
  scheduleStatus();
});
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && Number($("#ov-every").value)) { loadStatus(); scheduleStatus(); }
});
$("#refresh").onclick = async (ev) => {
  ev.target.disabled = true;
  try { renderStatus(await api("POST", "/api/status/refresh")); }
  catch (e) { toast(e.message, true); }
  ev.target.disabled = false;
};

/* ---------------- config editing ---------------- */

function deviceNames() { return draft["access-points"].map((d) => d.name); }

function updateDirty() {
  $("#savebar").hidden = JSON.stringify(draft) === JSON.stringify(saved);
  updateQuickApply();
}

function options(list, value) {
  return list.map(([v, l]) => `<option value="${esc(v)}"${String(v) === String(value) ? " selected" : ""}>${esc(l)}</option>`).join("");
}

// options from network.json that wifi.py sets; they can come from "wifi-defaults"
const WIFI_OPTIONS = [
  ["ieee80211r", "802.11r fast roaming", "bool"],
  ["ft-over-ds", "FT over DS", "bool"],
  ["ft-psk-generate-local", "Generate FT keys locally (PSK)", "bool"],
  ["ieee80211k", "802.11k neighbor reports", "bool"],
  ["bss-transition", "802.11v BSS transition", "bool"],
  ["time-advertisement", "Time advertisement", "bool", "2"],
  ["time-zone", "Time zone (POSIX, e.g. <+04>-4)", "text"],
  ["mode", "Mode", [["ap", "Access point"]]],
];
const WIFI_OPTION_DEFAULTS = {
  mode: "ap", ieee80211r: "1", "ft-over-ds": "0", "ft-psk-generate-local": "1", ieee80211k: "1",
  "bss-transition": "1", "time-advertisement": "2", "time-zone": "UTC0",
};
const wifiOpen = new Set();  // the networks (objects of draft) with the options row open

function optionFields(obj, attrs, disabled) {
  const dis = disabled ? " disabled" : "";
  return WIFI_OPTIONS.map(([k, label, type, on = "1"]) => {
    const v = obj[k] ?? "";
    if (type === "bool") {
      return `<label><input type="checkbox" ${attrs} data-o="${k}" data-on="${on}"
        ${String(v) !== "0" && v !== "" ? "checked" : ""}${dis}> ${esc(label)}</label>`;
    }
    if (type === "text") {
      return `<label class="field"><span>${esc(label)}</span>
        <input type="text" ${attrs} data-o="${k}" value="${esc(v)}"${dis}></label>`;
    }
    return `<label class="field"><span>${esc(label)}</span>
      <select ${attrs} data-o="${k}"${dis}>${options(type, v)}</select></label>`;
  }).join("");
}

function optionValue(el) {
  return el.type === "checkbox" ? (el.checked ? el.dataset.on : "0") : el.value;
}

function wifiDefaults() {
  if (!draft["wifi-defaults"]) draft["wifi-defaults"] = { ...WIFI_OPTION_DEFAULTS };
  return draft["wifi-defaults"];
}

// copy the global values into the networks that use them (the scripts read
// the values from each network)
function syncDefaults() {
  const d = wifiDefaults();
  for (const w of draft["wifi-networks"]) {
    if (w["use-defaults"]) for (const [k] of WIFI_OPTIONS) if (k in d) w[k] = d[k];
  }
}

function renderWifiDefaults() {
  $("#wifi-defaults").innerHTML = optionFields(wifiDefaults(), "data-g", false);
}
function onDefaultsEdit(ev) {
  const el = ev.target;
  if (!el.dataset.o) return;
  wifiDefaults()[el.dataset.o] = optionValue(el);
  syncDefaults();
  renderWifi();
  updateDirty();
}
$("#wifi-defaults").addEventListener("input", onDefaultsEdit);
$("#wifi-defaults").addEventListener("change", onDefaultsEdit);

// ---- one network, one or more bands ----
// A network has a list of "bands". On the AP each band is its own section: the
// network's name on its first band, name + "_2ghz" / "_5ghz" / "_6ghz" on the
// others (as server/network/wifi.py's wifi_sections). A fixed BSSID (an AP's
// "macaddr") and a cron job name these sections.
const BAND_SUFFIX = { "2_4G": "_2ghz", "5G": "_5ghz", "6G": "_6ghz" };
const BAND_ORDER = ["2_4G", "5G", "6G"];
const bandLabel = (b) => (BAND_OPTS.find(([v]) => v === b) || [, b])[1];
const wifiBands = (w) => (Array.isArray(w.bands) ? w.bands : []);
const wifiSections = (w) => wifiBands(w).map((b, i) => [i ? w.name + (BAND_SUFFIX[b] || `_${b}`) : w.name, b]);

// enabled networks with the same SSID on the same band of the same AP
function wifiClashes() {
  const list = draft["wifi-networks"];
  const bad = new Set(), msgs = [];
  list.forEach((a, i) => list.forEach((b, j) => {
    if (j <= i || a.disabled === "1" || b.disabled === "1" || a.ssid !== b.ssid) return;
    const da = a.devices || [], db = b.devices || [];
    if (da.length && db.length && !da.some((d) => db.includes(d))) return;  // never on the same AP
    for (const band of wifiBands(a).filter((x) => wifiBands(b).includes(x))) {
      bad.add(i); bad.add(j);
      msgs.push(`${a.name} and ${b.name} are both "${a.ssid}" on ${bandLabel(band)} on the same AP`);
    }
  }));
  return { bad, msgs };
}
// one network's problems, found before saving: [field, message], with the server's rules
// (validate_config): the name, the SSID (at most 32 bytes), the password hostapd accepts, and
// 6 GHz only with WPA3 (SAE) or OWE
const SIX_G_SECURITY = new Set(["sae", "owe"]);
const PSK_KEY = new Set(["psk", "psk2", "psk-mixed", "sae-mixed"]);   // WPA-PSK: 8-63 characters, or 64 hex digits
const WIFI_NAME = /^[A-Za-z0-9_]+$/;
function wifiRowProblems(w, list) {
  const out = [];
  const sec = splitEncryption(w.encryption)[0], key = String(w.key ?? "");
  const label = w.name || "(no name)";
  if (!WIFI_NAME.test(w.name || "")) out.push(["name", `${label}: the name may only have letters, digits and _`]);
  else if (list.filter((x) => x.name === w.name).length > 1) out.push(["name", `two networks are called ${w.name}`]);
  else {
    // its other bands' sections must not be another network's
    for (const [name, band] of wifiSections(w).slice(1)) {
      const other = list.find((x) => x !== w && wifiSections(x).some(([n]) => n === name));
      if (other) out.push(["name", `${label}'s ${bandLabel(band)} band is saved as ${name}, which ${other.name} also uses: rename one of them`]);
    }
  }
  const ssidBytes = new TextEncoder().encode(w.ssid || "").length;
  if (!ssidBytes) out.push(["ssid", `${label}: the SSID is empty`]);
  else if (ssidBytes > 32) out.push(["ssid", `${label}: the SSID is longer than 32 bytes`]);
  if (!wifiBands(w).length) out.push(["bands", `${label}: tick at least one band`]);
  if (wifiBands(w).includes("6G") && !SIX_G_SECURITY.has(sec)) out.push(["sec", `${label} is on 6 GHz, which only allows WPA3-SAE or OWE`]);
  if (PSK_KEY.has(sec) && !(key.length >= 8 && key.length <= 63) && !/^[0-9a-fA-F]{64}$/.test(key)) {
    out.push(["key", `${label}: the password needs 8 to 63 characters`]);
  } else if (sec === "sae" && !key) out.push(["key", `${label}: the password is empty`]);
  return out;
}
function wifiProblems() {
  const list = draft["wifi-networks"];
  return [...new Set(list.flatMap((w) => wifiRowProblems(w, list).map(([, m]) => m)))];   // a shared name: said once
}

// the bands each AP has a radio for, from /api/ap-bands: {AP name: [bands] | null (not known)}
let apBands = {};
async function loadApBands() {
  if (!can("wifi")) return;
  try { apBands = await api("GET", "/api/ap-bands"); } catch (e) { return; }
  if (draft) markWifiClashes();
}
// the APs of this network that have no radio for this band: apply skips it there
function apsWithoutBand(w, band) {
  const aps = w.devices && w.devices.length ? w.devices : deviceNames();
  return aps.filter((n) => Array.isArray(apBands[n]) && !apBands[n].includes(band));
}
// warned about only when none of the network's APs has a radio for the band, and only while
// it's being ticked (before saving); some APs without it: only its box's tooltip says where
const bandSaved = (w, band) => (((saved && saved["wifi-networks"]) || []).find((x) => x.name === w.name)?.bands || []).includes(band);
function showBandWarnings() {
  const list = draft["wifi-networks"];
  const notes = [];
  document.querySelectorAll("#wifi-table [data-band]").forEach((el) => {
    const w = list[el.dataset.i], band = el.dataset.band;
    const section = w && wifiSections(w).find(([, b]) => b === band);
    const missing = section ? apsWithoutBand(w, band) : [];
    const label = el.closest("label");
    const all = missing.length > 0 && missing.length === (w.devices && w.devices.length ? w.devices.length : deviceNames().length);
    const warn = all && !bandSaved(w, band);
    label.classList.toggle("band-missing", warn);
    if (missing.length) {
      label.title = all ? `None of its APs has a ${bandLabel(band)} radio: ${w.name} won't be on ${bandLabel(band)}.`
        : `No ${bandLabel(band)} radio on ${missing.join(", ")}: ${w.name} won't be on ${bandLabel(band)} there.`;
      if (warn) notes.push(`${w.name} won't be on ${bandLabel(band)}: none of its APs has a ${bandLabel(band)} radio.`);
    } else if (w) {
      label.title = section ? `saved on the APs as ${section[0]}`
        : `would be saved on the APs as ${wifiBands(w).length ? w.name + BAND_SUFFIX[band] : w.name}`;
    }
  });
  const box = $("#wifi-band-note");
  box.hidden = !notes.length;
  box.textContent = notes.length ? `⚠ ${notes.join(" ")}` : "";
}

function markWifiClashes() {
  showBandWarnings();
  const { bad, msgs: clashes } = wifiClashes();
  const list = draft["wifi-networks"];
  document.querySelectorAll("#wifi-table [data-k=name], #wifi-table [data-k=ssid], #wifi-table [data-k=key], #wifi-table [data-sec], #wifi-table .bands")
    .forEach((el) => {
      const field = el.dataset.k || (el.classList.contains("bands") ? "bands" : "sec");
      const hit = wifiRowProblems(list[el.dataset.i], list).filter(([f]) => f === field).map(([, m]) => m);
      if (field === "bands") {
        const clash = bad.has(Number(el.dataset.i));
        if (clash) hit.push(...clashes.filter((m) => m.includes(list[el.dataset.i].name)));
      }
      el.classList.toggle("bad", hit.length > 0);
      if (field === "sec" || hit.length) el.title = hit.join("\n") || "security";
      else if (field === "name") el.title = "letters, digits and _";
      else el.removeAttribute("title");
    });
  const msgs = clashes.length
    ? [`Same SSID on the same band: ${clashes.join("; ")}. Untick that band on one of them.`] : [];
  msgs.push(...wifiProblems());
  const box = $("#wifi-clash");
  box.hidden = !msgs.length;
  box.textContent = msgs.join(" · ");
}

function renderWifi() {
  const vlans = Object.entries(draft.vlans).map(([id, v]) => [id, `${id} · ${v.description || ""}`]);
  const names = deviceNames();
  $("#wifi-table tbody").innerHTML = draft["wifi-networks"].map((w, i) => {
    const all = !w.devices || w.devices.length === 0;
    const global = !!w["use-defaults"];
    const open = wifiOpen.has(w);
    const [sec, cipher] = splitEncryption(w.encryption);
    const ciphers = NO_TKIP.has(sec) ? CIPHERS.filter(([v]) => !v.includes("tkip")) : CIPHERS;
    const picks = names.map((n) => `<label><input type="checkbox" data-i="${i}" data-dev="${esc(n)}"
        ${all || w.devices.includes(n) ? "checked" : ""}${all ? " disabled" : ""}> ${esc(n)}</label>`).join("");
    const odd = wifiBands(w).filter((b) => !BAND_SUFFIX[b]);   // written by hand: shown, not changeable here
    const bands = BAND_ORDER.map((b) => `<label><input type="checkbox" data-i="${i}" data-band="${b}"
        ${wifiBands(w).includes(b) ? "checked" : ""}> ${esc(bandLabel(b))}</label>`).join("")
      + odd.map((b) => `<span class="muted small">${esc(b)} (custom)</span>`).join("");
    const sections = wifiSections(w);
    const row = `<tr${open ? ' class="has-details"' : ""}>
      <td><div class="vlan-net wifi-net">
        <label><span>SSID</span><input type="text" data-i="${i}" data-k="ssid" value="${esc(w.ssid)}" title="the name devices see"></label>
        <label><span>name</span><input type="text" data-i="${i}" data-k="name" value="${esc(w.name)}" pattern="[A-Za-z0-9_]+"
          title="HomeSDN's name for it, and its section on the APs: letters, digits and _"></label></div></td>
      <td><div class="devpick bands" data-i="${i}">${bands}</div></td>
      <td><select data-i="${i}" data-k="vlan">${options(vlans, w.vlan)}</select></td>
      <td><div class="sec">
        <select data-i="${i}" data-sec title="security">${options(withCurrent(SECURITY, sec), sec)}</select>
        <select data-i="${i}" data-cipher title="${NO_CIPHER.has(sec) ? "no cipher to pick for this security" : "cipher"}"
          ${NO_CIPHER.has(sec) ? "disabled" : ""}>${options(withCurrent(ciphers, cipher), cipher)}</select>
        ${sec === "owe" ? `<label class="check owe-tr" title="also an open network with the same SSID, for devices without OWE: devices that can do OWE connect encrypted (OpenWrt 25.12 or newer on the AP; not on 6 GHz, which allows no open network)">
          <input type="checkbox" data-i="${i}" data-owe-tr${w["owe-transition"] === true ? " checked" : ""}> Transition mode</label>` : ""}
        <div class="pw"><input type="password" data-i="${i}" data-k="key" value="${esc(w.key)}" autocomplete="off" aria-label="password"
          placeholder="${NO_CIPHER.has(sec) ? "no password" : "password"}">
          <button class="icon" data-show="${i}" title="show / hide">👁</button></div></div></td>
      <td><div class="vlan-rules">
        <label title="the network is broadcast"><input type="checkbox" data-i="${i}" data-k="enabled" ${w.disabled === "1" ? "" : "checked"}> on</label>
        <label title="roam / band steer this network (usteer)"><input type="checkbox" data-i="${i}" data-usteer ${w.usteer === true ? "checked" : ""}> usteer</label>
        <label title="AP isolation: devices on this network can't reach each other through the AP"><input type="checkbox" data-i="${i}" data-k="isolate" ${w.isolate === "1" ? "checked" : ""}> isolated</label>
      </div></td>
      <td><div class="devpick"><label><b><input type="checkbox" data-i="${i}" data-all ${all ? "checked" : ""}> All</b></label>${picks}</div></td>
      <td><div class="optcell">
        <select data-i="${i}" data-use>${options([["1", "Global"], ["0", "Custom"]], global ? "1" : "0")}</select>
        <button data-more="${i}">${open ? "Hide" : "More"} options</button></div></td>
      <td><button class="icon" data-del="${i}" title="delete">✕</button></td>
    </tr>`;
    if (!open) return row;
    return row + `<tr class="details"><td colspan="8">
      <h4>${esc(w.name)}: ${global ? "using the global settings (pick Custom to change them here)" : "custom settings"}</h4>
      ${sections.length ? `<p class="muted small">On the APs: ${sections.map(([n, b]) => `${esc(bandLabel(b))} is wireless.${esc(n)}`).join(", ")}.</p>` : ""}
      <div class="opts">${optionFields(w, `data-i="${i}"`, global)}</div>
      <div class="cron"><h4>Cron jobs on the APs that have this network (one line each)${
        can("admin") ? "" : ": only an admin can change them (they run as root on the APs)"}</h4>
        ${sections.length > 1 ? `<p class="muted small">Each band is its own section: to switch the whole network, name them all
          (${sections.map(([n]) => `wireless.${esc(n)}`).join(", ")}).</p>` : ""}
        <textarea data-i="${i}" data-cron spellcheck="false" placeholder="0 1 * * * uci set wireless.${esc(w.name)}.disabled=1 &amp;&amp; uci commit wireless &amp;&amp; wifi reload"${
          can("admin") ? "" : " readonly"}>${esc((w.crontab || []).join("\n"))}</textarea></div>
    </td></tr>`;
  }).join("");
  markWifiClashes();
}

// fixed BSSIDs (an AP's "macaddr") are per section: they follow when the sections are renamed
function moveMacaddr(rename) {
  for (const d of draft["access-points"]) {
    if (!d.macaddr) continue;
    const next = {};
    for (const [k, v] of Object.entries(d.macaddr)) if (!(k in rename)) next[k] = v;
    for (const [from, to] of Object.entries(rename)) if (to && from in d.macaddr) next[to] = d.macaddr[from];
    if (Object.keys(next).length) d.macaddr = next; else delete d.macaddr;
  }
}

// tick or untick a band; returns an error, or "" when done
function setWifiBand(w, band, on) {
  const list = draft["wifi-networks"];
  const bands = wifiBands(w);
  if (on) {
    if (bands.includes(band)) return "";
    if (band === "6G" && !SIX_G_SECURITY.has(splitEncryption(w.encryption)[0])) {
      return `6 GHz only allows WPA3-SAE or OWE: change ${w.name}'s security first (every band of a network has the same security).`;
    }
    const name = bands.length ? w.name + BAND_SUFFIX[band] : w.name;
    const owner = list.find((x) => x !== w && wifiSections(x).some(([n]) => n === name));
    if (owner) return `${w.name}'s ${bandLabel(band)} band would be saved on the APs as ${name}, which ${owner.name} already uses: rename or delete it first.`;
    const mine = w.devices || [];
    const other = list.find((x) => x !== w && x.ssid === w.ssid && wifiBands(x).includes(band)
      && (!mine.length || !(x.devices || []).length || mine.some((d) => x.devices.includes(d))));
    if (other) return `${other.name} already has "${w.ssid}" on ${bandLabel(band)}: untick it there first.`;
    w.bands = [...bands, band];
    return "";
  }
  if (!bands.includes(band)) return "";
  if (bands.length === 1) return "A network needs at least one band: delete it instead.";
  // the sections are worked out from the order: the ones after it get new names
  const before = Object.fromEntries(wifiSections(w).map(([n, b]) => [b, n]));
  w.bands = bands.filter((b) => b !== band);
  const after = Object.fromEntries(wifiSections(w).map(([n, b]) => [b, n]));
  const rename = { [before[band]]: null };
  for (const b of w.bands) if (before[b] !== after[b]) rename[before[b]] = after[b];
  moveMacaddr(rename);
  return "";
}

function onWifiEdit(ev) {
  const el = ev.target;
  const i = el.dataset.i;
  if (i === undefined) return;
  const w = draft["wifi-networks"][i];
  if (el.dataset.band !== undefined) {
    if (ev.type !== "change") return;
    const err = setWifiBand(w, el.dataset.band, el.checked);
    if (err) { el.checked = !el.checked; toast(err, true); return; }
    renderWifi();
  } else if (el.dataset.oweTr !== undefined) {
    // (not saved when off: a network without it has no "owe-transition")
    if (el.checked) w["owe-transition"] = true; else delete w["owe-transition"];
  } else if (el.dataset.k === "enabled") w.disabled = el.checked ? "0" : "1";
  else if (el.dataset.k === "isolate") w.isolate = el.checked ? "1" : "0";
  else if (el.dataset.k === "name") {
    const before = wifiSections(w);
    w.name = el.value;
    const after = wifiSections(w);
    moveMacaddr(Object.fromEntries(before.map(([n], j) => [n, after[j][0]]).filter(([a, b]) => a !== b)));
  } else if (el.dataset.sec !== undefined || el.dataset.cipher !== undefined) {
    if (ev.type !== "change") return;
    // security and cipher are one OpenWrt value: "psk2", "psk2+ccmp", ...
    const cell = el.closest(".sec");
    const sec = cell.querySelector("[data-sec]").value;
    let cipher = cell.querySelector("[data-cipher]").value;
    if (NO_CIPHER.has(sec) || (NO_TKIP.has(sec) && cipher.includes("tkip"))) cipher = "";
    if (wifiBands(w).includes("6G") && !SIX_G_SECURITY.has(sec)) {
      toast(`${w.name} is on 6 GHz, which only allows WPA3-SAE or OWE: untick 6 GHz first.`, true);
      renderWifi();
      return;
    }
    w.encryption = cipher ? `${sec}+${cipher}` : sec;
    if (sec !== "owe") delete w["owe-transition"];   // only for OWE
    renderWifi();     // the cipher list depends on the security
  } else if (el.dataset.k) w[el.dataset.k] = el.value;
  else if (el.dataset.o) w[el.dataset.o] = optionValue(el);
  else if (el.dataset.usteer !== undefined) w.usteer = el.checked;
  else if (el.dataset.cron !== undefined) w.crontab = el.value ? el.value.split("\n") : [];
  else if (el.dataset.use !== undefined) {
    if (ev.type !== "change") return;
    w["use-defaults"] = el.value === "1";
    syncDefaults();
    renderWifi();
  } else if (el.dataset.all !== undefined) {
    w.devices = el.checked ? [] : deviceNames();
    renderWifi();
  } else if (el.dataset.dev !== undefined) {
    const set = new Set(w.devices);
    el.checked ? set.add(el.dataset.dev) : set.delete(el.dataset.dev);
    w.devices = deviceNames().filter((n) => set.has(n));
  }
  markWifiClashes();
  updateDirty();
}
$("#wifi-table tbody").addEventListener("input", onWifiEdit);
$("#wifi-table tbody").addEventListener("change", onWifiEdit);
$("#wifi-table tbody").addEventListener("click", (ev) => {
  const show = ev.target.closest("[data-show]");
  if (show) {
    const input = show.parentElement.querySelector("input");
    input.type = input.type === "password" ? "text" : "password";
  }
  const more = ev.target.closest("[data-more]");
  if (more) {
    const w = draft["wifi-networks"][more.dataset.more];
    wifiOpen.has(w) ? wifiOpen.delete(w) : wifiOpen.add(w);
    renderWifi();
  }
  const del = ev.target.closest("[data-del]");
  if (del) {
    const list = draft["wifi-networks"];
    const w = list[del.dataset.del];
    if (confirm(`Delete wifi network "${w.name}" (${w.ssid})?`)) {
      list.splice(del.dataset.del, 1);
      moveMacaddr(Object.fromEntries(wifiSections(w).map(([n]) => [n, null])));
      wifiOpen.delete(w);
      renderWifi();
      updateDirty();
    }
  }
});
$("#wifi-add").onclick = () => {
  const list = draft["wifi-networks"];
  let n = 1;
  while (list.some((w) => wifiSections(w).some(([s]) => s === `new_wifi_${n}` || s.startsWith(`new_wifi_${n}_`)))) n++;
  list.push({ ...WIFI_OPTION_DEFAULTS, ...wifiDefaults(), "use-defaults": true,
    name: `new_wifi_${n}`, ssid: "", encryption: "psk2", key: "", bands: ["2_4G"],
    vlan: Object.keys(draft.vlans)[0] || "1", disabled: "0", isolate: "0", usteer: false, devices: [], crontab: [] });
  renderWifi();
  updateDirty();
};

/* ---------------- VLANs ---------------- */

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
// Terminal: a shell on an AP (Devices > Terminal, admins only).
// The server keeps an SSH shell open (server/terminal.py); this page reads
// what it prints (GET waits until there's something), and sends what's typed
// and the size. xterm.js (static/dependencies/xterm/) is loaded the first time.
let xtermLoading = null;
function loadXterm() {
  if (!xtermLoading) {
    const add = (src) => new Promise((ok, bad) => {
      const el = document.createElement("script");
      el.src = src;
      el.onload = ok;
      el.onerror = () => bad(new Error(`Could not load ${src}.`));
      document.head.append(el);
    });
    const css = document.createElement("link");
    css.rel = "stylesheet";
    css.href = "/static/dependencies/xterm/xterm.css";
    document.head.append(css);
    xtermLoading = add("/static/dependencies/xterm/xterm.js").then(() => add("/static/dependencies/xterm/addon-fit.js"))
      .catch((e) => { xtermLoading = null; throw e; });
  }
  return xtermLoading;
}

let term = null;   // the open one: {name, id, xt, fit, offset, closed, queue, sending, observer}
const TERM_CHUNK = 32 * 1024;   // characters per request (the server takes up to 64 K)

function termState(text, bad) {
  $("#term-state").textContent = text;
  $("#term-state").classList.toggle("bad-text", !!bad);
}

async function openTerminal(name) {
  closeTerminal();
  try { await loadXterm(); } catch (e) { return toast(e.message, true); }
  $("#term").hidden = false;
  $("#term-title").textContent = `Terminal: ${name}`;
  $("#term-reconnect").hidden = true;
  termState("connecting…");
  const xt = new Terminal({
    cursorBlink: true, scrollback: 5000, fontSize: 14,
    fontFamily: 'ui-monospace, "DejaVu Sans Mono", Menlo, Consolas, monospace',
    theme: { background: "#0f1218", foreground: "#e6e9ef", cursor: "#e6e9ef" },
  });
  const fit = new FitAddon.FitAddon();
  xt.loadAddon(fit);
  $("#term-screen").replaceChildren();
  xt.open($("#term-screen"));
  fit.fit();
  xt.focus();
  const t = term = { name, id: null, xt, fit, offset: 0, closed: false, queue: [], sending: false };
  // the box changes size (the window, a phone turned): the terminal follows, and tells the AP
  let frame = 0;
  t.observer = new ResizeObserver(() => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => { if (term === t) fit.fit(); });
  });
  t.observer.observe($("#term-screen"));
  xt.onResize(({ cols, rows }) => {
    if (t.id && !t.closed) api("POST", `/api/terminals/${t.id}/resize`, { cols, rows }).catch(() => {});
  });
  xt.onData((data) => termSend(t, data, false));
  xt.onBinary((data) => termSend(t, data, true));
  let r;
  try {
    r = await api("POST", "/api/terminals", { name, cols: xt.cols, rows: xt.rows });
  } catch (e) {
    if (term === t) termEnded(t, `Not connected: ${e.message}`);
    return;
  }
  t.id = r.id;
  if (term !== t) return termDelete(t);   // closed while it was connecting
  termState(`root@${r.host}`);
  if (t.queue.length) termFlush(t);       // typed while connecting
  termPoll(t);
}

function termSend(t, data, binary) {
  if (t.closed) return;
  for (let i = 0; i < data.length; i += TERM_CHUNK) {
    const part = data.slice(i, i + TERM_CHUNK);
    const last = t.queue[t.queue.length - 1];
    // keystrokes typed while one is on its way go together in the next request
    if (last && last.binary === binary && last.data.length + part.length <= TERM_CHUNK) last.data += part;
    else t.queue.push({ data: part, binary });
  }
  if (t.id) termFlush(t);
}

// one request at a time, so what's typed arrives in order
async function termFlush(t) {
  if (t.sending) return;
  t.sending = true;
  while (t.queue.length && !t.closed && term === t) {
    try {
      await api("POST", `/api/terminals/${t.id}/input`, t.queue.shift());
    } catch (e) {
      termEnded(t, e.message);
      break;
    }
  }
  t.sending = false;
}

async function termPoll(t) {
  while (term === t && !t.closed) {
    let r;
    try {
      r = await api("GET", `/api/terminals/${encodeURIComponent(t.id)}?offset=${t.offset}`);
    } catch (e) {
      if (term === t) termEnded(t, `Disconnected: ${e.message}`);
      return;
    }
    if (term !== t) return;
    if (r.data) t.xt.write(Uint8Array.from(atob(r.data), (c) => c.charCodeAt(0)));
    t.offset = r.offset;
    if (r.closed) {
      return termEnded(t, r.exit_status != null ? `The shell ended (exit status ${r.exit_status}).` : "The connection ended.");
    }
  }
}

function termEnded(t, why) {
  if (t.closed) return;
  t.closed = true;
  termState(why, true);
  t.xt.write(`\r\n\x1b[2m[${why.replace(/[\x00-\x1f]/g, " ")}]\x1b[0m\r\n`);
  $("#term-reconnect").hidden = false;
}

// close it on the server (also from pagehide: keepalive lets it go out as the page goes)
function termDelete(t) {
  if (!t.id) return;
  fetch(`/api/terminals/${encodeURIComponent(t.id)}`, { method: "DELETE", keepalive: true }).catch(() => {});
}

function closeTerminal() {
  const t = term;
  if (!t) return;
  term = null;
  if (!t.closed) termDelete(t);
  t.closed = true;
  t.observer.disconnect();
  t.xt.dispose();
  $("#term").hidden = true;
}
$("#term-close").onclick = closeTerminal;
$("#term-reconnect").onclick = () => term && openTerminal(term.name);
window.addEventListener("pagehide", () => { if (term && !term.closed) termDelete(term); });

$("#dev-add").onclick = () => {
  // a name no AP has yet (after a delete, "ap<count+1>" can be taken)
  let n = draft["access-points"].length + 1;
  while (deviceNames().includes(`ap${n}`)) n++;
  draft["access-points"].push({ name: `ap${n}`, addresses: {}, host: "" });
  renderDevices();
  showVlanProblems();
  updateDirty();
};

/* ---------------- discovery: APs built here, found by multicast (mDNS) ---------------- */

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

/* ---------------- channels ---------------- */

const RADIO_BANDS = [["2_4G", "2.4 GHz"], ["5G", "5 GHz"], ["6G", "6 GHz"]];

// what each AP's radios can do, from /api/radios: {name: {caps: {band: ...}} | {error}}
let radioCaps = null;
let countries = [];

async function loadRadioCaps(refresh = false) {
  if (!can("channels")) return;
  $("#caps-status").textContent = "reading the radios…";
  try {
    const r = await api("GET", `/api/radios${refresh ? "?refresh=1" : ""}`);
    radioCaps = r.devices;
    countries = r.countries || [];
    const off = Object.entries(radioCaps).filter(([, v]) => !v.caps).map(([n]) => n);
    $("#caps-status").textContent = off.length ? `not read (offline?): ${off.join(", ")}` : "";
  } catch (e) {
    $("#caps-status").textContent = `could not read the radios: ${e.message}`;
  }
  renderRadios();
}
$("#caps-refresh").onclick = () => loadRadioCaps(true);

function capsFor(name, band) {
  const c = radioCaps && radioCaps[name];
  if (!c || !c.caps) return undefined;      // unknown (not read / offline)
  return c.caps[band] || null;              // null = this AP has no such radio
}

function validChannels(caps, width) {
  const w = Number(width || (caps.current && caps.current.width) || 20);
  const ok = caps.widths.filter((x) => x <= w);
  const use = ok.length ? Math.max(...ok) : caps.widths[0];
  return { width: use, list: caps.valid[String(use)] || caps.allowed };
}

// most power allowed for these settings: depends on the channel (country
// limit for that part of the band, and the hardware's limit)
function maxPower(caps, r) {
  const { width } = validChannels(caps, r.width);
  const table = (caps.power || {})[String(width)] || {};
  let ch = r.channel;
  if (!ch) ch = caps.current && caps.current.channel;      // as is: the channel it is on
  if (ch && ch !== "auto" && table[String(ch)] != null) return { max: table[String(ch)], channel: ch };
  const all = Object.values(table).filter((v) => v != null);
  return { max: all.length ? Math.max(...all) : caps.max_txpower, channel: null };
}

// problems with one AP band's settings (empty = fine or can't tell)
function radioRowProblems(d, band, label) {
  const r = (d.radios || {})[band];
  const caps = capsFor(d.name, band);
  if (!r || caps === undefined) return [];
  if (caps === null) return [`${label} settings, but this AP has no ${label} radio`];
  const out = [];
  if (r.width && !caps.widths.includes(Number(r.width))) {
    out.push(`width ${r.width} MHz not supported (max ${Math.max(...caps.widths)} MHz)`);
  }
  if (r.channel && r.channel !== "auto") {
    const { width, list } = validChannels(caps, r.width);
    if (!list.includes(Number(r.channel))) out.push(`channel ${r.channel} can't be used at ${width} MHz`);
  }
  const { max, channel } = maxPower(caps, r);
  if (r.txpower && max != null && Number(r.txpower) > max) {
    out.push(`power ${r.txpower} dBm is above the maximum ${max} dBm${channel ? ` on channel ${channel}` : ""}`);
  }
  return out;
}

function radioProblems() {
  const out = [];
  const c = draft["wireless-country"];
  if (c && countries.length && !countries.some(([code]) => code === c)) out.push(`wireless country ${c} is not known to OpenWrt`);
  for (const d of draft["access-points"]) {
    for (const [band, label] of RADIO_BANDS) {
      for (const p of radioRowProblems(d, band, label)) out.push(`${d.name} ${label}: ${p}`);
    }
  }
  return out;
}

function renderCountry() {
  const cur = draft["wireless-country"] || "";
  const list = countries.length ? countries : (cur ? [[cur, ""]] : []);
  const opts = [["", "– not set (leave as is)"], ...list.map(([c, n]) => [c, n ? `${c} – ${n}` : c])];
  if (cur && !list.some(([c]) => c === cur)) opts.push([cur, `${cur} (unknown)`]);
  $("#ch-country").innerHTML = options(opts, cur);
}

// the Power cell: a list, not a number to type. "auto": no power set, the radio picks
// (shown with what it runs at, or will: the most allowed); "max": the most allowed on its
// channel, worked out when it's applied; or a number of dBm, up to that limit.
// caps null: the AP couldn't be read (no limits known: 0 to 30 dBm)
const TXPOWER_UNKNOWN_MAX = 30;
function txpowerSelect(at, r, caps, bad) {
  const value = r.txpower === "" ? "auto" : String(r.txpower ?? "");   // "": auto, from before it had a name
  let max = null, channel = null, autoNow = null;
  if (caps) {
    ({ max, channel } = maxPower(caps, r));
    const cur = caps.current || {};
    // on auto now (and on the channel picked): what it really runs at; otherwise the most allowed
    const sameChannel = !r.channel || r.channel === "auto" || String(r.channel) === String(cur.channel);
    autoNow = cur.txpower_auto && cur.txpower != null && sameChannel ? cur.txpower : max;
  }
  const dbm = (x) => (x != null ? ` (${x} dBm)` : "");
  const where = max != null ? (channel ? ` on channel ${channel}` : " (depends on the channel)") : "";
  const top = max ?? TXPOWER_UNKNOWN_MAX;
  const opts = [["", "– as is"], ["auto", `auto${dbm(autoNow)}`], ["max", `max${dbm(max)}`],
    ...Array.from({ length: top + 1 }, (_, i) => [String(i), `${i} dBm`])];
  if (value && !opts.some(([v]) => v === value)) {
    opts.push([value, /^\d+$/.test(value) && max != null ? `${value} dBm (above the max ${max})` : `${value} (custom)`]);
  }
  const title = `the transmit power. auto: the radio picks (the most allowed); max: the most allowed${where}, ` +
    "set when it's applied; or a fixed power" + (max != null ? `. Most allowed${where}: ${max} dBm` : "");
  return `<select ${at} data-f="txpower" class="txpower${bad ? " bad" : ""}" title="${esc(title)}">${options(opts, value)}</select>`;
}

// 6 GHz only when some AP has a 6 GHz radio (or 6 GHz settings, to fix): most have none
const has6g = () => draft["access-points"].some((d) => (d.radios && d.radios["6G"]) || capsFor(d.name, "6G"));
const radioBands = () => RADIO_BANDS.filter(([b]) => b !== "6G" || has6g());
// an AP's rows: no 6 GHz row for one known to have no 6 GHz radio (and no 6 GHz settings)
const radioRowBands = (d) => radioBands().filter(([b]) => b !== "6G" || capsFor(d.name, b) !== null || (d.radios && d.radios[b]));

function renderRadios() {
  if (!draft) return;   // config not loaded yet
  renderCountry();
  $("#radio-table tbody").innerHTML = draft["access-points"].map((d, i) => radioRowBands(d).map(([b, label], j) => {
    const r = (d.radios || {})[b] || {};
    const caps = capsFor(d.name, b);
    const at = `data-i="${i}" data-band="${b}"`;
    const head = `<tr${j === 0 ? ' class="first"' : ""}>
      <td>${j === 0 ? `<label class="ap-tick" title="tick it for Set several at once"><input type="checkbox" data-rsel="${esc(d.name)}"${
        radioSel.has(d.name) ? " checked" : ""}> <b>${esc(d.name)}</b></label>` : ""}</td>
      <td><span class="pill ${BAND_CLASS[label] || "unknown"}">${label}</span></td>`;
    if (caps === null) {
      const bad = Object.keys(r).length;
      return `${head}<td class="muted" colspan="3">no ${label} radio</td>
        <td class="chk">${bad ? `has settings for a radio it doesn't have <button class="icon" data-clear="${i}" data-band="${b}">clear</button>` : ""}</td></tr>`;
    }
    const probs = radioRowProblems(d, b, label);
    const has = (word) => probs.some((p) => p.startsWith(word));
    let chCell, wCell, now = "–", pCell;
    if (caps) {
      const cur = caps.current || {};
      now = `ch ${cur.channel ?? "?"} · ${cur.width ?? "?"} MHz · ${cur.txpower ?? "?"} dBm`;
      const { width, list } = validChannels(caps, r.width);
      const pw = (caps.power || {})[String(width)] || {};
      const radarSeen = caps.radar_seen || [];
      const chOpts = [["", "– as is"], ["auto", "auto"], ...list.map((c) => {
        const notes = [];
        if (radarSeen.includes(c)) notes.push("⚠ radar detected here");
        else if (caps.weather.includes(c)) notes.push("weather radar, 10 min wait");
        else if (caps.dfs.includes(c)) notes.push("radar, 1 min wait");
        if (pw[String(c)] != null) notes.push(`max ${pw[String(c)]} dBm`);
        return [String(c), notes.length ? `${c} (${notes.join(", ")})` : String(c)];
      })];
      if (r.channel && !chOpts.some(([v]) => v === String(r.channel))) chOpts.push([String(r.channel), `${r.channel} (not valid at ${width} MHz)`]);
      chCell = `<select ${at} data-f="channel" class="${has("channel") ? "bad" : ""}">${options(chOpts, r.channel ?? "")}</select>`;
      const wOpts = [["", "– as is"], ...caps.widths.map((w) => [String(w), `${w} MHz`])];
      if (r.width && !caps.widths.includes(Number(r.width))) wOpts.push([String(r.width), `${r.width} MHz (not supported)`]);
      wCell = `<select ${at} data-f="width" class="${has("width") ? "bad" : ""}">${options(wOpts, r.width ?? "")}</select>`;
      pCell = txpowerSelect(at, r, caps, has("power"));
    } else {
      chCell = `<input type="text" ${at} data-f="channel" value="${esc(r.channel ?? "")}" placeholder="as is" title="number or auto">`;
      wCell = `<select ${at} data-f="width">${options([["", "– as is"], ["20", "20 MHz"], ["40", "40 MHz"], ["80", "80 MHz"],
        ["160", "160 MHz"], ["320", "320 MHz"]], r.width ?? "")}</select>`;
      pCell = txpowerSelect(at, r, null, false);
      now = radioCaps ? "AP not reachable, can't check" : "reading…";
    }
    const chk = !caps ? "" : probs.length ? probs.map(esc).join("<br>") : Object.keys(r).length ? "✓ fits the radio" : "";
    return `${head}<td>${chCell}</td><td>${wCell}</td><td>${pCell}</td>
      <td class="now"><span class="muted small">${esc(now)}</span>${chk ? `<div class="chk${probs.length ? "" : " ok"}">${chk}</div>` : ""}</td></tr>`;
  }).join("")).join("");
  const probs = radioProblems();
  $("#radio-problems").textContent = probs.length ? `Fix before saving: ${probs.join(" · ")}` : "";
  const names = draft["access-points"].map((d) => d.name);
  $("#radio-sel-all").checked = names.length > 0 && names.every((n) => radioSel.has(n));
  $("#radio-sel-all").indeterminate = !$("#radio-sel-all").checked && names.some((n) => radioSel.has(n));
  renderBulk();
}

// Set several at once: the ticked APs, one band, only the fields picked ("" = no change).
// Offered: what every ticked AP that has the band can use (channels at the width, power up to the lowest max)
const radioSel = new Set();   // AP names ticked
const BULK_KEEP = "";         // no change
const BULK_CLEAR = "-";       // back to "as is"
const GENERIC_CHANNELS = {   // when no ticked AP could be read: the usual ones (each row checks them once read)
  "2_4G": [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13],
  "5G": [36, 40, 44, 48, 52, 56, 60, 64, 100, 104, 108, 112, 116, 120, 124, 128, 132, 136, 140, 144, 149, 153, 157, 161, 165],
  "6G": Array.from({ length: 59 }, (_, k) => 1 + 4 * k),
};
const bulkAps = () => draft["access-points"].filter((d) => radioSel.has(d.name));

function bulkChoices(band, width, channel) {
  const aps = bulkAps();
  const known = aps.map((d) => capsFor(d.name, band)).filter(Boolean);   // read, with that radio
  const inter = (lists) => lists.reduce((a, l) => a.filter((x) => l.includes(x)));
  const widths = known.length ? inter(known.map((c) => c.widths)) : [20, 40, 80, 160, 320].filter((w) => band !== "2_4G" || w <= 40);
  // each AP's width: the one picked here, else its own setting, else what it runs at
  const chans = known.length ? inter(aps.filter((d) => capsFor(d.name, band)).map((d) => {
    const caps = capsFor(d.name, band), r = (d.radios || {})[band] || {};
    return validChannels(caps, width && width !== BULK_CLEAR ? width : r.width).list;
  })) : GENERIC_CHANNELS[band];
  const dfs = new Set(known.flatMap((c) => c.dfs)), weather = new Set(known.flatMap((c) => c.weather));
  const maxes = aps.filter((d) => capsFor(d.name, band)).map((d) => {
    const caps = capsFor(d.name, band), r = (d.radios || {})[band] || {};
    const ch = channel && ![BULK_CLEAR, "auto"].includes(channel) ? channel : r.channel;
    return maxPower(caps, { ...r, channel: ch, width: width && width !== BULK_CLEAR ? width : r.width }).max;
  }).filter((m) => m != null);
  return { aps, known, widths, chans, dfs, weather, maxPower: maxes.length ? Math.min(...maxes) : null };
}

function renderBulk() {
  if (!draft) return;
  const bands = radioBands();
  const band = bands.some(([b]) => b === $("#bulk-band").value) ? $("#bulk-band").value : bands[0][0];
  $("#bulk-band").innerHTML = options(bands, band);
  const keep = (id) => $(id).value;
  const [w0, c0, p0] = [keep("#bulk-width"), keep("#bulk-channel"), keep("#bulk-power")];
  const c = bulkChoices(band, w0, c0);
  const wOpts = [[BULK_KEEP, "no change"], [BULK_CLEAR, "– as is"], ...c.widths.map((w) => [String(w), `${w} MHz`])];
  const cOpts = [[BULK_KEEP, "no change"], [BULK_CLEAR, "– as is"], ["auto", "auto"], ...c.chans.map((x) => {
    const note = c.weather.has(x) ? " (weather radar, 10 min wait)" : c.dfs.has(x) ? " (radar, 1 min wait)" : "";
    return [String(x), `${x}${note}`];
  })];
  const top = c.maxPower ?? TXPOWER_UNKNOWN_MAX;
  const pOpts = [[BULK_KEEP, "no change"], [BULK_CLEAR, "– as is"], ["auto", "auto"], ["max", "max"],
    ...Array.from({ length: top + 1 }, (_, k) => [String(k), `${k} dBm`])];
  // a value picked before that the new choices don't have goes back to "no change"
  const pick = (opts, v) => (opts.some(([x]) => x === v) ? v : BULK_KEEP);
  $("#bulk-width").innerHTML = options(wOpts, pick(wOpts, w0));
  $("#bulk-channel").innerHTML = options(cOpts, pick(cOpts, c0));
  $("#bulk-power").innerHTML = options(pOpts, pick(pOpts, p0));
  const label = (RADIO_BANDS.find(([b]) => b === band) || [, band])[1];
  const without = c.aps.filter((d) => capsFor(d.name, band) === null).map((d) => d.name);
  const unread = c.aps.filter((d) => capsFor(d.name, band) === undefined).map((d) => d.name);
  const all = draft["access-points"].length > 0 && draft["access-points"].every((d) => radioSel.has(d.name));
  $("#bulk-all").textContent = all ? "No APs" : "All APs";
  $("#bulk-who").textContent = !c.aps.length ? "tick the APs in the list below, or All APs"
    : `${c.aps.length} AP${c.aps.length > 1 ? "s" : ""}: ${c.aps.map((d) => d.name).join(", ")}` +
      (without.length ? ` · no ${label} radio, skipped: ${without.join(", ")}` : "") +
      (unread.length ? ` · not read, not checked: ${unread.join(", ")}` : "") +
      (c.maxPower != null ? ` · power up to ${c.maxPower} dBm (the lowest max)` : "");
  const any = [$("#bulk-width"), $("#bulk-channel"), $("#bulk-power")].some((el) => el.value !== BULK_KEEP);
  $("#bulk-set").disabled = !c.aps.length || !any || c.aps.length === without.length;
  $("#bulk-bar").hidden = !can("channels");
}
["#bulk-band", "#bulk-width", "#bulk-channel", "#bulk-power"].forEach((id) => $(id).addEventListener("change", renderBulk));
$("#bulk-set").onclick = () => {
  const band = $("#bulk-band").value;
  const label = (RADIO_BANDS.find(([b]) => b === band) || [, band])[1];
  const set = { width: $("#bulk-width").value, channel: $("#bulk-channel").value, txpower: $("#bulk-power").value };
  const done = [], skipped = [];
  for (const d of bulkAps()) {
    if (capsFor(d.name, band) === null) { skipped.push(d.name); continue; }
    const radios = (d.radios = d.radios || {});
    const r = (radios[band] = radios[band] || {});
    for (const [f, v] of Object.entries(set)) {
      if (v === BULK_KEEP) continue;
      if (v === BULK_CLEAR) delete r[f]; else r[f] = v;
    }
    if (!Object.keys(r).length) delete radios[band];
    if (!Object.keys(radios).length) delete d.radios;
    done.push(d.name);
  }
  renderRadios();
  updateDirty();
  const what = Object.entries(set).filter(([, v]) => v !== BULK_KEEP)
    .map(([f, v]) => `${{ width: "width", channel: "channel", txpower: "power" }[f]} ${v === BULK_CLEAR ? "as is" : v}`).join(", ");
  toast(`${label}: ${what} on ${done.join(", ") || "no AP"}` + (skipped.length ? ` (no ${label} radio: ${skipped.join(", ")})` : "") +
        ". Check the list, then Save.");
};
$("#bulk-all").onclick = () => {
  const all = draft["access-points"].every((d) => radioSel.has(d.name));
  for (const d of draft["access-points"]) all ? radioSel.delete(d.name) : radioSel.add(d.name);
  renderRadios();
};
$("#radio-sel-all").addEventListener("change", (ev) => {
  for (const d of draft["access-points"]) ev.target.checked ? radioSel.add(d.name) : radioSel.delete(d.name);
  renderRadios();
});

function onRadioEdit(ev) {
  const el = ev.target;
  if (el.dataset.rsel !== undefined) {
    if (ev.type !== "change") return;
    el.checked ? radioSel.add(el.dataset.rsel) : radioSel.delete(el.dataset.rsel);
    return renderRadios();
  }
  if (el.dataset.f === undefined) return;
  const d = draft["access-points"][el.dataset.i];
  const radios = (d.radios = d.radios || {});
  const r = (radios[el.dataset.band] = radios[el.dataset.band] || {});
  const v = el.value.trim();
  if (v === "") delete r[el.dataset.f];
  else r[el.dataset.f] = el.dataset.f === "channel" ? v.toLowerCase() : v;
  if (!Object.keys(r).length) delete radios[el.dataset.band];
  if (!Object.keys(radios).length) delete d.radios;
  updateDirty();
  if (ev.type === "change") renderRadios();  // re-check (a new width changes the valid channels)
}
$("#radio-table tbody").addEventListener("input", onRadioEdit);
$("#radio-table tbody").addEventListener("change", onRadioEdit);
$("#radio-table tbody").addEventListener("click", (ev) => {
  const b = ev.target.closest("[data-clear]");
  if (!b) return;
  const d = draft["access-points"][b.dataset.clear];
  delete d.radios[b.dataset.band];
  if (!Object.keys(d.radios).length) delete d.radios;
  renderRadios();
  updateDirty();
});
$("#ch-country").addEventListener("change", (ev) => {
  const v = ev.target.value;
  if (v) draft["wireless-country"] = v; else delete draft["wireless-country"];
  renderRadios();
  updateDirty();
});

let planResult = null;
["#plan-2g", "#plan-5g", "#plan-6g"].forEach((id) => $(id).addEventListener("change", (ev) => {
  $(`#${ev.target.dataset.custom}`).hidden = ev.target.value !== "custom";
}));
$("#plan-run").onclick = async () => {
  const samples = Number($("#plan-samples").value);
  const btn = $("#plan-run");
  btn.disabled = true;
  $("#plan-busy").textContent = `Measuring for about ${samples} s…`;
  try {
    const pick = (id) => {
      const sel = $(id);
      if (sel.value !== "custom") return sel.value;
      const v = $(`#${sel.dataset.custom}`).value.trim();
      if (!/^\d+(\s*,\s*\d+)*$/.test(v)) throw new Error(`enter the ${sel.previousSibling.textContent.trim()} channels as numbers with commas`);
      return v;
    };
    planResult = await api("POST", "/api/channels/plan", {
      samples, channels_2g: pick("#plan-2g"), channels_5g: pick("#plan-5g"), channels_6g: pick("#plan-6g"),
      own_only: $("#plan-own").checked, keep_width: $("#plan-keepw").checked,
      ignore_radar: $("#plan-radar").checked,
    });
    planResult.keep_width = $("#plan-keepw").checked;
    renderPlan();
  } catch (e) {
    toast(`Planning failed: ${e.message}`, true);
  } finally {
    btn.disabled = false;
    $("#plan-busy").textContent = "";
  }
};

function renderPlan() {
  const box = $("#plan-result");
  if (!planResult) { box.innerHTML = ""; return; }
  const p = planResult;
  let html = `<p class="muted small">${p.aps} AP(s) measured${p.missing.length ? `, offline and left out: ${esc(p.missing.join(", "))}` : ""}.</p>`;
  for (const [band, label] of RADIO_BANDS) {
    const b = p.bands[band];
    if (!b) continue;
    const gain = b.current_score ? Math.round((b.score / b.current_score - 1) * 100) : null;
    html += `<div class="plan-band"><h3><span class="pill ${BAND_CLASS[label]}">${label}</span>
      ${b.width ? ` width ${b.width} MHz` : ""}${gain != null ? ` · estimated capacity ${gain >= 0 ? "+" : ""}${gain}%` : ""}</h3>
      <div class="table-wrap"><table class="edit hist"><thead><tr><th>AP</th><th>Channel now → plan</th><th>Width now → plan</th>
        <th>Clients</th><th>Shares with</th><th>Notes</th></tr></thead><tbody>
      ${b.rows.map((r) => {
        const ch = r.plan == null ? "no usable channel" :
          `${r.current ?? "?"} → <b${r.current !== r.plan ? ' class="changed"' : ""}>${r.plan}</b>`;
        const w = `${r.current_width ?? "?"} → <b${r.current_width !== r.width ? ' class="changed"' : ""}>${r.width}</b> MHz`;
        const share = r.shares_with.map((s) => `${esc(s.name)} (${Math.round(s.overlap * 100)}%)`).join(", ") || "–";
        const notes = [r.weather ? "weather radar: 10 min wait at boot" : r.dfs ? "radar channel: 1 min wait at boot" : "",
          r.max_txpower != null ? `max ${r.max_txpower} dBm here` : ""].filter(Boolean).join(" · ");
        return `<tr><td>${esc(r.name)}</td><td>${ch}</td><td>${w}</td><td>${r.clients}</td><td>${share}</td>
          <td class="muted small">${esc(notes)}</td></tr>`;
      }).join("")}</tbody></table></div>
      ${b.radar.length ? `<p class="small">⚠ Radar was detected on channels ${b.radar.join(", ")} (by ${esc(b.radar_by.join(", "))}); the plan avoids them.</p>` : ""}
      ${b.trials.length > 1 ? `<p class="muted small">Widths tried (capacity): ${b.trials.map((t) =>
        `${t.width} MHz ${t.score}${t.width === b.width ? " ✓" : ""}`).join(", ")}</p>` : ""}
      <p class="muted small">${b.conflicts.length ? `Still sharing: ${b.conflicts.map((c) => `${esc(c.a)}–${esc(c.b)} (${c.weight})`).join(", ")}`
        : "No neighbours share a channel."}</p>
      <details><summary>Neighbour table (how much two APs hear the same devices; higher = closer)</summary>
        <div class="table-wrap"><table class="matrix"><thead><tr><th></th>${b.names.map((n) => `<th>${esc(n)}</th>`).join("")}</tr></thead>
        <tbody>${b.weights.map((row, i) => `<tr><th>${esc(b.names[i])}</th>${row.map((v) => `<td>${v == null ? "–" : v}</td>`).join("")}</tr>`).join("")}</tbody></table></div>
      </details></div>`;
  }
  if (p.changes.length) html += `<details><summary>${p.changes.length} field(s) that would be filled in</summary>
    <ul class="small">${p.changes.map((c) => `<li>${esc(c)}</li>`).join("")}</ul></details>`;
  html += `<div class="toolbar" style="margin-top:10px">
    <button id="plan-save" class="primary">Save plan</button>
    <button id="plan-use">Only fill in the table</button>
    <span class="muted small">Save plan keeps it as a pending change. Then Apply (Pending changes) puts it on the APs.</span></div>`;
  box.innerHTML = html;
  $("#plan-use").onclick = () => {
    usePlan();
    toast("Plan put in the table below. Check it, then Save.");
  };
  $("#plan-save").onclick = async () => {
    const otherEdits = !$("#savebar").hidden;
    if (otherEdits && !confirm("You have other unsaved changes. Save them together with the plan?")) return;
    usePlan();
    try {
      await save();
      toast("Plan saved as a pending change: see Pending changes, then Apply.");
    } catch (e) {
      toast(`Not saved: ${e.message}`, true);
    }
  };
}

function usePlan() {
  const sug = Object.fromEntries(planResult.suggested["access-points"].map((d) => [d.name, d.radios || {}]));
  for (const d of draft["access-points"]) {
    const s = sug[d.name];
    if (!s) continue;
    d.radios = d.radios || {};
    for (const [band, cfg] of Object.entries(s)) {
      const r = (d.radios[band] = d.radios[band] || {});
      if (cfg.channel != null) r.channel = cfg.channel;
      if (cfg.width != null && (!planResult.keep_width || r.width == null)) r.width = cfg.width;
      // the planner fills in a missing power, or lowers it to what the new
      // channel allows (AE 5 GHz 36-48: 17 dBm); it never raises it
      if (cfg.txpower != null && (r.txpower == null || Number(r.txpower) > Number(cfg.txpower))) {
        r.txpower = cfg.txpower;
      }
      // and in case the table holds something the planner didn't see
      const caps = capsFor(d.name, band);
      if (caps && r.txpower != null) {
        const { max } = maxPower(caps, r);
        if (max != null && Number(r.txpower) > max) r.txpower = String(max);
      }
    }
  }
  renderRadios();
  updateDirty();
}

/* ---------------- usteer (roaming) ---------------- */

// usteer's settings, in groups: [title, note, [[key, label, help, type, unit]]]
const STEER_GROUPS = [
  ["Moving clients to a better AP", "when a client is asked to look, and moved", [
    ["roam_scan_snr", "Look for a better AP below", "the client is asked to scan when its signal drops under this", "num", "dBm"],
    ["roam_trigger_snr", "Move to a better AP below", "under this the client is moved if another AP is better", "num", "dBm"],
    ["signal_diff_threshold", "Other AP must be better by", "avoids clients bouncing between two APs", "num", "dB"],
    ["roam_trigger_interval", "Roaming check interval", "", "num", "ms"],
  ]],
  ["Band steering to 5 GHz", "strong 2.4 GHz clients to 5 GHz", [
    ["band_steering_min_snr", "Move to 5 GHz when 2.4 GHz is above", "only clients this strong on 2.4 GHz are moved to 5 GHz", "num", "dBm"],
    ["band_steering_interval", "Band steering interval", "", "num", "ms"],
  ]],
  ["Between the APs", "how the APs talk to each other", [
    ["network", "Network the APs talk on", "the VLAN usteer uses to find the other APs (it needs an address there: static or dhcp)", "vlan", ""],
    ["link_measurement_interval", "Link measurement interval", "how often clients are asked how well they hear the AP (802.11k)", "num", "ms"],
    ["local_mode", "Local mode", "on: don't talk to the other APs (no roaming between them)", "bool", ""],
    ["ipv6", "Use IPv6", "", "bool", ""],
  ]],
  ["Logging", "what usteer writes down", [
    ["syslog", "Log to syslog", "usteer's messages in the AP's log (logread)", "bool", ""],
  ]],
];
const STEER_FIELDS = STEER_GROUPS.flatMap(([, , fields]) => fields);

function steerShow(v, type) {
  if (v == null || v === "") return "–";
  if (Array.isArray(v)) return v.join(", ") || "–";
  if (type === "bool") return String(v) === "1" ? "on" : "off";
  if (type === "vlan") {
    const id = String(v).replace(/^vlan/, ""), d = draft.vlans[id];
    return d ? `VLAN ${id}${d.description ? ` · ${d.description}` : ""}` : String(v);
  }
  return String(v);
}

// a value that isn't its default (nothing to compare to: not marked)
function steerDiffers(k) {
  const defs = steerDefaults || {};
  return k in defs && JSON.stringify(defs[k]) !== JSON.stringify((draft.usteer || {})[k]);
}
const steerSeconds = (v, unit) => (unit === "ms" && /^\d+$/.test(String(v ?? "")) ? `${+v / 1000} s` : "");

function steerInput(k, type) {
  const v = (draft.usteer || {})[k];
  if (type === "bool") return `<input type="checkbox" id="steer-${k}" data-s="${k}" data-type="bool" ${v === "1" ? "checked" : ""}>`;
  if (type === "vlan") {
    // VLANs without an address (mode none) can't carry usteer's messages
    const opts = vlanIds().map((id) => {
      const d = draft.vlans[id], off = d.proto === "none";
      return `<option value="vlan${id}"${v === `vlan${id}` ? " selected" : ""}${off ? " disabled" : ""}>VLAN ${id}${d.description ? ` · ${esc(d.description)}` : ""}${off ? " (no address)" : ""}</option>`;
    });
    if (v && !vlanIds().some((id) => v === `vlan${id}`)) opts.unshift(`<option value="${esc(v)}" selected>${esc(v)} (not a VLAN)</option>`);
    // not set: say so, instead of the browser showing the first VLAN as if it were picked
    if (!v) opts.unshift(`<option value="" selected>– not set</option>`);
    return `<select id="steer-${k}" data-s="${k}">${opts.join("")}</select>`;
  }
  if (type === "list") return `<input type="text" id="steer-${k}" data-s="${k}" data-type="list" value="${esc((v || []).join(", "))}">`;
  return `<input type="${type === "num" ? "number" : "text"}" id="steer-${k}" data-s="${k}" value="${esc(v ?? "")}">`;
}

// the line under a setting: its default, when the value differs, and ↺ to put it back
function steerDefault(k, type) {
  if (!steerDiffers(k)) return "";
  return `default: ${esc(steerShow(steerDefaults[k], type))}
    <button class="icon steer-undo" data-sreset="${k}" title="put the default back">↺</button>`;
}

function steerRow([k, label, help, type, unit]) {
  const v = (draft.usteer || {})[k];
  return `<div class="steer-row${steerDiffers(k) ? " differs" : ""}" data-srow="${k}" data-stype="${type}" data-sunit="${unit || ""}">
    <label for="steer-${k}">${esc(label)}${help ? `<small>${esc(help)}</small>` : ""}</label>
    <div class="steer-input">${steerInput(k, type)}${unit ? `<span class="steer-unit">${unit}<span class="steer-sec">${steerSeconds(v, unit) ? ` (${steerSeconds(v, unit)})` : ""}</span></span>` : ""}</div>
    <div class="steer-def">${steerDefault(k, type)}</div>
  </div>`;
}

function renderSteer() {
  const u = draft.usteer || {};
  const known = new Set(STEER_FIELDS.map((f) => f[0]));
  // other usteer options (set by hand in network.json): shown as they are
  const extra = Object.keys(u).filter((k) => !known.has(k)).map((k) => [k, k, "", Array.isArray(u[k]) ? "list" : "text", ""]);
  const groups = extra.length ? [...STEER_GROUPS, ["Other options", "set by hand in network.json", extra]] : STEER_GROUPS;
  $("#steer-groups").innerHTML = groups.map(([title, note, fields]) =>
    `<div class="steer-card"><h3>${esc(title)} <span class="set-note">${esc(note)}</span></h3>${fields.map(steerRow).join("")}</div>`).join("");
}

function onSteerEdit(ev) {
  const el = ev.target;
  const k = el.dataset.s;
  if (!k) return;
  draft.usteer = draft.usteer || {};
  if (el.dataset.type === "bool") draft.usteer[k] = el.checked ? "1" : "0";
  else if (el.dataset.type === "list") draft.usteer[k] = el.value.split(",").map((x) => x.trim()).filter(Boolean);
  else if (el.value === "") delete draft.usteer[k];
  else draft.usteer[k] = el.value;
  // only this setting's marks, in place: redrawing on change would lose a click that made the box
  // leave (e.g. on its ↺)
  const row = el.closest("[data-srow]");
  if (row) {
    const differs = steerDiffers(k);
    if (row.classList.contains("differs") !== differs) {
      row.classList.toggle("differs", differs);
      row.querySelector(".steer-def").innerHTML = steerDefault(k, row.dataset.stype);
    }
    const sec = row.querySelector(".steer-sec");
    if (sec) sec.textContent = steerSeconds(el.value, row.dataset.sunit) ? ` (${steerSeconds(el.value, row.dataset.sunit)})` : "";
  }
  if (ev.type === "change" && k === "network") renderVlans();   // the VLANs' "used by"
  updateDirty();
}
$("#steer-groups").addEventListener("input", onSteerEdit);
$("#steer-groups").addEventListener("change", onSteerEdit);
$("#steer-groups").addEventListener("click", (ev) => {
  const b = ev.target.closest("[data-sreset]");
  if (!b || !steerDefaults) return;
  const k = b.dataset.sreset;
  draft.usteer = draft.usteer || {};
  if (k in steerDefaults) draft.usteer[k] = clone(steerDefaults[k]);
  renderSteer();
  if (k === "network") renderVlans();
  updateDirty();
});

$("#steer-reset").onclick = () => {
  if (!steerDefaults) return toast("The defaults haven't loaded yet.", true);
  if (!confirm("Replace the usteer values with the defaults?")) return;
  draft.usteer = clone(steerDefaults);
  renderSteer();
  updateDirty();
};

/* ---------------- import from router: VLANs, zones and forwardings read from it ---------------- */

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

function renderAll() {
  renderRadios();
  renderSteer();
  renderWifiDefaults();
  renderWifi();
  renderVlans();
  renderDevices();
  renderApplyDevices();
  updateDirty();
}

async function save(config = draft) {
  if (config === draft) {
    const probs = radioProblems();
    if (probs.length) throw new Error(`fix the Channels tab first: ${probs.join("; ")}`);
    const types = typeProblems();
    if (types.length) throw new Error(`fix the AP types on the Devices tab: ${types.join("; ")}`);
    const vp = vlanProblems();
    if (vp.length) throw new Error(`fix the VLANs tab first: ${vp.join("; ")}`);
    const hp = hostProblems();
    if (hp.length) throw new Error(`fix the AP addresses on the Devices tab: ${hp.join("; ")}`);
    const clash = wifiClashes().msgs;
    if (clash.length) throw new Error(`fix the Wi-Fi tab first: ${clash.join("; ")}: give one of them another band`);
    // only what this user can fix: someone without "wifi" can't change the networks (the server
    // keeps them as they are), so a problem there mustn't stop them saving e.g. a VLAN
    const wp = can("wifi") ? wifiProblems() : [];
    if (wp.length) throw new Error(`fix the Wi-Fi tab first: ${wp.join("; ")}`);
    const np = can("access-points") ? apNameProblems() : [];
    if (np.length) throw new Error(`fix the AP names on the Devices tab: ${np.join("; ")}`);
  }
  await api("PUT", "/api/config", config);
  saved = clone(config);
  draft = clone(config);
  renderAll();
  loadChanges();
  refreshPending();
}

$("#save").onclick = async () => {
  try { await save(); toast("Saved as pending changes: see Pending changes, then Apply."); }
  catch (e) { toast(`Not saved: ${e.message}`, true); }
};
$("#discard").onclick = () => { draft = clone(saved); renderAll(); };
window.addEventListener("beforeunload", (ev) => { if (!$("#savebar").hidden) ev.preventDefault(); });

/* ---------------- apply ---------------- */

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

/* ---- the navbar's "Apply changes" button: shown when something is waiting ---- */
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

// ---- what changed since the last apply (worked out on the server) ----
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

/* ---------------- pending changes: saved edits not in network.json yet ---------------- */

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

/* ---------------- server settings (admin) ---------------- */

// the Settings page, in groups (only how it's shown: settings.json keeps its own layout).
// A field's 5th value names the setting it belongs to: it's shown under it, greyed
// out while that one is off (a switch) or 0 (a number)
const SETTINGS_GROUPS = [
  ["Web interface", "where the page can be opened", [
    ["listen.ipv4", "IPv4 addresses to listen on", "list", "one per line, ADDR:PORT (e.g. 0.0.0.0:8080)"],
    ["listen.ipv6", "IPv6 addresses to listen on", "list", "one per line, [ADDR]:PORT (e.g. [::1]:8080)"],
  ]],
  ["Logins", "sessions and wrong passwords", [
    ["sessions.idle_hours", "Log out when idle for", "num", "hours without using the page. 0 = never: you stay logged in until you log out"],
    ["sessions.max_days", "Log out in any case after", "num", "days since logging in, even while you're using it. 0 = no limit: only being idle logs you out. Not used when idle logout is 0 (never)", "sessions.idle_hours"],
    ["login.max_fails", "Wrong passwords before a lockout", "int", "per address"],
    ["login.lock_seconds", "The lockout lasts", "int", "seconds", "login.max_fails"],
    ["login.min_password", "Shortest password", "int", "characters"],
    ["login.trusted_proxies", "Trusted reverse proxies", "list", "one IP per line, e.g. 127.0.0.1 for Caddy on this machine: " +
      "behind them, the client's address comes from X-Forwarded-For, so wrong passwords lock out only that client"],
  ]],
  ["AP status", "reading the APs", [
    ["status_interval_s", "Read the APs' status every", "num", "seconds"],
    ["offline_retry_s", "Try an offline AP again after", "num", "seconds"],
    ["radio_info_cache_s", "Reuse the radio info for", "num", "seconds (Channels tab)"],
  ]],
  ["History and roaming", "the client move history, what devices hear", [
    ["history.keep_days", "Keep the client move history for", "int", "days"],
    ["beacon_requests.enabled", "802.11k beacon requests", "bool", "ask devices without link measurement what they hear"],
    ["beacon_requests.interval_s", "Ask every", "num", "seconds", "beacon_requests.enabled"],
  ]],
  ["Firmware builds", "building and keeping images", [
    ["firmware.keep_days", "Delete built firmware images after", "num", "days (e.g. 1, or 0.5 for 12 hours); the current build of each device is kept until it's replaced"],
    ["firmware.downloads_url", "OpenWrt downloads server", "text", "versions and device lists (a mirror works)"],
    ["firmware.build_url", "Image build server", "text", "the ASU server that builds the images (OpenWrt's, or your own)"],
  ]],
  ["After flashing", "setting a flashed (or adopted) AP up again", [
    ["firmware.auto_apply", "Set up flashed APs by themselves", "bool", "once a flashed (or adopted) AP is back, apply all the settings to it as a job"],
    ["firmware.setup_wait_s", "Once it has been up for", "num", "seconds (its first-boot setup finishing; 0 = as soon as it answers)", "firmware.auto_apply"],
    ["firmware.setup_batch_s", "Wait for other APs almost ready", "num", "seconds at most, to set up APs back at about the same time in one job", "firmware.auto_apply"],
    ["firmware.setup_retry_s", "Try a failed setup again after", "num", "seconds", "firmware.auto_apply"],
    ["firmware.setup_tries", "Give up after", "int", "tries (then use Apply changes)", "firmware.auto_apply"],
    ["firmware.new_key_hours", "Accept a flashed AP's new SSH key for", "num", "hours after the flash (once). Later, its new key is refused: Network > Devices > Forget key"],
  ]],
  ["Discovery", "finding new APs by multicast", [
    ["discovery.enabled", "Find new APs on the network", "bool", "APs flashed with firmware built here announce themselves by multicast (mDNS): Devices lists them to adopt, and adopted ones on DHCP are followed to a new address"],
    ["discovery.query_interval_s", "Search every", "num", "seconds (they also announce themselves when they start)", "discovery.enabled"],
    ["server_id", "This server's id", "readonly", "made once, can't be changed: images built here announce it, so APs of another HomeSDN are told apart"],
  ]],
  ["Applying", "changes that cut an AP off", [
    ["apply.rollback_s", "Roll back an AP the server can't reach for", "int", "seconds after an apply: the AP puts its previous settings back by itself (also when it restarts before the changes were confirmed). 0 = no rollback"],
  ]],
  ["SSH", "logging in to the APs", [
    ["ssh.use_system_keys", "Also use this PC's SSH keys", "bool", "after the server's key: the SSH agent and ~/.ssh (reaches APs that don't have the server key yet, which then get it)"],
  ]],
];
const SETTINGS_FIELDS = SETTINGS_GROUPS.flatMap(([, , fields]) => fields);
const getPath = (o, p) => p.split(".").reduce((x, k) => (x == null ? x : x[k]), o);
function setPath(o, p, v) { const ks = p.split("."); const last = ks.pop(); ks.reduce((x, k) => (x[k] = x[k] || {}), o)[last] = v; }

let srvSettings = null;
async function loadSettings() {
  if (!can("admin")) return;
  try {
    srvSettings = await api("GET", "/api/settings");
    renderSettings();
  } catch (e) { toast(e.message, true); }
}
// a setting's value as shown in its box (what Save would send)
function setShown(el) {
  const t = el.dataset.type;
  return t === "bool" ? el.checked : t === "list" ? el.value.split(/\s+/).filter(Boolean) : t === "text" ? el.value.trim() : Number(el.value);
}
const setShow = (x) => (Array.isArray(x) ? x.join(", ") || "–" : typeof x === "boolean" ? (x ? "on" : "off") : x ?? "–");

function renderSettings() {
  const s = srvSettings;
  const row = ([path, label, type, help, parent]) => {
    const v = getPath(s.settings, path);
    const lim = s.limits[path];
    // a restart-only setting: says "Restart required" once it differs from what runs
    const restartKey = (s.restart_needed || []).find((r) => path === r || path.startsWith(r + "."));
    let input;
    if (type === "readonly") input = `<code class="set-readonly">${esc(v ?? "–")}</code>`;   // not sent back as a setting
    else if (type === "bool") input = `<input type="checkbox" id="set-${path}" data-set="${path}" data-type="bool" ${v ? "checked" : ""}>`;
    else if (type === "list") input = `<textarea id="set-${path}" data-set="${path}" data-type="list" rows="2" spellcheck="false">${esc((v || []).join("\n"))}</textarea>`;
    else if (type === "text") input = `<input type="text" id="set-${path}" data-set="${path}" data-type="text" value="${esc(v ?? "")}" spellcheck="false">`;
    else input = `<input type="number" id="set-${path}" data-set="${path}" data-type="${type}" value="${esc(v)}" step="${type === "int" ? 1 : "any"}"
      ${lim ? `min="${lim[0]}" max="${lim[1]}"` : ""}>`;
    const wide = type === "list" || type === "text";      // addresses and URLs: the whole width, under the name
    return `<div class="steer-row set-row${wide ? " wide" : ""}${parent ? " set-child" : ""}" data-row="${path}"${parent ? ` data-parent="${esc(parent)}"` : ""}>
      <label for="set-${path}">${esc(label)}<small>${esc(help)}${lim ? ` · ${lim[0]}–${lim[1]}` : ""}</small></label>
      <div class="steer-input">${input}${restartKey ? `<span class="set-restart" data-restart="${esc(path)}"></span>` : ""}</div>
      <div class="steer-def"></div>
    </div>`;
  };
  // (the key and the backup are kept as they are, with their handlers: taken out before the redraw, put back after)
  const keyBox = $("#srv-key-box"), backup = $("#backup-card");
  $("#set-groups").innerHTML = SETTINGS_GROUPS.map(([title, note, fields]) =>
    `<div class="steer-card" data-group="${esc(title)}"><h3>${esc(title)} <span class="set-note">${esc(note)}</span></h3>${fields.map(row).join("")}</div>`).join("");
  // the server's key with the SSH setting it goes with, the backup as the last card
  $('#set-groups [data-group="SSH"]').append(keyBox);
  $("#set-groups").append(backup);
  $("#set-save").disabled = true;
  syncSettingMarks();
  $("#srv-fp").textContent = s.server_key.fingerprint || "– (created when the server starts)";
  $("#srv-pub").value = s.server_key.public || "";
  $("#srv-install").disabled = !s.server_key.public;
  showImportPending(s.import_pending || []);
}

// what depends on the values shown: the settings that differ from their default (their default
// under them, with ↺), the ones that belong to an off / 0 setting (greyed out), "Restart required".
// Updated in place, not redrawn: a click that made a box lose the focus (on its ↺) isn't lost
function syncSettingMarks() {
  if (!srvSettings) return;
  document.querySelectorAll("#set-groups [data-row]").forEach((row) => {
    const path = row.dataset.row;
    const el = row.querySelector("[data-set]");
    if (!el) return;                                // the server's id: nothing to set
    const d = getPath(srvSettings.defaults, path);
    const off = d !== undefined && JSON.stringify(setShown(el)) !== JSON.stringify(d);
    if (row.classList.contains("differs") !== off) {
      row.classList.toggle("differs", off);
      row.querySelector(".steer-def").innerHTML = off ? `default: ${esc(setShow(d))}
        <button class="icon steer-undo" data-setreset="${esc(path)}" title="put the default back (then Save)">↺</button>` : "";
    }
    if (row.dataset.parent) {
      const p = $(`#set-groups [data-set="${CSS.escape(row.dataset.parent)}"]`);
      row.classList.toggle("off", !!p && !(p.dataset.type === "bool" ? p.checked : Number(p.value) !== 0));
    }
  });
  document.querySelectorAll("#set-groups [data-restart]").forEach((span) => {
    const path = span.dataset.restart;
    const running = getPath(srvSettings.running || {}, path);      // running: {"listen": {...}}
    const shown = setShown($(`#set-groups [data-set="${CSS.escape(path)}"]`));
    span.innerHTML = JSON.stringify(shown) !== JSON.stringify(running) ? `<span class="tag restart-pending" title="the server uses ${
      esc(JSON.stringify(running))} until it restarts${$("#set-save").disabled ? "" : " (save first)"}">Restart required</span>` : "";
  });
}
$("#set-groups").addEventListener("input", () => { $("#set-save").disabled = false; syncSettingMarks(); });
$("#set-groups").addEventListener("change", () => { $("#set-save").disabled = false; syncSettingMarks(); });
$("#set-groups").addEventListener("click", (ev) => {
  const b = ev.target.closest("[data-setreset]");
  if (!b) return;
  const path = b.dataset.setreset, d = getPath(srvSettings.defaults, path);
  const el = $(`#set-groups [data-set="${CSS.escape(path)}"]`);
  if (el.dataset.type === "bool") el.checked = !!d;
  else if (el.dataset.type === "list") el.value = (d || []).join("\n");
  else el.value = d ?? "";
  $("#set-save").disabled = false;
  syncSettingMarks();
  el.focus();
});
$("#set-save").onclick = async () => {
  // an emptied number would be saved as 0, which means something else (e.g. idle logout 0 = never)
  const empty = [...document.querySelectorAll('#set-groups input[type="number"][data-set]')].filter((el) => el.value.trim() === "");
  if (empty.length) {
    empty[0].focus();
    return toast(`Fill in: ${empty.map((el) => el.closest("[data-row]").querySelector("label").firstChild.textContent.trim()).join(", ")}`, true);
  }
  const out = JSON.parse(JSON.stringify(srvSettings.settings));
  document.querySelectorAll("#set-groups [data-set]").forEach((el) => setPath(out, el.dataset.set, setShown(el)));
  try {
    const r = await api("PUT", "/api/settings", { settings: out });
    loadSettings();
    if (r.restart.length) offerRestart(`Saved. ${r.restart.join(", ")} only change${r.restart.length === 1 ? "s" : ""} after a restart.`);
    else toast("Saved and in use.");
  } catch (e) { toast(`Not saved: ${e.message}`, true); }
};
$("#set-reset").onclick = async () => {
  if (!confirm("Reset all server settings to the defaults?\n\nBy default the web UI listens on this machine only " +
               "(127.0.0.1 and [::1], port 8080): after a restart, it's no longer reachable from other devices.")) return;
  try {
    const r = await api("DELETE", "/api/settings");
    loadSettings();
    if (r.restart.length) offerRestart(`Reset. ${r.restart.join(", ")} only change${r.restart.length === 1 ? "s" : ""} after a restart.`);
    else toast("Reset to the defaults.");
  } catch (e) { toast(e.message, true); }
};
$("#srv-install").onclick = async () => {
  const log = $("#srv-log"), badge = $("#srv-status"), btn = $("#srv-install");
  log.hidden = false; log.textContent = "";
  btn.disabled = true;     // one check at a time
  try {
    const job = await api("POST", "/api/ssh/install-server-key");
    badge.className = "badge running"; badge.textContent = "running";
    let offset = 0;
    while (true) {
      const j = await api("GET", `/api/jobs/${job.id}?offset=${offset}`);
      log.textContent += j.log; offset = j.offset;
      if (j.status !== "running") { badge.className = `badge ${j.status}`; badge.textContent = j.status; break; }
      await new Promise((r) => setTimeout(r, 800));
    }
  } catch (e) { toast(e.message, true); badge.textContent = ""; }
  finally { btn.disabled = false; }
};

/* ---------------- firmware ---------------- */

// OpenWrt's device list, as suggestions for the AP type (loaded once)
let profilesLoaded = false;
async function loadProfiles() {
  if (profilesLoaded || !(can("firmware") || can("access-points"))) return;
  profilesLoaded = true;
  try {
    const r = await api("GET", "/api/firmware/profiles");
    $("#profile-list").innerHTML = r.profiles.map((p) => `<option value="${esc(p.id)}">${esc(p.title)}</option>`).join("");
    knownProfiles = new Set(r.profiles.map((p) => p.id));
    profileTitles = new Map(r.profiles.map((p) => [p.id, p.title]));
    updateTypeChecks();
    fwOtherCheck();
  } catch (e) { profilesLoaded = false; }
}

let fw = null;
async function loadFirmware() {
  if (!can("firmware")) return;
  try {
    fw = await api("GET", `/api/firmware?${new URLSearchParams({ groups: fwGroups().join(",") })}`);
    $("#fw-error").textContent = fw.error ? `OpenWrt servers: ${fw.error}` : "";
    renderFirmware();
    renderKeys(fw.ssh_keys, fw.server_key);
    if (fw.current_job && fwFollowing !== fw.current_job) followFwJob(fw.current_job);
    if (!pkgDirty) loadPackageEditor();
  } catch (e) { $("#fw-error").textContent = e.message; }
}

function fwVersion() { return $("#fw-version").value || (fw && fw.stable) || ""; }

// the OpenWrt versions HomeSDN works with (server/network/openwrt_support.py: fw.support)
function owVersion(text) {
  const t = String(text || "");
  if (/snapshot/i.test(t)) return [Infinity, 0, 0];            // newer than every release
  const m = t.match(/(\d+)\.(\d+)(?:\.(\d+))?/);
  return m ? [+m[1], +m[2], +(m[3] || 0)] : null;
}
function owAtLeast(version, min) {
  const v = owVersion(version), w = owVersion(min);
  if (!v || !w) return null;                                   // not known
  for (let i = 0; i < 3; i++) if (v[i] !== w[i]) return v[i] > w[i];
  return true;
}
const owSupport = () => (fw && fw.support) || { min_version: "" };
const owSnapshot = (version) => /snapshot/i.test(String(version || ""));
// what's wrong with running / building this version: [text] (empty: nothing)
function owProblems(version) {
  const s = owSupport();
  if (owSnapshot(version)) return [`an unstable release, not supported (${s.snapshot_why || "only stable releases are"})`];
  return s.min_version && owAtLeast(version, s.min_version) === false
    ? [`older than HomeSDN works with (${s.min_version} or newer: ${s.min_why})`] : [];
}
function fwGroups() { return [...document.querySelectorAll("#fw-groups input:checked:not(:disabled)")].map((i) => i.value); }

function renderFirmware() {
  if (!fw) return;
  // version list (keep the choice); without the OpenWrt servers, the versions of built images
  const versions = fw.versions.length ? fw.versions : [...new Set(fw.images.map((i) => i.version))];
  const min = owSupport().min_version;
  const usable = (v) => !owSnapshot(v) && (!min || owAtLeast(v, min) !== false);
  let keep = $("#fw-version").value || fw.stable || versions[0] || "";
  if (!usable(keep)) keep = fw.stable || versions.find(usable) || keep;
  // versions older than HomeSDN works with: shown, not pickable
  $("#fw-version").innerHTML = versions.map((v) => {
    const old = !usable(v);
    const snap = owSnapshot(v);
    return `<option value="${esc(v)}" ${v === keep ? "selected" : ""}${old ? ` disabled title="${esc(snap
      ? `an unstable release: ${owSupport().snapshot_why || "only stable releases are supported"}` : `older than ${min}: HomeSDN needs ${min} or newer`)}"` : ""}>${
      esc(v)}${v === fw.stable ? " (stable)" : ""}${old ? (snap ? " (unstable release: not supported)" : ` (too old: needs ${esc(min)}+)`) : ""}</option>`;
  }).join("");
  // (only when no version HomeSDN works with is offered: the old ones can't be picked)
  const probs = owProblems(fwVersion());
  $("#fw-version-note").hidden = !probs.length;
  $("#fw-version-note").textContent = probs.length ? `⚠ OpenWrt ${fwVersion()}: ${probs.join("; ")}.` : "";
  {
    const ticked = new Set(fwGroups());
    $("#fw-groups").innerHTML = Object.entries(fw.groups).map(([g, info]) =>
      `<label class="perm" title="${esc(`${info.description ? info.description + ": " : ""}${info.packages.join(" ")}`)}"><input type="checkbox" value="${esc(g)}"
        ${info.required ? 'checked disabled title="required: always included"' : ticked.has(g) ? "checked" : ""}> ${esc(g)}${info.required ? " *" : ""}</label>`).join("");
  }
  renderFwTable();
  renderDownloads();
}

// which APs are online / reflashing: the table is redrawn when that changes
// (the status can arrive after the tab, e.g. when the page opens on /firmware)
let fwStatusSeen = "";
const fwStatusKey = () => (((lastStatus && lastStatus.devices) || []).map((s) => `${s.host}:${s.online ? 1 : 0}${s.reflashing ? "r" : ""}:${s.release || ""}:${s.setup_id || ""}:${s.build_id || ""}`).join(","));
function fwStatusChanged() {
  if (!fw || !$("#tab-firmware").classList.contains("active")) return;
  if (fwStatusKey() !== fwStatusSeen) renderFwTable();
}

function renderFwTable() {
  fwStatusSeen = fwStatusKey();
  const ver = fwVersion();
  const running = new Map(((lastStatus && lastStatus.devices) || []).map((s) => [s.host, s]));
  $("#fw-table tbody").innerHTML = fw.access_points.map((a) => {
    const img = fw.images.find((i) => i.profile === a.type && i.version === ver && i.file && i.matches);
    const other = !img && fw.images.find((i) => i.profile === a.type && i.version === ver && i.file);
    const st = running.get(a.host);
    const type = !a.type ? `<span class="bad-text">not set</span> <span class="muted small">(Network &gt; Devices &gt; Detect)</span>`
      : `${esc(a.type)}${a.type_ok === false ? ' <span class="bad-text" title="not a device of the stable OpenWrt">⚠ unknown</span>' : ""}`;
    const imgTxt = img ? `<span class="ok-text">✓</span> <code>${esc(img.id.slice(0, 12))}</code> ${new Date(img.built * 1000).toLocaleString()}
        <span class="muted small">${esc((img.groups || []).join(", "))}</span>`
      : other ? `<span class="warn-text" title="${esc(other.mismatch.join("\n"))}">⚠ outdated: ${esc(other.mismatch[0] || "other settings")}</span>
        <br><span class="muted small">Flash builds a matching one first</span>`
      : '<span class="muted">none yet</span>';
    // what the AP itself says (its /etc/ap-setup marker: build id + setup), and its last flash from here
    const f = a.flashed;
    const when = f ? `flashed ${new Date(f.flashed * 1000).toLocaleString()}` : "";
    const sub = (t) => (t ? `<br><span class="muted small">${t}</span>` : "");
    const short = (id) => `<code>${esc(id.slice(0, 12))}</code>`;
    let flashedTxt;
    if (!st || !st.online) flashedTxt = f ? `<span class="muted">${esc(when)}</span>` : '<span class="muted">—</span>';
    else if (!st.build_id) {
      flashedTxt = `<span class="muted" title="no build marker in the AP's /etc/ap-setup: not flashed with an image built here">no marker</span>${sub(esc(when))}`;
    } else {
      const from = fw.images.find((i) => i.id === st.build_id);
      flashedTxt = img && st.build_id === img.id
        ? `<span class="ok-text">✓ latest build</span> ${short(st.build_id)}${sub(esc(when))}`
        : `<span class="warn-text" title="${esc(st.build_id)}">⚠ ${from ? "older build" : "build no longer here"}</span> ${short(st.build_id)}${
            sub(from ? `built ${esc(new Date(from.built * 1000).toLocaleString())}` : esc(when))}`;
    }
    return `<tr><td><b>${esc(a.name)}</b><br><span class="muted small">${esc(a.host)}</span></td>
      <td>${type}</td>
      <td class="small">${st && st.online ? esc(st.release || "?") + (() => {
          const p = owProblems(st.release);     // older than HomeSDN, or than a feature in use, needs
          return p.length ? `<br><span class="bad-text" title="${esc(p.join("\n"))}">⚠ ${esc(p[0])}</span>` : "";
        })()
        : st && st.reflashing ? '<span class="warn-text">reflashing…</span>'
        : st ? '<span class="muted">offline</span>' : '<span class="muted">checking…</span>'}</td>
      <td class="small">${flashedTxt}</td>
      <td class="small">${imgTxt}</td>
      <td style="white-space:nowrap">
        <button data-fw-build="${esc(a.type)}" ${a.type ? "" : "disabled"}>Build</button>
        <button data-fw-flash="${esc(a.name)}" class="danger" ${a.type && st && st.online ? "" : "disabled"}
          title="${!st ? "waiting for the AP's status" : !st.online ? "the AP is offline" : img ? "flash the image above" : "builds an image first"}; wipes the AP">Flash…</button></td></tr>`;
  }).join("");
}

function fmtSize(n) { return n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`; }
function fmtLeft(s) {
  if (s <= 0) return "soon";
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return h >= 48 ? `in ${Math.round(h / 24)} days` : h ? `in ${h} h ${m} min` : `in ${m} min`;
}
function renderDownloads() {
  const days = fw.keep_days;
  $("#fw-keep").textContent = days >= 1 ? `${+days.toFixed(2)} day${days === 1 ? "" : "s"}` : `${+(days * 24).toFixed(1)} hours`;
  const now = Date.now() / 1000;
  const rows = fw.images.filter((i) => i.files && i.files.length);
  $("#dl-table tbody").innerHTML = rows.length ? rows.map((i) => {
    const link = (f) => `<a href="/api/firmware/download?${new URLSearchParams({ profile: i.profile, id: i.id, file: f.name })}"
      download="${esc(f.name)}">${esc(f.name)}</a> <span class="muted small">${fmtSize(f.size)}${
      f.type ? ` · ${esc(f.type)}${f.filesystem ? ` (${esc(f.filesystem)})` : ""}` : ""}${
      f.flash ? " · <b>what Flash uploads</b>" : f.type === "factory" ? " · install from stock firmware" : ""}</span>`;
    return `<tr><td><b>${esc(i.profile)}</b>${i.matches ? ' <span class="ok-text" title="matches the current packages, SSH keys and setup">✓</span>'
      : ` <br><span class="warn-text small">⚠ outdated: ${esc(i.mismatch.join("; ") || "other settings")}</span>`}</td>
      <td>${esc(i.version)}<br><span class="muted small" title="${esc(`build ${i.id}\nsetup ${i.setup_id}\n(APs flashed with it have this in /etc/ap-setup)`)}"><code>${esc(i.id.slice(0, 12))}</code></span></td>
      <td class="small">${new Date(i.built * 1000).toLocaleString()}</td>
      <td class="small">${i.kept ? '<span title="the newest build of this device and package groups that matches the current setup: kept until a newer build replaces it, or the setup changes">kept (current build)</span>'
        : fmtLeft(i.built + days * 86400 - now)}</td>
      <td class="small">${esc((i.groups || []).join(", "))}</td>
      <td class="small">${i.files.map(link).join("<br>")}</td></tr>`;
  }).join("") : '<tr><td colspan="6" class="muted">No images built yet.</td></tr>';
}
$("#fw-version").addEventListener("change", renderFirmware);
// another choice of groups: which images match changes
$("#fw-groups").addEventListener("change", () => loadFirmware());
$("#fw-flash-all").onclick = () => {
  const n = fw.access_points.filter((a) => a.type).length;
  const typed = prompt(`Flash ALL ${n} APs with OpenWrt ${fwVersion()}, one after the other?\n\n` +
    `This WIPES every AP: all wifi goes down while they reflash. When each is back, the server sets it up ` +
    `again by itself (with automatic setup off: use Apply changes).\n\n` +
    `Type "flash all" to go ahead:`);
  if (typed === null) return;
  if (typed.trim().toLowerCase() !== "flash all") return toast('Not flashed: you have to type "flash all".', true);
  fwStart("/api/firmware/flash-all", { confirm: "flash all" });
};

async function fwStart(path, body) {
  try {
    const job = await api("POST", path, { version: fwVersion(), groups: fwGroups(), ...body });
    $("#fw-log").textContent = "";
    followFwJob(job.id);
  } catch (e) { toast(e.message, true); }
}
// a device that isn't one of our APs: any OpenWrt device type
let profileTitles = new Map();
function fwOtherCheck() {
  const t = $("#fw-other").value.trim(), title = profileTitles.get(t);
  $("#fw-other-title").textContent = !t ? "" : title ? `✓ ${title}` : knownProfiles ? "✗ not a device of the stable OpenWrt" : "";
  $("#fw-other-title").className = `small ${title ? "ok-text" : "bad-text"}`;
  $("#fw-other-build").disabled = !t;
}
$("#fw-other").addEventListener("input", fwOtherCheck);
$("#fw-other-form").addEventListener("submit", (ev) => {
  ev.preventDefault();
  const t = $("#fw-other").value.trim();
  if (t) fwStart("/api/firmware/build", { profiles: [t] });
});
$("#fw-build-all").onclick = () => {
  const types = [...new Set(fw.access_points.map((a) => a.type).filter(Boolean))];
  if (!types.length) return toast("No AP has a type yet (Network > Devices > Detect).", true);
  fwStart("/api/firmware/build", { profiles: types });
};
$("#fw-table").addEventListener("click", (ev) => {
  const b = ev.target.closest("[data-fw-build]");
  if (b) return fwStart("/api/firmware/build", { profiles: [b.dataset.fwBuild] });
  const f = ev.target.closest("[data-fw-flash]");
  if (!f) return;
  const name = f.dataset.fwFlash;
  if (!confirm(`Flash ${name} with OpenWrt ${fwVersion()}?\n\nThis WIPES all its settings. It reboots, its wifi is off ` +
               `for a few minutes, and it gets its address by DHCP again. When it's back, the server sets it up again by ` +
               `itself (with automatic setup off: use Apply changes).`)) return;
  fwStart("/api/firmware/flash", { name });
});

function fwProgress(job) {
  const box = $("#fw-progress"), p = job.progress;
  box.hidden = !p;
  if (!p) return;
  const pct = Math.round(p.value * 100);
  box.className = `progress ${job.status}${p.busy && job.status === "running" ? " busy" : ""}`;
  box.querySelector(".progress-fill").style.width = `${pct}%`;
  box.querySelector(".progress-label").textContent = p.label;
  box.querySelector(".progress-pct").textContent = `${pct} %`;
}

let fwFollowing = null;
async function followFwJob(id, offset = 0) {
  fwFollowing = id;
  const badge = $("#fw-job-status");
  badge.className = "badge running"; badge.textContent = "running";
  $("#fw-build-all").disabled = true;
  $("#fw-flash-all").disabled = true;
  $("#fw-other-build").disabled = true;
  while (true) {
    let job;
    try { job = await api("GET", `/api/jobs/${id}?offset=${offset}`); }
    catch (e) { await new Promise((r) => setTimeout(r, 2000)); continue; }
    if (job.log) { const log = $("#fw-log"); log.textContent += job.log; log.scrollTop = log.scrollHeight; }
    fwProgress(job);
    offset = job.offset;
    if (job.status !== "running") {
      badge.className = `badge ${job.status}`; badge.textContent = job.status;
      $("#fw-build-all").disabled = false;
      $("#fw-flash-all").disabled = false;
      fwOtherCheck();
      loadFirmware();
      loadStatus();
      return;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
}

// ---- package groups editor (saved to data/build-packages-AP.json) ----
let pkgDraft = [];       // [{name, description, required, packages: "text"}]
let pkgDirty = false;
function loadPackageEditor() {
  pkgDraft = Object.entries(fw.groups).map(([name, g]) =>
    ({ name, description: g.description || "", required: !!g.required, packages: g.packages.join(" ") }));
  pkgDirty = false;
  renderPackageEditor();
}
function renderPackageEditor() {
  $("#pkg-source").textContent = fw.groups_custom ? "edited (data/build-packages-AP.json)" : "the default list";
  $("#pkg-reset").disabled = !fw.groups_custom;
  $("#pkg-save").disabled = !pkgDirty;
  $("#pkg-table tbody").innerHTML = pkgDraft.map((g, i) => `<tr>
    <td><input type="text" data-pi="${i}" data-pk="name" value="${esc(g.name)}" pattern="[A-Za-z0-9_\-]{1,32}" spellcheck="false"></td>
    <td><input type="text" data-pi="${i}" data-pk="description" value="${esc(g.description)}"></td>
    <td style="text-align:center"><input type="checkbox" data-pi="${i}" data-pk="required" ${g.required ? "checked" : ""}></td>
    <td><textarea data-pi="${i}" data-pk="packages" rows="2" spellcheck="false">${esc(g.packages)}</textarea></td>
    <td><button class="icon" data-pdel="${i}" title="delete this group">✕</button></td></tr>`).join("");
}
function pkgChanged() { pkgDirty = true; $("#pkg-save").disabled = false; }
$("#pkg-table").addEventListener("input", (ev) => {
  const el = ev.target;
  if (el.dataset.pi === undefined) return;
  const g = pkgDraft[el.dataset.pi];
  g[el.dataset.pk] = el.type === "checkbox" ? el.checked : el.value;
  pkgChanged();
});
$("#pkg-table").addEventListener("click", (ev) => {
  const b = ev.target.closest("[data-pdel]");
  if (!b) return;
  const g = pkgDraft[b.dataset.pdel];
  if (!confirm(`Delete the package group ${g.name || "(no name)"}?`)) return;
  pkgDraft.splice(b.dataset.pdel, 1);
  renderPackageEditor();
  pkgChanged();
});
$("#pkg-add").onclick = () => {
  let n = 1;
  while (pkgDraft.some((g) => g.name === `group${n}`)) n++;
  pkgDraft.push({ name: `group${n}`, description: "", required: false, packages: "" });
  renderPackageEditor();
  pkgChanged();
};
$("#pkg-save").onclick = async () => {
  const names = pkgDraft.map((g) => g.name.trim());
  const dup = names.find((n, i) => names.indexOf(n) !== i);
  if (dup) return toast(`Two groups are called ${dup}.`, true);
  const groups = Object.fromEntries(pkgDraft.map((g) => [g.name.trim(),
    { description: g.description.trim(), required: g.required, packages: g.packages.split(/\s+/).filter(Boolean) }]));
  try {
    await api("PUT", "/api/firmware/packages", { groups });
    toast("Package groups saved (data/build-packages-AP.json). Builds use them from now on.");
    pkgDirty = false;
    loadFirmware();
  } catch (e) { toast(`Not saved: ${e.message}`, true); }
};
$("#pkg-reset").onclick = async () => {
  if (!confirm("Delete your edited package groups and use the default list again?")) return;
  try {
    await api("DELETE", "/api/firmware/packages");
    toast("Back to the default package groups.");
    pkgDirty = false;
    loadFirmware();
  } catch (e) { toast(e.message, true); }
};

// ---- SSH keys (adding / deleting: admin) ----
function renderKeys(keys, server) {
  const ok = keys.filter((k) => !k.error);   // your keys (the server's own is always in the images)
  $("#fw-no-keys").hidden = ok.length > 0;
  const admin = can("admin");
  $("#key-add").hidden = !admin;
  const serverRow = server ? `<tr class="server-key">
    <td class="mac">data/ssh/id_ed25519.pub</td><td>${esc(server.type)}</td>
    <td>${esc(server.comment)} <span class="tag" title="the server's own key: always in every image and on every AP">server, always included</span></td>
    <td class="mac small">${esc(server.fingerprint || "")}</td><td></td></tr>` : "";
  $("#key-table tbody").innerHTML = serverRow + (keys.length ? keys.map((k) => `<tr>
    <td class="mac">${esc(k.file)}</td>
    ${k.error ? `<td colspan="3" class="bad-text">${esc(k.error)}</td>`
      : `<td>${esc(k.type)}</td><td>${esc(k.comment) || '<span class="muted">–</span>'}</td><td class="mac small">${esc(k.fingerprint)}</td>`}
    <td>${admin ? `<button class="icon" data-delkey="${esc(k.file)}" title="delete this key">✕</button>` : ""}</td></tr>`).join("")
    : `<tr><td colspan="5" class="muted">none of your own keys yet</td></tr>`);
}
$("#key-table").addEventListener("click", async (ev) => {
  const b = ev.target.closest("[data-delkey]");
  if (!b) return;
  const others = (fw.ssh_keys || []).filter((k) => !k.error && k.file !== b.dataset.delkey).length;
  if (!confirm(`Delete the key ${b.dataset.delkey}?` + (others ? "" : "\n\nIt's the last of your keys: images built from now on let only HomeSDN log in to the APs, not you."))) return;
  try {
    await api("DELETE", `/api/ssh-keys/${encodeURIComponent(b.dataset.delkey)}`);
    toast(`${b.dataset.delkey} deleted.`);
  } catch (e) { toast(e.message, true); }
  loadFirmware();
});
$("#key-add").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  try {
    const r = await api("POST", "/api/ssh-keys", { name: $("#key-name").value.trim(), key: $("#key-text").value });
    toast(`Key saved as ${r.file}. It goes into images built from now on.`);
    ev.target.reset();
  } catch (e) { toast(e.message, true); }
  loadFirmware();
});

/* ---------------- history ---------------- */

const KIND = { ap: "AP change", band: "band change", ssid: "network change" };
const fmtTime = (ts) => {
  const d = new Date(ts * 1000);
  const today = new Date().toDateString() === d.toDateString();
  return today ? d.toLocaleTimeString() : d.toLocaleString();
};
const where = (p) => (p ? `${esc(p.name)} <span class="pill ${BAND_CLASS[p.band] || "unknown"}">${esc(p.band)}</span>` : "–");

// filters are remembered in this browser (best effort)
const HIST_FILTERS = ["#hist-hours", "#hist-by", "#hist-mac"];
try {
  const saved = JSON.parse(localStorage.getItem("histFilters") || "{}");
  for (const id of HIST_FILTERS) if (saved[id] != null) $(id).value = saved[id];
} catch (e) { /* storage blocked: defaults */ }
function saveHistFilters() {
  try { localStorage.setItem("histFilters", JSON.stringify(Object.fromEntries(HIST_FILTERS.map((id) => [id, $(id).value])))); }
  catch (e) { /* ignore */ }
}

function matchBy(m, by) {
  if (by === "usteer") return m.type === "move" && m.trigger === "usteer";
  if (by === "client") return m.type === "move" && m.trigger === "client";
  if (by === "ignored") return m.type === "request";
  return true;
}

// Live updates: the first load (or a filter change) gets the whole period;
// after that only what happened since the last update is fetched and added.
// how often live mode asks for new moves: the "every …" select (remembered)
const liveMs = () => Number($("#hist-every").value) || 3000;
const FULL_EVERY_MS = 5 * 60000;   // full reload now and then (old moves drop out of the period)
const OVERLAP_S = 30;              // ask a bit back: some entries (usteer requests a client
                                   // ignored) only appear ~15 s after their time
let hist = null;                   // {sig, moves, keys, summary, clients, trackers, now, fullAt, drawn}
let histTimer = null;
let histSeq = 0;

try {
  $("#hist-live").checked = localStorage.getItem("histLive") !== "0";
  const every = localStorage.getItem("histEvery");
  if (every && [...$("#hist-every").options].some((o) => o.value === every)) $("#hist-every").value = every;
} catch (e) { /* defaults */ }
$("#hist-every").disabled = !$("#hist-live").checked;

function histParams() {
  return { hours: $("#hist-hours").value, mac: $("#hist-mac").value.trim(), by: $("#hist-by").value };
}

function addToCounts(m) {
  const s = hist.summary;
  if (m.type !== "move") { s.ignored++; return; }
  s.moves++;
  s[m.trigger === "usteer" ? "usteer" : "client"]++;
  s[m.method === "ft" ? "ft" : "full"]++;
  if (m.kind === "ap" || m.kind === "band") s[m.kind]++;
  const c = hist.clients.get(m.mac) || { mac: m.mac, moves: 0, usteer: 0, ft: 0, last: 0 };
  c.moves++;
  c.usteer += m.trigger === "usteer" ? 1 : 0;
  c.ft += m.method === "ft" ? 1 : 0;
  c.last = Math.max(c.last, m.ts);
  hist.clients.set(m.mac, c);
}

async function loadHistory(full = false) {
  clearTimeout(histTimer);
  if (!$("#tab-history").classList.contains("active")) return;
  const params = histParams();
  const sig = JSON.stringify(params);
  const seq = ++histSeq;
  try {
    let added = new Set();
    if (full || !hist || hist.sig !== sig || Date.now() - hist.fullAt > FULL_EVERY_MS) {
      const data = await api("GET", `/api/history?${new URLSearchParams(params)}`);
      if (seq !== histSeq) return;  // an answer for older filters
      hist = { sig, moves: data.moves, keys: new Set(data.moves.map((m) => m.key)), summary: { ...data.summary },
        clients: new Map(data.clients.map((c) => [c.mac, c])), trackers: data.trackers, now: data.now, fullAt: Date.now() };
    } else {
      const q = new URLSearchParams({ ...params, since: String(hist.now - OVERLAP_S) });
      const data = await api("GET", `/api/history?${q}`);
      if (seq !== histSeq) return;
      for (const m of data.moves) {
        if (hist.keys.has(m.key)) continue;
        hist.keys.add(m.key);
        added.add(m.key);
        addToCounts(m);
        hist.moves.push(m);
      }
      const cutoff = data.now - Number(params.hours) * 3600;
      hist.moves = hist.moves.filter((m) => m.ts >= cutoff).sort((a, b) => b.ts - a.ts).slice(0, 1000);
      hist.now = data.now;
      hist.trackers = data.trackers;
    }
    // redrawn only when something changed: a check that found nothing leaves the tables
    // (and a MAC about to be clicked) alone
    const drawn = JSON.stringify([hist.fullAt, hist.moves.length, hist.moves[0]?.key, hist.moves.at(-1)?.key,
      hist.trackers.map((tr) => [tr.name, tr.connected])]);
    if (drawn !== hist.drawn) {
      hist.drawn = drawn;
      renderHistory({ summary: hist.summary, trackers: hist.trackers, moves: hist.moves,
        clients: [...hist.clients.values()].sort((a, b) => b.moves - a.moves) }, added);
    }
    $("#hist-updated").textContent = `updated ${new Date().toLocaleTimeString()}` +
      (added.size ? ` · ${added.size} new` : "");
  } catch (e) {
    $("#hist-updated").textContent = `could not update: ${e.message}`;
  } finally {
    if (seq === histSeq && $("#hist-live").checked) histTimer = setTimeout(loadHistory, liveMs());
  }
}

$("#hist-live").addEventListener("change", (ev) => {
  try { localStorage.setItem("histLive", ev.target.checked ? "1" : "0"); } catch (e) { /* ignore */ }
  $("#hist-every").disabled = !ev.target.checked;
  if (ev.target.checked) loadHistory(); else clearTimeout(histTimer);
});
$("#hist-every").addEventListener("change", (ev) => {
  try { localStorage.setItem("histEvery", ev.target.value); } catch (e) { /* ignore */ }
  if ($("#hist-live").checked) loadHistory();  // check now, then at the new pace
});
$("#hist-reload").onclick = () => loadHistory(true);

function renderHistory(h, fresh = new Set()) {
  const s = h.summary;
  const tile = (n, label) => `<div class="tile"><b>${n}</b><span>${label}</span></div>`;
  $("#hist-summary").innerHTML = tile(s.moves, "moves") + tile(s.ap, "to another AP") + tile(s.band, "to another band") +
    tile(s.usteer, "started by usteer") + tile(s.ft, "with 802.11r") + tile(s.ignored, "usteer requests not followed");
  const live = h.trackers.filter((t) => t.connected).length;
  const down = h.trackers.filter((t) => !t.connected).map((t) => t.name);
  $("#hist-trackers").textContent = h.trackers.length
    ? `recording from ${live} of ${h.trackers.length} APs` + (down.length ? ` (not: ${down.join(", ")})` : "") : "";
  // filter here too, so the table always matches the select
  const by = $("#hist-by").value;
  const mac = macKey($("#hist-mac").value);
  const rows = h.moves.filter((m) => matchBy(m, by) && (!mac || macKey(m.mac).includes(mac)));
  $("#hist-table tbody").innerHTML = rows.length ? rows.map((m) => {
    const mac = `<button class="linkish mac" data-mac="${esc(m.mac)}" title="show only this client">${esc(m.mac)}</button>`;
    const isNew = fresh.has(m.key) ? " new" : "";
    const move = `${where(m.from)} → ${where(m.to)}<br><span class="muted small">${m.type === "request" ? "usteer request" : esc(KIND[m.kind] || m.kind)}</span>`;
    if (m.type === "request") {
      return `<tr class="req${isNew}"><td>${fmtTime(m.ts)}</td><td>${mac}</td><td>${move}</td>
        <td><span class="tag usteer">usteer</span></td><td><span class="tag bad">${esc(m.result)}</span></td></tr>`;
    }
    const by = m.trigger === "usteer"
      ? `<span class="tag usteer">usteer</span>${m.followed === false ? ' <span class="muted small">(went elsewhere)</span>' : ""}`
      : `<span class="tag">client</span>`;
    const how = m.method === "ft" ? `<span class="tag ft">802.11r</span>`
      : `<span class="tag">full reconnect</span>${m.gap ? ` <span class="muted small">${m.gap}s offline</span>` : ""}`;
    return `<tr class="${isNew.trim()}"><td>${fmtTime(m.ts)}</td><td>${mac}</td><td>${move}</td><td>${by}</td><td>${how}</td></tr>`;
  }).join("") : `<tr><td colspan="5" class="muted">No moves in this period${h.trackers.length ? "" : " (recording not started yet)"}.</td></tr>`;
  $("#hist-clients tbody").innerHTML = h.clients.length ? h.clients.map((c) => `<tr>
    <td><button class="linkish mac" data-mac="${esc(c.mac)}">${esc(c.mac)}</button></td>
    <td>${c.moves}</td><td>${c.usteer}</td><td>${c.ft}</td><td>${fmtTime(c.last)}</td></tr>`).join("")
    : `<tr><td colspan="5" class="muted">–</td></tr>`;
}

["#hist-hours", "#hist-by"].forEach((id) => $(id).addEventListener("change", () => { saveHistFilters(); loadHistory(); }));
let macTimer;
$("#hist-mac").addEventListener("input", () => { saveHistFilters(); clearTimeout(macTimer); macTimer = setTimeout(loadHistory, 300); });
$("#tab-history").addEventListener("click", (ev) => {
  const b = ev.target.closest("[data-mac]");
  if (!b) return;
  $("#hist-mac").value = $("#hist-mac").value === b.dataset.mac ? "" : b.dataset.mac;
  saveHistFilters();
  loadHistory();
});

/* ---------------- Overview: tree view ----------------
   A diagram, live from /api/status: the network block on top, linked to
   each AP's block, each linked to its SSIDs, each linked to the devices on it. A device that moves
   slides over to its new AP (its link follows); one that disconnects fades
   out, after a grace period (during a full reconnect a device is briefly on
   no AP: it should move, not vanish and come back). */

let ovView = "cards";
try { if (localStorage.getItem("ovView") === "tree") ovView = "tree"; } catch (e) { /* default */ }
const TREE_GRACE_MS = 8000;          // gone this long before its block is removed
// a device block, two rows: its MAC, band and Wi-Fi generation; its signal (and the
// client's own, 802.11k)
const DEV_W = 134, DEV_H = 50, DEV_GAP = 8, AP_H = 46, ROOT_H = 38;
const ZOOM_MIN = 0.2, ZOOM_MAX = 4, FIT_MAX = 2.5;   // fit: up to 2.5 (a wall screen with a few APs)
// how the blocks move (see simStep): the pull of a block's spring, what's left of its speed
// each frame, the room blocks keep between them (less than the layout's gaps: it never pushes)
const SPRING = 0.05, DAMP = 0.8, MIN_GAP = 6;   // (about a second to settle)
const MAX_SPEED = 9;                 // px a frame at most: a long way is a steady glide, not a dash
// The diagram is drawn at one size and shown through a view that zooms and pans (view: the
// stage's place and scale in the box). Every block hangs on a spring from the block it hangs
// from (the Network block: from its place), so what hangs from a block that moves follows it;
// blocks that bump into each other push each other away. Every block can be dragged, and stays
// where it's dropped (rests). That's kept in this page only: a reload, or Re-arrange, lays the
// tree out again.
const tree = { devs: new Map(), aps: new Map(), root: null, links: new Map(), last: null,
  first: true, seq: 0,
  items: new Map(),       // block key ("root", "ap|host", "ssid|host|ssid", "dev|mac") -> {el, x, y, w, h, parent}
  keyOf: new WeakMap(),   // block element -> its key
  pos: new Map(),         // key -> {x, y}: where the block is now (it moves towards where it belongs)
  rests: new Map(),       // key -> {x, y}: where a block was dropped: from the block it hangs from (the Network block: on the stage)
  held: null,             // the block being dragged (the pointer moves it)
  sim: null,              // the animation frame while blocks move
  view: { z: 1, x: 0, y: 0 }, fit: true, wrap: null };
try { localStorage.removeItem("treeSize"); } catch (e) { /* the old Size menu's choice: no longer used */ }
const reduceMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

function setOvView(v) {
  ovView = v;
  try { localStorage.setItem("ovView", v); } catch (e) { /* ignore */ }
  document.querySelectorAll("#ov-view button").forEach((b) => b.classList.toggle("active", b.dataset.view === v));
  $("#tab-overview").classList.toggle("tree-mode", v === "tree");
  $("#ov-tree-view").hidden = v !== "tree";
  treeShow();
}
$("#ov-view").addEventListener("click", (ev) => {
  const b = ev.target.closest("[data-view]");
  if (b && b.dataset.view !== ovView) setOvView(b.dataset.view);
});
// the tree is drawn from the Overview's status updates, while it's on screen
const treeVisible = () => ovView === "tree" && $("#tab-overview").classList.contains("active");
function treeShow() {
  // back on screen: draw what is now without animating what happened meanwhile
  tree.quiet = true;
  if (treeVisible() && lastStatus) renderTree(lastStatus);
}
// click a device: find it (the Overview's MAC search; click again to clear)
$("#tree-stage").addEventListener("click", (ev) => {
  const b = ev.target.closest(".t-dev[data-mac]");
  if (!b || tree.justDragged) return;          // (the end of a drag isn't a click)
  // its details card (the MAC search's) shows below the diagram; click again to close it
  const box = $("#ov-mac");
  const open = macKey(box.value) !== macKey(b.dataset.mac);
  box.value = open ? b.dataset.mac : "";
  box.dispatchEvent(new Event("input"));
  if (open) setTimeout(() => $("#ov-found .card.found")?.scrollIntoView({
    behavior: reduceMotion() ? "auto" : "smooth", block: "nearest" }), 300);   // after the search (200 ms)
});

const bandClass = (band) => ({ "2.4 GHz": "b24", "5 GHz": "b5", "6 GHz": "b6" })[band] || "";

function treeBlock(cls) {
  const el = document.createElement("div");
  el.className = cls;
  $("#tree-stage").appendChild(el);
  return el;
}
// a block's place and size; only set when it changed, and then noted (tree.moved): the links
// follow moving blocks for a moment, and nothing runs while nothing moves (every status reading
// draws the tree again, mostly the same)
function place(el, x, y, w, h) {
  const st = el.style, v = [`${x}px`, `${y}px`, w != null ? `${w}px` : st.width, h != null ? `${h}px` : st.height];
  if (st.left === v[0] && st.top === v[1] && st.width === v[2] && st.height === v[3]) return;
  st.left = v[0]; st.top = v[1]; st.width = v[2]; st.height = v[3];
  tree.moved = true;
}
// a block's place in the layout (where it belongs: targetOf; where it is: tree.pos)
function item(key, el, x, y, w, h, parent = null) {
  tree.items.set(key, { el, x, y, w, h, parent });
  tree.keyOf.set(el, key);
}
// a block's text, title or class: only touched when it's different (innerHTML is compared with
// what was last set: the browser hands it back in its own form, which would always differ)
const treeSet = new WeakMap();      // el -> {prop: the last value set}
function setIf(el, prop, value) {
  const last = treeSet.get(el) || {};
  if ((prop === "innerHTML" ? last[prop] : el[prop]) === value) return;
  el[prop] = value;
  last[prop] = value;
  treeSet.set(el, last);
}

// links: SVG curves between the sides of two blocks that face each other (drawLinks),
// redrawn every frame while blocks move
function link(key, from, to, cls) {
  let l = tree.links.get(key);
  if (!l) {
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    $("#tree-links").appendChild(path);
    l = { path };
    tree.links.set(key, l);
  }
  if (l.from !== from || l.to !== to) tree.moved = true;      // (it hangs from another block now)
  Object.assign(l, { from, to });
  if (l.path.getAttribute("class") !== cls) l.path.setAttribute("class", cls);
  return l;
}
function dropLink(key) {
  const l = tree.links.get(key);
  if (l) { l.path.remove(); tree.links.delete(key); }
}
function drawLinks() {
  // from where the blocks are now (tree.pos), in the stage's own units
  const at = (el) => {
    const key = tree.keyOf.get(el), p = key && tree.pos.get(key), it = key && tree.items.get(key);
    const r = (v) => Math.round(v * 10) / 10;           // (as placeAll places them)
    return p && it ? { x: r(p.x), y: r(p.y), w: it.w, h: it.h } : null;
  };
  for (const l of tree.links.values()) {
    const a = at(l.from), b = at(l.to);
    if (!a || !b) continue;
    // between the sides that face each other: bottom to top (or top to bottom) when they're
    // further apart up and down than sideways, else side to side
    const gapY = Math.max(b.y - (a.y + a.h), a.y - (b.y + b.h)), gapX = Math.max(b.x - (a.x + a.w), a.x - (b.x + b.w));
    let path;
    if (gapY >= gapX) {
      const down = b.y > a.y;
      const x1 = a.x + a.w / 2, y1 = down ? a.y + a.h : a.y, x2 = b.x + b.w / 2, y2 = down ? b.y : b.y + b.h, my = (y1 + y2) / 2;
      path = `M${x1},${y1} C${x1},${my} ${x2},${my} ${x2},${y2}`;
    } else {
      const right = b.x > a.x;
      const x1 = right ? a.x + a.w : a.x, y1 = a.y + a.h / 2, x2 = right ? b.x : b.x + b.w, y2 = b.y + b.h / 2, mx = (x1 + x2) / 2;
      path = `M${x1},${y1} C${mx},${y1} ${mx},${y2} ${x2},${y2}`;
    }
    if (l.path.getAttribute("d") !== path) l.path.setAttribute("d", path);
  }
}

/* where the blocks go: each moves towards where it belongs, next to the block it hangs from */

// where a block belongs: its place in the layout next to the block it hangs from (or where it
// was dropped, from it); the Network block: its place in the layout (or where it was dropped)
function targetOf(key, it) {
  const r = tree.rests.get(key);
  if (!it.parent) return r ? { x: r.x, y: r.y } : { x: it.x, y: it.y };
  const p = tree.pos.get(it.parent), pi = tree.items.get(it.parent);
  return { x: p.x + (r ? r.x : it.x - pi.x), y: p.y + (r ? r.y : it.y - pi.y) };
}
// One frame: each block (the ones they hang from first) is pulled towards where it belongs and
// keeps some of its speed; then, once something was dragged, blocks that bump are pushed apart
// (the one being dragged doesn't give way). Its speed is how far it really went, so a block held off its place by another one
// is still. Returns whether anything moved.
function simStep() {
  const keys = [...tree.items.keys()], before = new Map();
  for (const key of keys) {
    const p = tree.pos.get(key);
    before.set(key, { x: p.x, y: p.y });
    if (key === tree.held) continue;
    const t = targetOf(key, tree.items.get(key));
    if (Math.abs(t.x - p.x) + Math.abs(t.y - p.y) < 0.2 && Math.abs(p.vx) + Math.abs(p.vy) < 0.2) {
      p.x = t.x; p.y = t.y; p.vx = p.vy = 0;              // there (no creeping the last hundredths)
      continue;
    }
    p.vx = (p.vx + (t.x - p.x) * SPRING) * DAMP;
    p.vy = (p.vy + (t.y - p.y) * SPRING) * DAMP;
    const speed = Math.hypot(p.vx, p.vy);
    if (speed > MAX_SPEED && key !== tree.held) { p.vx *= MAX_SPEED / speed; p.vy *= MAX_SPEED / speed; }
    p.x += p.vx; p.y += p.vy;
  }
  // (the layout itself never overlaps: blocks gliding to their places may cross on the way, and
  // pushing them then would scatter them; only once something was dragged)
  const passes = tree.held || tree.rests.size ? 2 : 0;
  for (let pass = 0; pass < passes; pass++) {
    for (let i = 0; i < keys.length; i++) {
      const a = keys[i], pa = tree.pos.get(a), ia = tree.items.get(a);
      for (let j = i + 1; j < keys.length; j++) {
        const b = keys[j], pb = tree.pos.get(b), ib = tree.items.get(b);
        const ox = Math.min(pa.x + ia.w, pb.x + ib.w) - Math.max(pa.x, pb.x) + MIN_GAP;
        const oy = Math.min(pa.y + ia.h, pb.y + ib.h) - Math.max(pa.y, pb.y) + MIN_GAP;
        if (ox <= 0 || oy <= 0) continue;
        // the shorter way apart, shared (all of it by the other when one is being dragged)
        const [sa, sb] = a === tree.held ? [0, 1] : b === tree.held ? [1, 0] : [0.5, 0.5];
        if (ox < oy) {
          const d = pa.x + ia.w / 2 < pb.x + ib.w / 2 ? -1 : 1;
          pa.x += d * ox * sa; pb.x -= d * ox * sb;
        } else {
          const d = pa.y + ia.h / 2 < pb.y + ib.h / 2 ? -1 : 1;
          pa.y += d * oy * sa; pb.y -= d * oy * sb;
        }
      }
    }
  }
  let moved = false;
  for (const key of keys) {
    const p = tree.pos.get(key), b = before.get(key);
    if (key !== tree.held) { p.vx = p.x - b.x; p.vy = p.y - b.y; }
    if (Math.abs(p.x - b.x) + Math.abs(p.y - b.y) > 0.1) moved = true;
  }
  return moved;
}
// the blocks where they are now; the stage as big as what's on it
function placeAll() {
  let maxX = 0, maxY = 0;
  for (const [key, it] of tree.items) {
    const p = tree.pos.get(key), x = Math.round(p.x * 10) / 10, y = Math.round(p.y * 10) / 10;
    place(it.el, x, y, it.w, it.h);
    maxX = Math.max(maxX, x + it.w); maxY = Math.max(maxY, y + it.h);
  }
  const stage = $("#tree-stage"), w = `${Math.ceil(maxX)}px`, h = `${Math.ceil(maxY)}px`;
  if (stage.style.width !== w) stage.style.width = w;
  if (stage.style.height !== h) stage.style.height = h;
}
// Moves the blocks, frame by frame, until all is still (a few frames in a row): nothing runs
// while nothing moves. Without animations (reduced motion, the tree just shown): straight there.
function kick(animate = true) {
  if (!animate || reduceMotion()) {
    for (let i = 0; i < 600 && simStep(); i++) { /* until still */ }
    for (const p of tree.pos.values()) p.vx = p.vy = 0;
    placeAll(); drawLinks();
    if (tree.fit) fitView();
    return;
  }
  if (tree.sim) return;
  let still = 0;
  const frame = () => {
    let moved = simStep();
    placeAll(); drawLinks();
    if (tree.fit && fitView(true)) moved = true;
    still = moved || tree.held ? 0 : still + 1;
    tree.sim = still < 3 && treeVisible() ? requestAnimationFrame(frame) : null;
  };
  tree.sim = requestAnimationFrame(frame);
}
// a device's link: from the one above it while their column is as it was laid out (the lines
// don't run through the gaps between the blocks); one of them dropped elsewhere: from its SSID
function devLinkFrom(key, it) {
  const intact = it.above && !tree.rests.has(key) && !tree.rests.has(it.above);
  return tree.items.get(intact ? it.above : it.parent).el;
}
// the devices' links again (a block dropped elsewhere: see devLinkFrom)
function relinkDevs() {
  for (const [key, it] of tree.items) {
    if (it.above === undefined) continue;
    const l = tree.links.get(key);
    if (l) l.from = devLinkFrom(key, it);
  }
  drawLinks();
}
// all the blocks: {x, y, w, h}
function treeBounds() {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [key, it] of tree.items) {
    const p = tree.pos.get(key);
    if (!p) continue;
    x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y); x1 = Math.max(x1, p.x + it.w); y1 = Math.max(y1, p.y + it.h);
  }
  return x0 === Infinity ? { x: 0, y: 0, w: 1, h: 1 } : { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/* the view: zoom and pan */
function applyView() {
  const v = tree.view, t = `translate(${Math.round(v.x)}px, ${Math.round(v.y)}px) scale(${v.z})`;
  const stage = $("#tree-stage");
  if (stage.style.transform !== t) stage.style.transform = t;
  setIf($("#tree-zoom"), "textContent", `${Math.round(v.z * 100)}%`);
  $("#tree-fit").classList.toggle("active", tree.fit);
}
// the whole tree, as big as fits (up to FIT_MAX), in the middle of the box
// smooth: a step of the way there (each frame while blocks move: the zoom follows the tree as
// it grows or shrinks, without jumps); returns whether it's still on its way
function fitTarget() {
  const box = $("#tree-scroll"), b = treeBounds(), pad = 16;
  const W = box.clientWidth, H = box.clientHeight;
  const z = Math.max(ZOOM_MIN, Math.min(FIT_MAX, (W - 2 * pad) / b.w, (H - 2 * pad) / b.h));
  return { z, x: (W - b.w * z) / 2 - b.x * z, y: Math.max(pad, (H - b.h * z) / 2) - b.y * z };
}
function fitView(smooth = false) {
  const to = fitTarget(), v = tree.view;
  const far = Math.abs(to.x - v.x) + Math.abs(to.y - v.y) > 0.5 || Math.abs(to.z - v.z) > 0.002;
  tree.view = smooth && far ? { z: v.z + (to.z - v.z) * 0.1, x: v.x + (to.x - v.x) * 0.1, y: v.y + (to.y - v.y) * 0.1 } : to;
  applyView();
  return smooth && far;
}
// zoom by f around a point of the box (px, py: from its top left); leaves fit
function zoomAt(px, py, f) {
  const v = tree.view, z = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, v.z * f));
  tree.view = { z, x: px - (px - v.x) * (z / v.z), y: py - (py - v.y) * (z / v.z) };
  tree.fit = false;
  applyView();
}
// the box's height: the room on screen, from its top (on the page, not the scrolled view) to
// the window's bottom, less what the page keeps below it (its bottom padding: the footer's
// room) and the selected device's card under it
function treeRoom() {
  const box = $("#tree-scroll");
  const pageTop = box.getBoundingClientRect().top + window.scrollY;
  const below = parseFloat(getComputedStyle($("main")).paddingBottom) || 0;
  const borders = box.offsetHeight - box.clientHeight;
  const selected = !!ovQuery && !!$("#ov-found").children.length;
  const card = selected ? $("#ov-found").offsetHeight + (parseFloat(getComputedStyle($("#ov-found")).marginTop) || 0) : 0;
  const h = `${Math.max(320, Math.floor(window.innerHeight - pageTop - below - borders - card - 4))}px`;
  if (box.style.height !== h) box.style.height = h;
}

function renderTree(st) {
  tree.last = st;
  tree.moved = false;          // (set by place and link when something moves)
  const stage = $("#tree-stage");
  if (!$("#tree-links")) stage.innerHTML = '<svg id="tree-links" class="tree-links"></svg>';
  const devs = st.devices || [];
  const animate = !tree.first && !tree.quiet && !reduceMotion();
  tree.quiet = false;
  const now = Date.now();
  treeRoom();

  // where each device is now (the strongest AP, if it shows up on two while moving)
  const here = new Map();
  for (const d of devs) {
    if (!d.online) continue;
    for (const r of d.radios) for (const c of r.clients) {
      const prev = here.get(c.mac);
      if (!prev || (c.signal ?? -999) > (prev.signal ?? -999))
        here.set(c.mac, { ...c, host: d.host, ap: d.name, band: r.band, ssid: r.ssid || "?" });
    }
  }
  // each AP's SSIDs (all it broadcasts, also without devices) and the devices on each:
  // "host|ssid" -> [mac]; devices gone for less than the grace period stay (faded)
  const groups = new Map();
  const ssidsOf = new Map(devs.map((d) => [d.host, []]));
  const addSsid = (host, ssid) => {
    const list = ssidsOf.get(host);
    if (list && !list.includes(ssid)) list.push(ssid);
    if (!groups.has(`${host}|${ssid}`)) groups.set(`${host}|${ssid}`, []);
  };
  for (const d of devs) for (const r of d.radios || []) addSsid(d.host, r.ssid || "?");
  for (const [mac, c] of here) { addSsid(c.host, c.ssid); groups.get(`${c.host}|${c.ssid}`).push(mac); }
  for (const [mac, b] of tree.devs) {
    if (here.has(mac)) continue;
    b.goneSince = b.goneSince || now;
    if (now - b.goneSince < TREE_GRACE_MS && ssidsOf.has(b.host)) {
      addSsid(b.host, b.ssid);
      groups.get(`${b.host}|${b.ssid}`).push(mac);
    }
  }
  // keep each device's place: newcomers (and arrivals) at the end, sorting would shuffle them all
  const order = (mac) => {
    const b = tree.devs.get(mac), c = here.get(mac);
    return b && (!c || (b.host === c.host && b.ssid === c.ssid)) ? b.order : Infinity;
  };
  for (const list of groups.values()) list.sort((a, b) => order(a) - order(b) || (a < b ? -1 : 1));

  // The layout: the Network block in the middle, the APs around it, each with its SSIDs side
  // by side and their devices in columns, growing away from the middle (above it: upside down,
  // the AP nearest the middle). Each AP's group goes in its direction, as near as it fits
  // without touching the others. R: how many rows of devices an SSID gets at most (its columns
  // follow from that); turn: where round the middle the first AP goes (0: to the right).
  const layout = (R, turn, aspect) => {
    const DW = DEV_W, DH = DEV_H, GAP = DEV_GAP, APW = 160, APH = AP_H, SW = 110, SH = 36, RH = ROOT_H;
    const ROOT_W = 180, ROOM = 40;      // (the room between the groups, and around the Network block)
    const shape = devs.map((d) => {
      const cols = ssidsOf.get(d.host).map((ss) => {
        const n = groups.get(`${d.host}|${ss}`).length;
        // a group stacks into a block about as wide as it's deep (at most sqrt(n) columns); fewer
        // when R asks for more rows
        const c = Math.max(1, Math.min(Math.ceil(Math.sqrt(n)), Math.ceil(n / R)));
        return { ssid: ss, c, n, w: Math.max(SW, c * DW + (c - 1) * GAP) };
      });
      const inner = cols.reduce((t, x) => t + x.w, 0) + Math.max(0, cols.length - 1) * GAP * 2;
      const deepest = Math.max(0, ...cols.map((c) => Math.ceil(c.n / c.c)));
      const h = APH + 28 + SH + (deepest ? 24 + deepest * (DH + GAP) - GAP : 0);
      return { d, cols, inner, w: Math.max(APW, inner), h };
    });
    // around the middle, evenly, on a ring as wide for its height as the box (a wide screen:
    // the APs more to the sides)
    const rects = [{ x: -ROOT_W / 2 - ROOM, y: -RH / 2 - ROOM, w: ROOT_W + 2 * ROOM, h: RH + 2 * ROOM }];
    const hits = (r) => rects.some((o) => r.x < o.x + o.w && o.x < r.x + r.w && r.y < o.y + o.h && o.y < r.y + r.h);
    shape.forEach((g, i) => {
      const a = turn + (2 * Math.PI * i) / shape.length;
      g.flip = Math.sin(a) < -0.35;
      const len = Math.hypot(Math.cos(a) * aspect, Math.sin(a)), dx = Math.cos(a) * aspect / len, dy = Math.sin(a) / len;
      let r;
      for (let s = 0; s < 20000; s += 8) {
        r = { x: dx * s - g.w / 2, y: dy * s - g.h / 2, w: g.w, h: g.h };
        if (!hits({ x: r.x - ROOM / 2, y: r.y - ROOM / 2, w: r.w + ROOM, h: r.h + ROOM })) break;
      }
      rects.push({ x: r.x - ROOM / 2, y: r.y - ROOM / 2, w: r.w + ROOM, h: r.h + ROOM });
      g.x = r.x; g.y = r.y;
    });
    // everything from 16 px in
    const x0 = Math.min(-ROOT_W / 2, ...shape.map((g) => g.x)) - 16, y0 = Math.min(-RH / 2, ...shape.map((g) => g.y)) - 16;
    const x1 = Math.max(ROOT_W / 2, ...shape.map((g) => g.x + g.w)) + 16, y1 = Math.max(RH / 2, ...shape.map((g) => g.y + g.h)) + 16;
    const pos = new Map();          // host -> {cx, top}; "host|ssid" -> {cx, top, devTop, c, dir}
    for (const g of shape) {
      const gx = g.x - x0, gy = g.y - y0, cx = gx + g.w / 2;
      const apTop = g.flip ? gy + g.h - APH : gy;
      const ssTop = g.flip ? apTop - 28 - SH : apTop + APH + 28;
      const devTop = g.flip ? ssTop - 24 - DH : ssTop + SH + 24;
      pos.set(g.d.host, { cx, top: apTop });
      let sx = gx + (g.w - g.inner) / 2;
      for (const c of g.cols) {
        pos.set(`${g.d.host}|${c.ssid}`, { cx: sx + c.w / 2, top: ssTop, devTop, c: c.c, dir: g.flip ? -1 : 1 });
        sx += c.w + GAP * 2;
      }
    }
    return { DW, DH, GAP, APW, APH, SW, SH, RH, ROOT_W, pos, root: { x: -ROOT_W / 2 - x0, y: -RH / 2 - y0 },
      used: x1 - x0, height: y1 - y0 };
  };
  // the shape that shows biggest in the box: how deep each SSID's devices go, and how the APs are
  // turned round the middle (a few ways: below first, to the right, between). Chosen again while
  // nothing was dragged; after a drag it stays (the blocks dragged keep their places only in the
  // same layout), until Re-arrange. It changes only when another one shows the tree clearly
  // bigger (by a tenth), so a device coming or going doesn't reshuffle every block.
  const box = $("#tree-scroll");
  const BW = box.clientWidth || 800, BH = box.clientHeight || 480;
  const maxRows = Math.max(1, ...[...groups.values()].map((m) => m.length));
  if (!tree.wrap || !tree.rests.size) {
    const scale = (w) => { const t = layout(w.R, w.turn, BW / BH); return Math.min(FIT_MAX, BW / t.used, BH / t.height); };
    const n = Math.max(1, devs.length);
    let best = null, bestScale = -1;
    for (const turn of [Math.PI / 2, 0, Math.PI / 2 + Math.PI / n, Math.PI / n]) {
      for (let R = 1; R <= maxRows; R++) {
        const s = scale({ R, turn });
        if (s > bestScale + 1e-6) { bestScale = s; best = { R, turn, BW, BH }; }
      }
    }
    const same = tree.wrap && tree.wrap.BW === BW && tree.wrap.BH === BH;   // (the box changed: choose again)
    if (!same || bestScale > scale(tree.wrap) * 1.1) tree.wrap = best;
  }
  const L = layout(tree.wrap.R, tree.wrap.turn, BW / BH);
  const { DW, DH, GAP, APW, APH, SW, SH, RH, pos } = L;
  const devPos = (key, i) => {
    const p = pos.get(key), n = Math.min(p.c, groups.get(key).length);
    const col = i % p.c, row = Math.floor(i / p.c);
    const rowW = n * DW + (n - 1) * GAP;
    return { x: p.cx - rowW / 2 + col * (DW + GAP), y: p.devTop + p.dir * row * (DH + GAP) };
  };
  tree.items = new Map();

  // the network block
  if (!tree.root) tree.root = treeBlock("t-node t-root");
  const total = here.size, online = devs.filter((d) => d.online).length;
  setIf(tree.root, "innerHTML", `<b>Network</b><span>${online}/${devs.length} APs · ${total} device${total === 1 ? "" : "s"}</span>`);
  item("root", tree.root, L.root.x, L.root.y, L.ROOT_W, RH);

  // the APs
  for (const [host, el] of tree.aps) {
    if (!pos.has(host)) { el.remove(); tree.aps.delete(host); dropLink(`ap|${host}`); }
  }
  for (const d of devs) {
    let el = tree.aps.get(d.host);
    if (!el) { el = treeBlock("t-node t-ap"); tree.aps.set(d.host, el); }
    const p = pos.get(d.host);
    const n = [...groups].filter(([key]) => key.startsWith(`${d.host}|`)).flatMap(([, m]) => m).filter((m) => here.has(m)).length;
    item(`ap|${d.host}`, el, p.cx - APW / 2, p.top, APW, APH);
    el.classList.toggle("off", !d.online);
    setIf(el, "title", `${d.name} (${d.host})`);
    setIf(el, "innerHTML", `<b>${esc(d.name)}</b><span>${d.online ? `${n} device${n === 1 ? "" : "s"}`
      : d.reflashing ? "reflashing…" : "offline"}</span>`);
    link(`ap|${d.host}`, tree.root, el, `t-link${d.online ? "" : " off"}`);
  }

  // the SSIDs of each AP, with the bands each is on there
  tree.ssids = tree.ssids || new Map();
  for (const [key, el] of tree.ssids) {
    if (!pos.has(key)) { el.remove(); tree.ssids.delete(key); dropLink(`ssid|${key}`); }
  }
  for (const [key, macs] of groups) {
    const [host, ssid] = [key.slice(0, key.indexOf("|")), key.slice(key.indexOf("|") + 1)];
    const d = devs.find((x) => x.host === host);
    let el = tree.ssids.get(key);
    if (!el) {
      el = treeBlock("t-node t-ssid");
      tree.ssids.set(key, el);
      if (animate) el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 500 });
    }
    const p = pos.get(key);
    item(`ssid|${key}`, el, p.cx - SW / 2, p.top, SW, SH, `ap|${host}`);
    const bands = [...new Set((d?.radios || []).filter((r) => (r.ssid || "?") === ssid).map((r) => r.band))]
      .sort((a, b) => BANDS.indexOf(a) - BANDS.indexOf(b));
    const n = macs.filter((m) => here.has(m)).length;
    setIf(el, "title", `${ssid} on ${d?.name || host}: ${bands.join(", ") || "not broadcast now"}`);
    setIf(el, "innerHTML", `<b>${esc(ssid)}</b><span>${bands.map((b) => `<i class="band-dot ${bandClass(b)}"></i>`).join("")} ${n}</span>`);
    el.classList.toggle("off", !bands.length);
    link(`ssid|${key}`, tree.aps.get(host), el, `t-link ssid${d?.online ? "" : " off"}`);
  }

  // the devices
  const q = ovQuery;
  for (const [key, macs] of groups) {
    macs.forEach((mac, i) => {
      const { x, y } = devPos(key, i);
      const c = here.get(mac);
      let b = tree.devs.get(mac);
      if (!b) {
        const el = treeBlock("t-node t-dev");
        el.dataset.mac = mac;
        b = { el, host: c.host, ssid: c.ssid, band: c.band, order: ++tree.seq, isNew: animate };
        tree.devs.set(mac, b);
      } else if (c && (c.host !== b.host || c.ssid !== b.ssid)) {
        if (animate) {
          b.el.animate([{ boxShadow: "0 0 0 0 var(--accent)" }, { boxShadow: "0 0 0 6px transparent" }],
            { duration: 900, iterations: 2 });
        }
        b.host = c.host; b.ssid = c.ssid;
        b.order = ++tree.seq;               // at the end of its new SSID's devices
        tree.rests.delete(`dev|${mac}`);    // (where it was dropped was next to its old SSID)
      }
      item(`dev|${mac}`, b.el, x, y, DW, DH, `ssid|${b.host}|${b.ssid}`);
      const above = i >= pos.get(key).c ? `dev|${macs[i - pos.get(key).c]}` : null;
      tree.items.get(`dev|${mac}`).above = above;
      if (c) { b.band = c.band; b.goneSince = null; }
      setIf(b.el, "className", `t-node t-dev ${bandClass(b.band)}` + (c ? "" : " gone") +
        (q ? (macKey(mac).includes(q) ? " hit" : " dim") : ""));
      // the same signal bars as the Overview: how the AP hears the device, and (with the
      // device icon) what the device reports hearing, when it supports 802.11k
      if (c) setIf(b.el, "innerHTML", `<div class="t-dev-top"><b>${esc(mac.slice(-8))}</b>` +
        `<span class="pill band-pill ${BAND_CLASS[c.band] || "unknown"}">${BAND_SHORT[c.band] || "?"}</span>${wifiGenIcon(c)}</div>` +
        `<div class="t-dev-sig">${signal(c.signal, c)}${clientSignal(c)}</div>`);
      setIf(b.el, "title", c ? `${mac}\n${c.ap} · ${c.ssid} · ${c.band}${c.signal != null ? ` · ${c.signal} dBm` : ""}\nclick: its details`
        : `${mac}\nnot connected right now…`);
      // the SSID links to the first row; each block below to the one above it (devLinkFrom)
      link(`dev|${mac}`, devLinkFrom(`dev|${mac}`, tree.items.get(`dev|${mac}`)), b.el,
        `t-link dev ${bandClass(b.band)}${c ? "" : " gone"}` +
        (q && !macKey(mac).includes(q) ? " dim" : ""));
    });
  }
  // gone for longer than the grace period: fades out
  for (const [mac, b] of tree.devs) {
    if (here.has(mac) || (b.goneSince && now - b.goneSince < TREE_GRACE_MS && pos.has(`${b.host}|${b.ssid}`))) continue;
    tree.devs.delete(mac);
    tree.rests.delete(`dev|${mac}`);
    const l = tree.links.get(`dev|${mac}`);
    tree.links.delete(`dev|${mac}`);
    if (!animate) { b.el.remove(); l?.path.remove(); continue; }
    l?.path.classList.add("leaving");
    b.el.animate([{ transform: "scale(1)", opacity: 1 }, { transform: "scale(.6)", opacity: 0 }],
      { duration: 1200, easing: "ease-in-out" }).onfinish = () => { b.el.remove(); l?.path.remove(); };
  }
  // what was dropped, of blocks that are gone: forgotten
  for (const key of [...tree.rests.keys(), ...tree.pos.keys()]) {
    if (!tree.items.has(key)) { tree.rests.delete(key); tree.pos.delete(key); }
  }
  // a block that just came: a device comes out of its SSID (and glides to its place), fading
  // in; the rest (and everything when the tree is just shown) start where they belong
  for (const [key, it] of tree.items) {
    if (tree.pos.has(key)) continue;
    const from = animate && key.startsWith("dev|") && tree.pos.get(it.parent);
    tree.pos.set(key, from ? { x: from.x + (tree.items.get(it.parent).w - it.w) / 2, y: from.y, vx: 0, vy: 0 }
      : { ...targetOf(key, it), vx: 0, vy: 0 });
  }
  for (const b of tree.devs.values()) {
    if (!b.isNew) continue;
    b.isNew = false;
    b.el.animate([{ transform: "scale(.5)", opacity: 0 }, { transform: "scale(1)", opacity: 1 }],
      { duration: 900, easing: "ease-out" });
  }
  // the blocks go where they belong now: glide there (a device roamed, the layout changed), or,
  // the tree just shown, straight there; nothing to move: nothing runs
  placeAll();
  if (tree.moved) drawLinks();
  // only when where they belong changed (a block came or went, roamed, the layout changed): a
  // status reading that changes nothing moves nothing (blocks held apart would shift a little)
  const places = [...tree.items].map(([k, it]) => `${k}|${it.parent}|${it.x}|${it.y}`).join("\n");
  // (and when the box changed size, to fit it again)
  const size = `${box.clientWidth}x${box.clientHeight}`;
  if (places !== tree.places || size !== tree.boxSize || !animate) kick(animate);
  tree.places = places;
  tree.boxSize = size;
  if (!tree.fit) applyView();
  tree.first = false;
}

let treeResize;
window.addEventListener("resize", () => {
  clearTimeout(treeResize);
  treeResize = setTimeout(() => { if (treeVisible() && tree.last) renderTree(tree.last); }, 200);
});

/* dragging, zooming and panning: a block dragged moves (what hangs from it follows), the background
   dragged pans, the wheel or two fingers zoom. A press that doesn't move is a click. */
{
  const box = $("#tree-scroll");
  const pointers = new Map();          // pointer id -> {x, y}: the fingers (or the mouse) down
  let drag = null;                     // what the pointer down is doing
  const inBox = (x, y) => { const r = box.getBoundingClientRect(); return [x - r.left, y - r.top]; };
  const endDrag = () => {
    if (!drag) return;
    if (drag.moved) {
      tree.justDragged = true;
      setTimeout(() => { tree.justDragged = false; });
    }
    if (drag.kind === "block" && drag.moved && tree.items.has(drag.key) && tree.auto) {
      tree.items.get(drag.key).el.classList.remove("held");   // Auto-arrange: back to its place
    } else if (drag.kind === "block" && drag.moved && tree.items.has(drag.key)) {
      // it stays where it was dropped: from the block it hangs from (which may move later)
      const it = tree.items.get(drag.key), p = tree.pos.get(drag.key), up = it.parent && tree.pos.get(it.parent);
      tree.rests.set(drag.key, up ? { x: p.x - up.x, y: p.y - up.y } : { x: p.x, y: p.y });
      tree.items.get(drag.key).el.classList.remove("held");
      relinkDevs();
    }
    tree.held = null;
    kick();
    box.classList.remove("panning");
    drag = null;
  };
  box.addEventListener("pointerdown", (ev) => {
    if (ev.pointerType === "mouse" && ev.button !== 0) return;
    pointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
    if (pointers.size === 2) {         // a second finger: pinch zoom (a block being dragged stays)
      endDrag();
      const [p, q] = [...pointers.values()];
      drag = { kind: "pinch", d0: Math.hypot(p.x - q.x, p.y - q.y) || 1, v0: { ...tree.view }, moved: true };
      tree.fit = false;
      return;
    }
    if (pointers.size > 2) return;
    const el = ev.target.closest(".t-node");
    const key = el ? tree.keyOf.get(el) : null;
    drag = { kind: key ? "block" : "pan", key, id: ev.pointerId, sx: ev.clientX, sy: ev.clientY, moved: false,
      p0: key ? { ...tree.pos.get(key) } : null, v0: { ...tree.view } };
  });
  box.addEventListener("pointermove", (ev) => {
    if (!pointers.has(ev.pointerId) || !drag) return;
    pointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
    if (drag.kind === "pinch") {
      const [p, q] = [...pointers.values()];
      if (!q) return;
      const [mx, my] = inBox((p.x + q.x) / 2, (p.y + q.y) / 2);
      tree.view = { ...drag.v0 };
      zoomAt(mx, my, Math.hypot(p.x - q.x, p.y - q.y) / drag.d0);
      return;
    }
    if (ev.pointerId !== drag.id) return;
    const dx = ev.clientX - drag.sx, dy = ev.clientY - drag.sy;
    if (!drag.moved) {
      if (Math.hypot(dx, dy) < 5) return;                 // not yet: still a click
      drag.moved = true;
      box.setPointerCapture(ev.pointerId);
      tree.fit = false;
      if (drag.kind === "block") {
        tree.held = drag.key;
        tree.items.get(drag.key).el.classList.add("held");
      } else box.classList.add("panning");
    }
    if (drag.kind === "pan") {
      tree.view = { ...tree.view, x: drag.v0.x + dx, y: drag.v0.y + dy };
      applyView();
    } else {
      const p = tree.pos.get(drag.key), z = tree.view.z;
      if (!p) return;                                     // (gone meanwhile)
      p.x = drag.p0.x + dx / z; p.y = drag.p0.y + dy / z;
      kick();                                             // what hangs from it follows, what it's over moves away
    }
  });
  const up = (ev) => {
    pointers.delete(ev.pointerId);
    if (drag?.kind === "pinch") { if (pointers.size < 2) drag = null; return; }
    if (drag && ev.pointerId === drag.id) endDrag();
  };
  box.addEventListener("pointerup", up);
  box.addEventListener("pointercancel", up);
  box.addEventListener("wheel", (ev) => {
    ev.preventDefault();
    const [x, y] = inBox(ev.clientX, ev.clientY);
    zoomAt(x, y, Math.exp(-ev.deltaY * (ev.deltaMode ? 0.05 : 0.0015)));
  }, { passive: false });
  const mid = () => [box.clientWidth / 2, box.clientHeight / 2];
  $("#tree-zoom-in").onclick = () => zoomAt(...mid(), 1.25);
  $("#tree-zoom-out").onclick = () => zoomAt(...mid(), 1 / 1.25);
  $("#tree-fit").onclick = () => { tree.fit = true; kick(); };     // (it zooms there smoothly)
  const rearrange = () => {
    tree.rests.clear();
    tree.fit = true;
    if (tree.last) renderTree(tree.last);
    relinkDevs();
    kick();                              // everything glides back
  };
  $("#tree-rearrange").onclick = rearrange;
  // Auto-arrange (remembered in this browser, like Cards / Tree): blocks dragged go back to their
  // places when let go, so the tree always keeps its own layout
  const setAuto = (on) => {
    tree.auto = on;
    $("#tree-auto").classList.toggle("active", on);
    $("#tree-auto").setAttribute("aria-pressed", String(on));
    $("#tree-rearrange").disabled = on;  // (nothing stays moved to put back)
    try { localStorage.setItem("treeAuto", on ? "1" : "0"); } catch (e) { /* ignore */ }
    if (on && tree.rests.size) rearrange();
  };
  let auto = false;
  try { auto = localStorage.getItem("treeAuto") === "1"; } catch (e) { /* default: off */ }
  setAuto(auto);
  $("#tree-auto").onclick = () => setAuto(!tree.auto);
}

/* ---------------- hide the navbar ---------------- */
// one button on the Overview toggles it; only the Overview hides it (every other
// page shows the navbar, or there'd be no way back)
function applyNav() {
  const hide = navHidden && $("#tab-overview").classList.contains("active");
  document.body.classList.toggle("nav-hidden", hide);
  $("#nav-toggle").textContent = navHidden ? "Show navbar" : "Hide navbar";
  $("#nav-toggle").title = navHidden ? "show the navigation bar again"
    : "hide the navigation bar (e.g. for a screen on the wall)";
}
function setNavHidden(hide) {
  navHidden = hide;
  try { localStorage.setItem("navHidden", hide ? "1" : "0"); } catch (e) { /* ignore */ }
  applyNav();
  if (treeVisible() && tree.last) renderTree(tree.last);
}
$("#nav-toggle").onclick = () => setNavHidden(!navHidden);
try { navHidden = localStorage.getItem("navHidden") === "1"; } catch (e) { /* default */ }
applyNav();
setOvView(ovView);

/* ---------------- start ---------------- */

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

/* ---------------- light / dark (theme.js keeps it in this browser) ---------------- */
function showThemeButton() {
  const dark = document.documentElement.dataset.theme !== "light";
  $("#theme-toggle").textContent = dark ? "☀" : "☾";
  $("#theme-toggle").title = dark ? "switch to light mode" : "switch to dark mode";
  $("#theme-toggle").setAttribute("aria-label", $("#theme-toggle").title);   // an icon only: screen readers need a name
}
$("#theme-toggle").onclick = () => {
  setTheme(document.documentElement.dataset.theme === "light" ? "dark" : "light");
  showThemeButton();
};
showThemeButton();

/* ---------------- footer: about ---------------- */
async function loadAbout() {
  let a;
  try { a = await api("GET", "/api/about"); } catch (e) { return; }
  const commit = a.commit
    ? `<span title="${esc(`git commit ${a.commit}${a.branch ? ` on ${a.branch}` : ""}${a.date ? `, ${a.date}` : ""}${a.modified ? "\nwith local changes not committed" : ""}`)}">` +
      `${a.branch ? `${esc(a.branch)} ` : ""}commit <code>${esc(a.commit)}</code>${a.modified ? ' <span class="warn-text">(modified)</span>' : ""}</span>`
    : "";
  const who = a.authors && a.authors.length ? ` (${a.authors.map(esc).join(", ")})` : "";
  setProjectName(a.name);
  const source = a.source_url
    ? ` <span class="sep">·</span> <a href="${esc(a.source_url)}" target="_blank" rel="noopener">source code</a>` : "";
  $("#about").innerHTML = `<b>${esc(a.name)}</b>${a.tagline ? ` <span class="sep">·</span> <span>${esc(a.tagline)}</span>` : ""}
    <span class="sep">·</span> <span>version ${esc(a.version)}${a.release_name ? ` (${esc(a.release_name)})` : ""}</span>${a.development
    ? ' <span class="warn-text" title="a snapshot of this version while it is being worked on, not its release">development snapshot</span>' : ""}
${a.openwrt_min ? ` <span class="sep">·</span> <span title="${esc(`this version of ${a.name} is built for OpenWrt ${a.openwrt_min}, on the APs and for the images it builds${a.openwrt_min_why ? ` (${a.openwrt_min_why})` : ""}; it may change in future versions`)}">built for OpenWrt ${esc(a.openwrt_min)}</span>` : ""}
${commit ? ` <span class="sep">·</span> ${commit}` : ""}
    <span class="sep">·</span> <span>Python ${esc(a.python)}</span>
    <span class="sep">·</span> <span title="${esc(`the copyright holders${who}`)}">${esc(a.copyright)}</span>
    <span class="sep">·</span> <a href="/license" target="_blank" rel="noopener" title="${esc(a.license_name)}">${esc(a.license)}</a>${source}`;
  $("#about").hidden = false;
}
// the project's name (server/project.toml) in the tab title and the heading
function setProjectName(name) {
  if (!name) return;
  document.querySelectorAll("h1").forEach((h) => (h.textContent = name));
  document.title = name;
}

/* ---------------- Help: the documentation site (docs/, at /docs/) ---------------- */
// the viewer in a frame; its page follows the Help page's address (/help#firmware,
// /help#configuration/vlans) and the other way round
function loadHelp() {
  const frame = $("#help-frame");
  const win = frame.src && frame.contentWindow;
  if (win && win.location.pathname === "/docs/") {       // already open: just another page
    if (win.location.hash !== location.hash) win.location.hash = location.hash;
  } else {
    frame.src = `/docs/?embed${location.hash}`;
  }
}
$("#help-frame").addEventListener("load", () => {
  const win = $("#help-frame").contentWindow;
  const follow = () => {
    if (tabFromPath() === "help" && win.location.hash !== location.hash) {
      history.replaceState(null, "", `/help${win.location.hash}`);
    }
  };
  win.addEventListener("hashchange", follow);
  follow();
});
window.addEventListener("hashchange", () => { if (tabFromPath() === "help") loadHelp(); });

/* ---------------- Settings: backup and restore (data/ as a .tar.gz) ---------------- */
function showImportPending(files) {
  $("#import-pending").hidden = !files.length;
  $("#import-pending").textContent = files.length
    ? `An import is waiting (${files.length} file${files.length === 1 ? "" : "s"}): restart the server to apply it.` : "";
}
$("#data-file").addEventListener("change", () => ($("#data-import").disabled = !$("#data-file").files.length));
$("#data-import").onclick = async () => {
  const file = $("#data-file").files[0];
  if (!file) return;
  if (!confirm(`Import ${file.name}?\n\nIts files replace the ones in data/ (your network, settings, users, keys, ` +
               `history, built firmware: whatever it has), and the server restarts with them right away ` +
               `(the page is unavailable for a few seconds).`)) return;
  try {
    const r = await fetch("/api/data/import", { method: "POST", headers: { "Content-Type": "application/gzip" }, body: file });
    const out = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(out.error || r.statusText);
    $("#data-file").value = ""; $("#data-import").disabled = true;
    if (out.restarting) return waitForRestart(`Imported ${out.files.length} file(s): the server is starting again with them…`);
    showImportPending(out.files);
    toast(`Imported ${out.files.length} file(s), but ${out.why}. They're applied when it restarts (Settings > Server).`, true);
  } catch (e) { toast(`Not imported: ${e.message}`, true); }
};

/* ---------------- restarting the server ---------------- */
// the server starts again (same program, same options); the page waits for it,
// then loads again (logins are kept)
async function restartServer() {
  try {
    await api("POST", "/api/server/restart");
  } catch (e) { return toast(`Not restarted: ${e.message}`, true); }
  waitForRestart("Restarting the server…");
}
// the "loading" screen until the server answers again, then the page loads again
async function waitForRestart(message) {
  setLoading(message);
  window.scrollTo(0, 0);
  await new Promise((r) => setTimeout(r, 1500));        // let the old one go
  for (let i = 0; i < 120; i++) {                       // up to about 2 minutes
    try {
      const r = await fetch("/api/me", { cache: "no-store" });
      if (r.ok) return location.reload();
    } catch (e) { /* not back yet */ }
    await new Promise((r) => setTimeout(r, 1000));
  }
  setLoading("The server hasn't come back: check its terminal (or the service's log), then reload this page.");
}
function offerRestart(message) {
  if (confirm(`${message}\n\nRestart the server now?`)) restartServer();
  else toast(`${message} Restart the server when it suits you (Settings > Server).`);
}
$("#srv-restart").onclick = () => {
  if (confirm("Restart the server now?\n\nThe page is unavailable for a few seconds; a waiting import and settings " +
              "that need a restart are applied. Nothing runs on the APs meanwhile.")) restartServer();
};

