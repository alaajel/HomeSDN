// SPDX-License-Identifier: AGPL-3.0-only
// The page's script: the terminal: a shell on an AP (Devices > Terminal).

"use strict";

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
