// SPDX-License-Identifier: AGPL-3.0-only
// The page's script: the password dialog, Profile (your account and sessions) and the Users tab.

"use strict";

// password dialog (own password, or an admin setting someone's)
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

// Profile: your account and your sessions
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

// Users tab (admin)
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
