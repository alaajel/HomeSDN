// SPDX-License-Identifier: AGPL-3.0-only
// The page's script: shared helpers and state (saved, draft), the API, who is logged in.
//
// The script is in parts, one per page or feature (web-ui/static/js/), loaded by index.html in
// order as plain scripts: they share their names (a function or const of one is used by the
// others). A part may use what an earlier one defines while it loads; what a later one defines
// only in functions that run later (on a click, an update). main.js, loaded last, starts the page.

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

// who is logged in, and what they may do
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

// a short message at the top (bad: an error)
let toastTimer;
function toast(msg, bad = false) {
  const t = $("#toast");
  t.textContent = msg;
  t.className = bad ? "bad" : "";
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), bad ? 8000 : 3500);
}
