# Rules for AI agents working on HomeSDN

These apply to every AI coding agent (Claude, Codex / ChatGPT, Copilot, Cursor,
Gemini, ...) and are good practice for people too. This is the only copy:
`AGENTS.md`, `.claude/CLAUDE.md` and `.github/copilot-instructions.md` only
point here. Read all of it before changing or committing anything.

## 1. Read the code, and make sense of it, before changing it

- **Read every file you change, in full**, and the code around it: what calls
  it and what it calls (search the repo for the names). Don't change code you
  haven't read, and don't guess how something works when you can read it.
- **Know how it fits together.** The Contributors docs describe it:
  `docs/contributors/overview.md` first, then `architecture.md`,
  `data-files.md`, `apply-steps.md`, `core-modules.md`, `server-api.md`,
  `web-interface.md`.
- **Follow a value end to end.** A setting goes: `data/network.json` →
  its checks (`server/network_config.py`, `server/network/vlans.py`) → the
  server's API (`server/service.py`, reached through `web-ui/web.py`) → the Apply
  steps (`server/network/*.py`) → the APs (uci); and the page
  (`web-ui/static/js/`, one file per page) edits it through the API. Know every stop before
  changing one.
- **One change usually touches several places.** The page repeats the server's
  checks (keep both the same); an Apply step's inputs are fingerprinted in
  `server/changes.py` (`step_inputs`); the docs describe what users see;
  `python3 docs/build.py` rebuilds the docs bundle after editing `docs/`.
- **Check, don't assume.** Try a change on a copy (a scratch copy of `data/`,
  an OpenWrt container, the page in a browser) before calling it done. Say
  plainly what was tested and what wasn't (e.g. "not tried on a real AP").
  When the code and the docs disagree, find out which is right.

## 2. Any change to data gets a new data version and a converter

`data/` is the user's: their network, users, history, settings. Every file in
it has a **data version** (`server/network/data_format.py`), and a HomeSDN
only reads the versions it knows. So:

- **The rule: any change that changes the JSON of a file in `data/` is a new
  data version.** No exceptions and no "too small to count": if a file written
  by the new code can differ from one written by the old code (or the same
  JSON now means something else), its version goes up and it gets a converter.
  For example:
  - adding a field (also an optional one, also one that's empty at first);
  - removing a field;
  - renaming a field, or moving it somewhere else in the file;
  - changing a field: its type (text to number, a value to a list, ...), the
    values it may have, its unit, or what it means (also when the stored value
    looks the same, e.g. which Apply step a fingerprint in `applied.json`
    covers).

  An older HomeSDN must refuse a newer file, never read it wrong. When in
  doubt, it's a new version.
- **The steps** (`docs/contributors/data-files.md`, "Changing a format"):
  1. Raise the version in `data_format.py`, with a note of what changed.
  2. Change the readers and writers.
  3. Add the converter from the old version to `CONVERTERS` in
     `server/upgrade_data.py`: forward only, and never removed (someone may
     upgrade from a very old version, through every step). A converter that
     needs a file next to it (as `applied.json`'s needs `network.json`) is
     marked `_wants_path`.
  4. Files that hold another file's format change with it:
     `network.pending.json` holds copies of `network.json`.
  5. Keep the defaults (`server/network/defaults.py`, `server/settings.py`),
     the type checks (`SHAPE` in `server/network_config.py`) and the checks
     on both the server and the page in step.
  6. Try it on a copy: `python3 server/upgrade_data.py --data <copy of data/>`,
     and check the converted file is otherwise unchanged.
  7. Document it: the version table and history in
     `docs/contributors/data-files.md`, and `docs/documentation/configuration.md`.
- **Changing what an Apply step reads** (`changes.step_inputs`) changes the
  fingerprints in `applied.json`: convert it, or every AP looks changed.
- **Never edit or commit `data/`**, and never open its files directly (always
  through `data_format`). Don't put real network names, MACs, addresses or
  passwords in code, tests or commits.
- Examples from the history: `network.json` 2 (`firewall-forwardings`) and 3
  (`owe-transition`); `applied.json` 2 (the firewall became its own step).

## 3. OpenWrt versions

The OpenWrt HomeSDN is built for is `openwrt_min` in `server/project.toml`
(with `openwrt_min_why`): the oldest the APs may run and images are built for,
which is what the newest feature used needs. A feature that needs a newer
OpenWrt raises it. SNAPSHOT (an unstable release) isn't supported.

## 4. The page: how it looks and behaves

Every page of the web interface (`web-ui/static/`) is built the same way; a new
page, or a change to one, keeps to it. Devices, VLANs, Roaming, Channels,
Settings, Wi-Fi, Firewall and Import are the examples to copy.

- **The top of a page**: a header (`.toolbar.dev-section-head`) with the page's
  `<h2>` and its actions on the right (`.right`); one short line under it
  (`.dev-section-note`); the details in a closed `<details class="how">`, "How …
  works", as a short list. No paragraphs of explanation above a table.
- **Tables fit a 1000 px window** (no sideways scrolling). Put fields that
  belong together in one cell, stacked and labelled (network and gateway; SSID
  and name; on / usteer / isolated), rather than adding columns. On a phone
  they're cards (`table.stack`): don't take their left padding away with a
  rule outside a media query (the labels go there).
- **Settings in cards**: groups as `.steer-card`s in `.steer-groups` (columns,
  each card under the one before it, no gaps), one line per setting with its
  box on the right; long boxes (addresses, URLs) under their name. A setting
  that belongs to another one is indented, and greyed while that one is off.
  What's used now and then (a planner, global settings) goes under the list.
- **Defaults**: show a value's default only when the value differs, plainly
  (muted "default: x" with ↺ to put it back). No highlight, outline or count
  of what's changed: it reads as "not saved" or "not applied".
- **Nothing changes by itself**: a choice that would change another value
  (making a VLAN untagged where another one is) asks first and says what else
  changes. What could cut the server off an AP is locked (🔒) on the page and
  refused by the server too.
- **Updates don't get in the way**: a refresh (status every second, discovery
  every 5 s, ...) never replaces a box someone is typing in, or a button about
  to be clicked; update the rest in place, or wait while it has the focus. A
  box losing the focus doesn't redraw its table either (the click that made it
  lose it would be lost).
- **No work while nothing changes**: no animation and no rewriting of the page
  on a timer when the data is the same (the Overview's tree).
- **The same words on every page** for the same thing, plain ones; help text
  says what the code does (read it: don't guess).
- **Check it in a browser** at 1300, 1000 and 390 px wide, with realistic data
  (several APs, clients, networks, an AP offline), and how it reads next to the
  other pages. The user manual describes what users see.

## 5. Commits

- **Commit only when asked**, and **push only when asked**.
- **New commits only**: no amend, rebase, force push, new branches or merges
  unless asked. Ask before anything that rewrites history.
- **One commit per change**; split unrelated work.
- The author stays the human; commits are GPG-signed as their git is set up.
- A commit made by an AI agent ends with **exactly one** attribution line,
  `Co-Authored-By: <model name> <noreply@...>`, and **nothing after it**: no
  session or tool links (no `Claude-Session:`, no "Generated with"), no blank
  line. Pipe the message through `git stripspace` (the hook in
  `.agents/hooks/` rejects the rest).
- Never commit `data/`, `.claude/settings.local.json`, keys or other secrets.
- New source files start with the SPDX line (`CONTRIBUTING.md`).
