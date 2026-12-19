// SPDX-License-Identifier: AGPL-3.0-only
// The page's script: Settings > Server: the settings, backup and restore, restarting.

"use strict";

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

// Settings: backup and restore (data/ as a .tar.gz)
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

// restarting the server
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
