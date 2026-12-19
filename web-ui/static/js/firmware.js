// SPDX-License-Identifier: AGPL-3.0-only
// The page's script: the Firmware tab: builds, flashing, packages, SSH keys.

"use strict";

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

// package groups editor (saved to data/build-packages-AP.json)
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

// SSH keys (adding / deleting: admin)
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
