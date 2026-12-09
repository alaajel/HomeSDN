# Contributing

Thanks for helping! This is how contributions work here.

## Working on the code

The **Contributors** section of the documentation (`docs/contributors/`, also
under Help / Documentation in the web UI) describes how the code fits
together: the architecture, the server's API (`server/service.py`), the web
interface, the data files and their versions, the Apply steps and the core
modules, and what to check before sending a change. Start with
[`docs/contributors/overview.md`](docs/contributors/overview.md).

## AI agents and the commit hooks

AI coding agents follow [`.agents/rules.md`](.agents/rules.md) (`AGENTS.md`,
`.claude/CLAUDE.md` and `.github/copilot-instructions.md` point to it). Two git
hooks in `.agents/hooks/` check some of those rules on every commit; turn them
on once per clone:

```sh
git config core.hooksPath .agents/hooks
```

## License

The project is licensed under the **GNU Affero General Public License,
version 3 only** (AGPL-3.0-only): not "or any later version", so a future
version doesn't apply unless all copyright holders agree. The full text is in
[`LICENSE`](LICENSE). By contributing you agree that your contribution is
released under that license.

The AGPL is the GPL plus one rule for software used over a network (section
13): if you run a **modified** version of the GUI server for other people,
you must offer them its source code.

## You keep your copyright

There is **no CLA** and **no copyright assignment**. Everyone keeps the
copyright to the code they write; the project is the work of all its
contributors together.

## File headers

Every source file starts with one line: its license, as an
[SPDX](https://spdx.org/licenses/AGPL-3.0-only.html) identifier. The full
license text is only in `LICENSE`, not in each file.

```sh
#!/bin/sh                                       # (scripts: after the #! line)
# SPDX-License-Identifier: AGPL-3.0-only
```

Use the comment style of the language:

| Files                          | Header                                                    |
|--------------------------------|-----------------------------------------------------------|
| Python, shell                  | `# SPDX-License-Identifier: AGPL-3.0-only`             |
| JavaScript                     | `// SPDX-License-Identifier: AGPL-3.0-only`            |
| CSS                            | `/* SPDX-License-Identifier: AGPL-3.0-only */`         |
| HTML (after `<!doctype html>`) | `<!-- SPDX-License-Identifier: AGPL-3.0-only -->`      |

Config files in JSON (like `server/config/os-packages/*.json`) have no license line:
JSON has no comments, and they are settings rather than code.

There are **no `Copyright` lines in the files**. Who wrote what is recorded
in [`AUTHORS`](AUTHORS) (add yourself, with your email) and in the
git history, where every commit has its author (name and email) and date. That is
also the record of changes the license asks for in modified files. You hold the
copyright to your contributions all the same: a notice isn't needed for that.

## Your name on your commits

Who wrote what is recorded by git itself: every commit carries its author's
name and email. Set yours before your first commit, so your contributions
are credited to you:

```sh
git config --global user.name  "Jane Doe"
git config --global user.email "jane@example.com"
```

Use a real name and an email you can be reached at. Nothing else is needed.

## Your data stays out

`data/` (network.json with the wifi passwords, users, history, settings)
is never committed; it is in `.gitignore`. Don't add real passwords, keys or
addresses to code or commits. The defaults in `server/network/defaults.py` and
`server/settings.py` are examples only.
