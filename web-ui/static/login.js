// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const form = document.getElementById("login");
const err = document.getElementById("login-error");
const btn = document.getElementById("login-btn");

// the tab to go to after logging in (only our own tab addresses, like /history)
const next = /^\/[a-z]+$/.test(new URLSearchParams(location.search).get("next") || "")
  ? new URLSearchParams(location.search).get("next") : "/";

// already logged in, or no login needed: go to the app
fetch("/api/me").then((r) => r.json()).then((me) => {
  if (me.setup) location.replace("/setup");
  else if (!me.login || me.user) location.replace(next);
}).catch(() => {});

form.addEventListener("submit", async (ev) => {
  ev.preventDefault();
  err.hidden = true;
  btn.disabled = true;
  try {
    const r = await fetch("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username: document.getElementById("username").value.trim(),
        password: document.getElementById("password").value,
      }),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || r.statusText);
    location.replace(next);
  } catch (e) {
    err.textContent = e.message;
    err.hidden = false;
    document.getElementById("password").select();
  } finally {
    btn.disabled = false;
  }
});

// the project's name and license (server/project.toml)
fetch("/api/project").then((r) => r.json()).then((p) => {
  if (!p.name) return;
  document.querySelector("h1").textContent = p.name;
  if (p.tagline) document.querySelector(".tagline").textContent = p.tagline;
  document.title = p.name + " · Log in";
  const f = document.querySelector("footer.about");
  if (f) {
    f.firstChild.textContent = `${p.name}${p.openwrt_min ? ` · built for OpenWrt ${p.openwrt_min}` : ""} · free software under the `;
    f.querySelector("a").textContent = p.license;
    f.querySelector("a").title = p.license_name;
  }
}).catch(() => {});

