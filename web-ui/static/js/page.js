// SPDX-License-Identifier: AGPL-3.0-only
// The page's script: light / dark, the footer (about) and Help.

"use strict";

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

// footer: about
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

// Help: the documentation site (docs/, at /docs/)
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
