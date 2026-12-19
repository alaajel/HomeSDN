// SPDX-License-Identifier: AGPL-3.0-only
// The page's script: the Overview's tree: the diagram, zoom, pan and dragging; hiding the navbar.

"use strict";

// A diagram, live from /api/status: the Network block in the middle, linked to each AP's
// block around it, each linked to its SSIDs, each linked to the devices on it. A device that
// moves glides over to its new AP (its link follows); one that disconnects fades out, after a
// grace period (during a full reconnect a device is briefly on no AP: it should move, not
// vanish and come back).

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

// hide the navbar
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
