// SPDX-License-Identifier: AGPL-3.0-only

// The documentation viewer: reads index.json (the pages, in order: id, title,
// Markdown file) and shows the page in the address (#installation, or
// #configuration/vlans for a heading). Works on its own (any web server
// serving this folder) and inside HomeSDN's Help page (?embed: no header).

(function () {
  "use strict";

  // light / dark: HomeSDN's choice in this browser (dark by default), shared with
  // the web UI (the same "theme" in localStorage): switched there, it switches here too
  const storedTheme = () => {
    try { return localStorage.getItem("theme") === "light" ? "light" : "dark"; } catch (e) { return "dark"; }
  };
  const applyTheme = (theme) => {
    document.documentElement.dataset.theme = theme;
    const b = document.getElementById("theme-toggle");
    if (b) {
      b.textContent = theme === "dark" ? "☀" : "☾";
      b.title = theme === "dark" ? "switch to light mode" : "switch to dark mode";
    }
  };
  applyTheme(storedTheme());
  window.addEventListener("storage", (ev) => { if (ev.key === "theme") applyTheme(storedTheme()); });
  if (new URLSearchParams(location.search).has("embed")) document.documentElement.classList.add("embed");

  const $ = (s) => document.querySelector(s);
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  let index = null;          // index.json

  // ---- Markdown -> HTML: headings (with ids like GitHub's), paragraphs, lists,
  // tables, code blocks, quotes, rules; inline code, bold, italic, links, images.
  // Everything is escaped first: a page can't inject HTML.
  let pageDir = "";          // the folder of the page shown ("documentation"): images are next to it
  function slug(text) {
    return text.toLowerCase().replace(/<[^>]+>/g, "").replace(/[^\w\- ]/g, "").replace(/ /g, "-");
  }
  function inline(text) {
    const codes = [];
    let s = esc(text).replace(/`([^`]+)`/g, (_, c) => `\u0000${codes.push(c) - 1}\u0000`);
    // images: only .svg / .png files of the docs, next to the page (as GitHub shows them)
    s = s.replace(/!\[([^\]]*)\]\(([\w/-]+\.(?:svg|png))\)/g, (_, alt, src) =>
      `<img class="figure" src="${pageDir ? `${pageDir}/` : ""}${src}" alt="${alt}">`);
    // links: only web addresses, other pages and headings (nothing else runs)
    s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, t, href) =>
      /^(https?:|#|[\w./-]+(#[\w-]*)?$)/.test(href) && !/^javascript:/i.test(href) ? `<a href="${href}">${t}</a>` : t)
      .replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>")
      .replace(/(^|[^*\w])\*([^*\s][^*]*?)\*(?!\w)/g, "$1<i>$2</i>")
      .replace(/(^|[^_\w])_([^_\s][^_]*?)_(?!\w)/g, "$1<i>$2</i>");
    return s.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${codes[i]}</code>`);
  }
  function markdown(src) {
    const lines = src.replace(/\r/g, "").split("\n");
    const out = [];
    let i = 0;
    const isBlockStart = (l) => /^(#{1,6} |```|\s*[-*] |\s*\d+\. |> |\||---\s*$)/.test(l);
    const isItem = (l) => /^\s*([-*]|\d+\.) /.test(l);
    while (i < lines.length) {
      const line = lines[i];
      if (!line.trim()) { i++; continue; }
      let m;
      if (line.startsWith("```")) {                                    // code block
        const body = [];
        for (i++; i < lines.length && !lines[i].startsWith("```"); i++) body.push(lines[i]);
        i++;
        out.push(`<pre class="code"><code>${esc(body.join("\n"))}</code></pre>`);
      } else if ((m = /^(#{1,6}) (.*)$/.exec(line))) {                 // heading
        const n = m[1].length;
        out.push(`<h${n} id="${slug(m[2])}">${inline(m[2])}</h${n}>`);
        i++;
      } else if (/^---\s*$/.test(line)) { out.push("<hr>"); i++; }     // rule
      else if (line.startsWith("|")) {                                 // table
        const rows = [];
        for (; i < lines.length && lines[i].startsWith("|"); i++) rows.push(lines[i]);
        const cells = (r) => r.replace(/^\||\|\s*$/g, "").split("|").map((c) => c.trim());
        const head = cells(rows[0]), body = rows.slice(/^\|[\s:|-]+\|?\s*$/.test(rows[1] || "") ? 2 : 1);
        out.push(`<div class="table"><table><thead><tr>${head.map((c) => `<th>${inline(c)}</th>`).join("")}</tr></thead><tbody>${
          body.map((r) => `<tr>${cells(r).map((c) => `<td>${inline(c)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`);
      } else if (line.startsWith("> ")) {                              // quote
        const body = [];
        for (; i < lines.length && lines[i].startsWith(">"); i++) body.push(lines[i].replace(/^> ?/, ""));
        out.push(`<blockquote>${markdown(body.join("\n"))}</blockquote>`);
      } else if (isItem(line)) {                                       // list (items may wrap)
        const ordered = /^\s*\d+\. /.test(line);
        const items = [];
        for (; i < lines.length; i++) {
          const l = lines[i];
          if (isItem(l)) items.push(l.replace(/^\s*([-*]|\d+\.) /, ""));
          else if (l.trim() && /^\s{2,}/.test(l) && items.length) items[items.length - 1] += " " + l.trim();
          else if (!l.trim() && lines[i + 1] && isItem(lines[i + 1])) continue;
          else break;
        }
        const tag = ordered ? "ol" : "ul";
        out.push(`<${tag}>${items.map((t) => `<li>${inline(t)}</li>`).join("")}</${tag}>`);
      } else {                                                         // paragraph
        const body = [];
        for (; i < lines.length && lines[i].trim() && !isBlockStart(lines[i]); i++) body.push(lines[i].trim());
        out.push(`<p>${inline(body.join(" "))}</p>`);
      }
    }
    return out.join("\n");
  }

  // ---- reading the files: over HTTP the files themselves (always current); opened
  // from the disk (file://) browsers don't allow that: docs-bundle.js (docs/build.py) ----
  const bundle = () => window.DOCS_BUNDLE || null;
  async function read(file, asJson) {
    if (location.protocol !== "file:") {
      try {
        const r = await fetch(file);
        if (r.ok) return asJson ? r.json() : r.text();
        if (!bundle()) throw new Error(`${file}: ${r.status} ${r.statusText}`);
      } catch (e) {
        if (!bundle()) throw e;
      }
    }
    const b = bundle();
    if (!b) {
      throw new Error("Opened from the disk, the browser doesn't let this page read the other files. " +
        "Run python3 docs/build.py once (then reload), or serve the folder: python3 -m http.server -d docs");
    }
    if (file === "index.json") return b.index;
    if (!(file in b.pages)) throw new Error(`${file}: not in docs-bundle.js (run python3 docs/build.py again)`);
    return b.pages[file];
  }

  // ---- inside HomeSDN (the Help / Documentation page): references to its pages
  // ("Network → Devices", "Settings → Users", "the VLANs page") become links that
  // open that page of the app. On its own the viewer leaves them as text. ----
  const APP_PAGES = {            // what the docs call a page -> the app's page id
    "Overview": "overview", "History": "history", "Wi-Fi networks": "wifi", "VLANs": "vlans",
    "Devices": "devices", "Channels": "channels", "Roaming": "usteer", "Advanced": "advanced",
    "Apply": "apply", "Firmware": "firmware", "Server": "settings", "Users": "users",
  };
  const GROUP_PAGES = {          // the pages under each group of the navbar
    "Overview": ["Overview", "History"],
    "Network": ["Wi-Fi networks", "VLANs", "Devices", "Channels", "Roaming", "Advanced"],
    "Settings": ["Server", "Users"],
  };
  const SINGLE = { "Apply": "apply", "Firmware": "firmware" };   // a group that is one page
  const app = () => {
    try { return window.parent !== window && typeof window.parent.showTab === "function" ? window.parent : null; }
    catch (e) { return null; }                 // another site framed it: no app
  };
  const pages = Object.keys(APP_PAGES).sort((a, b) => b.length - a.length).map((p) => p.replace(/[-/]/g, "\\$&")).join("|");
  // "Group → Page", "Apply → …" / "Firmware → …", "the Page page"
  const APP_REF = new RegExp(`\\b(Overview|Network|Settings) → (${pages})\\b|\\b(Apply|Firmware) →|\\bthe (${pages}) page\\b`, "g");

  function linkAppPages(root) {
    if (!app()) return;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => (n.parentElement.closest("a, code, pre") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
    });
    const nodes = [];
    const has = new RegExp(APP_REF.source);    // (no "g": a test that doesn't move on)
    for (let n = walker.nextNode(); n; n = walker.nextNode()) if (has.test(n.data)) nodes.push(n);
    for (const node of nodes) {
      const frag = document.createDocumentFragment();
      let last = 0;
      APP_REF.lastIndex = 0;
      for (const m of node.data.matchAll(APP_REF)) {
        let page, text;
        if (m[1]) {                                  // Network → Devices (only a page of that group)
          if (!GROUP_PAGES[m[1]].includes(m[2])) continue;
          page = APP_PAGES[m[2]]; text = m[0];
        } else if (m[3]) {                           // Firmware → ...
          page = SINGLE[m[3]]; text = m[3];
        } else {                                     // the Devices page
          page = APP_PAGES[m[4]]; text = m[0];
        }
        frag.append(node.data.slice(last, m.index));
        const a = document.createElement("a");
        a.href = `/${page}`;
        a.className = "app-link";
        a.dataset.appPage = page;
        a.title = "open this page of HomeSDN";
        a.textContent = text;
        frag.append(a);
        last = m.index + text.length;
      }
      if (last === 0) continue;
      frag.append(node.data.slice(last));
      node.replaceWith(frag);
    }
  }
  document.addEventListener("click", (ev) => {
    const a = ev.target.closest("a.app-link");
    const parent = a && app();
    if (!parent) return;
    ev.preventDefault();
    parent.showTab(a.dataset.appPage);
    parent.scrollTo(0, 0);
  });

  // ---- the pages ----
  const fileName = (file) => file.split("/").pop();
  const pageByFile = (name) => index.pages.find((p) => fileName(p.file) === name);

  function target() {
    const [id, anchor] = decodeURIComponent(location.hash.slice(1)).split("/");
    return { page: index.pages.find((p) => p.id === id) || index.pages[0], anchor: anchor || "" };
  }

  async function show() {
    const { page, anchor } = target();
    document.querySelectorAll("#docs-nav a").forEach((a) => a.classList.toggle("active", a.dataset.id === page.id));
    try {
      pageDir = page.file.includes("/") ? page.file.slice(0, page.file.lastIndexOf("/")) : "";
      $("#docs-page").innerHTML = markdown(await read(page.file, false));
      linkAppPages($("#docs-page"));
    } catch (e) {
      $("#docs-page").innerHTML = `<p class="error">${esc(e.message)}</p>`;
      return;
    }
    document.title = `${page.title} · ${index.title}`;
    const el = anchor && document.getElementById(anchor);
    if (el) el.scrollIntoView(); else window.scrollTo(0, 0);
  }

  // links between pages ("installation.md#upgrading") stay in the viewer
  document.addEventListener("click", (ev) => {
    const a = ev.target.closest("#docs-page a[href]");
    if (!a) return;
    const href = a.getAttribute("href");
    const m = /^(?:\.\/)?([\w-]+\.md)(?:#(.*))?$/.exec(href);
    const page = m && pageByFile(m[1]);
    if (page) {
      ev.preventDefault();
      location.hash = page.id + (m[2] ? `/${m[2]}` : "");
    } else if (href.startsWith("#")) {
      ev.preventDefault();
      const { page: here } = target();
      location.hash = `${here.id}/${href.slice(1)}`;
    } else if (/^https?:/.test(href)) {
      a.target = "_blank"; a.rel = "noopener";
    }
  });
  window.addEventListener("hashchange", show);

  // ---- start (once the page is there): index.json, the sidebar, the page ----
  // (the script itself runs in <head>, so the colours are right before anything is drawn)
  document.addEventListener("DOMContentLoaded", async function () {
    applyTheme(storedTheme());
    $("#theme-toggle").onclick = () => {
      const theme = document.documentElement.dataset.theme === "light" ? "dark" : "light";
      try { localStorage.setItem("theme", theme); } catch (e) { /* just this visit */ }
      applyTheme(theme);
    };
    try {
      index = await read("index.json", true);
    } catch (e) {
      $("#docs-page").innerHTML = `<p class="error">${esc(e.message)}</p>`;
      return;
    }
    $("#docs-title").textContent = index.title;
    // pages with a "section" (e.g. Contributors) are listed under its heading
    let section = "";
    $("#docs-nav").innerHTML = index.pages.map((p) => {
      const head = (p.section || "") !== section ? `<div class="docs-nav-section">${esc(p.section || "")}</div>` : "";
      section = p.section || "";
      return `${head}<a href="#${esc(p.id)}" data-id="${esc(p.id)}">${esc(p.title)}</a>`;
    }).join("");
    show();
  });
})();
