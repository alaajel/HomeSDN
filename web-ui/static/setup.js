// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const form = document.getElementById("setup");
const err = document.getElementById("setup-error");
const btn = document.getElementById("setup-btn");
const val = (id) => document.getElementById(id).value;

// setup is only for the very first user
fetch("/api/me").then((r) => r.json()).then((me) => {
  if (!me.setup) location.replace(me.login ? "/login" : "/");
  // password length from the server's settings
  document.querySelectorAll('input[type="password"]').forEach((i) => (i.minLength = me.min_password || 8));
}).catch(() => {});

form.addEventListener("submit", async (ev) => {
  ev.preventDefault();
  err.hidden = true;
  if (val("password") !== val("password2")) {
    err.textContent = "The two passwords don't match.";
    err.hidden = false;
    return;
  }
  btn.disabled = true;
  try {
    const r = await fetch("/api/setup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: val("username").trim(), password: val("password") }),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || r.statusText);
    location.replace("/");
  } catch (e) {
    err.textContent = e.message;
    err.hidden = false;
  } finally {
    btn.disabled = false;
  }
});

// the project's name and license (server/project.toml)
fetch("/api/project").then((r) => r.json()).then((p) => {
  if (!p.name) return;
  document.querySelector("h1").textContent = p.name;
  if (p.tagline) document.querySelector(".tagline").textContent = p.tagline;
  document.title = p.name + " · First setup";
  const f = document.querySelector("footer.about");
  if (f) {
    f.firstChild.textContent = `${p.name}${p.openwrt_min ? ` · built for OpenWrt ${p.openwrt_min}` : ""} · free software under the `;
    f.querySelector("a").textContent = p.license;
    f.querySelector("a").title = p.license_name;
  }
}).catch(() => {});

// first run: restore a backup instead of creating the first admin
const restoreFile = document.getElementById("restore-file");
const restoreBtn = document.getElementById("restore-btn");
const restoreErr = document.getElementById("restore-error");
restoreFile.addEventListener("change", () => (restoreBtn.disabled = !restoreFile.files.length));
restoreBtn.addEventListener("click", async () => {
  const file = restoreFile.files[0];
  if (!file) return;
  restoreErr.hidden = true;
  restoreBtn.disabled = true;
  restoreBtn.textContent = "Restoring…";
  try {
    const r = await fetch("/api/setup/import", { method: "POST", headers: { "Content-Type": "application/gzip" }, body: file });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || r.statusText);
    restoreBtn.textContent = "Starting again…";
    // wait for the server to come back, then its login page (the backup's users)
    await new Promise((res) => setTimeout(res, 1500));
    for (let i = 0; i < 120; i++) {
      try { if ((await fetch("/api/me", { cache: "no-store" })).ok) return location.replace("/login"); } catch (e) { /* not back yet */ }
      await new Promise((res) => setTimeout(res, 1000));
    }
    throw new Error("the server hasn't come back: check its terminal, then reload this page");
  } catch (e) {
    restoreErr.textContent = e.message;
    restoreErr.hidden = false;
    restoreBtn.textContent = "Restore and start";
    restoreBtn.disabled = false;
  }
});

