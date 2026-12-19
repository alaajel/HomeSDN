# Contributors

This section is for people working on HomeSDN's code: how it fits together,
the functions of its main modules, and how to add to it. For using HomeSDN,
see the [Contents](README.md) of the user documentation.

How contributions work (the license, keeping your copyright, the file
headers, your name on your commits) is in `CONTRIBUTING.md` at the top of the
repository.

| Page | What's in it |
|---|---|
| [Architecture](architecture.md) | The parts, what starts in which order, the threads, the ways in |
| [Server API](server-api.md) | `server/service.py`: the `Server` class, every method, its permission and its web request |
| [Web interface and API](web-interface.md) | the HTTP API (every `/api/...` request: what it needs, takes and answers; logging in from an app; errors; jobs), how `web-ui/web.py` handles a request, and the page in `web-ui/static/` |
| [Data files](data-files.md) | `server/network/data_format.py`, data versions, `server/upgrade_data.py` |
| [Apply steps](apply-steps.md) | The scripts that configure an AP: the step contract, `runner`, `rollback`, `uci_util`, what needs applying |
| [Core modules](core-modules.md) | `problem` (error and status codes), `auth`, `settings`, `network_config`, `pending`, `changes`, `jobs`, `status`: their functions |

## Setting up

HomeSDN is plain Python 3.11+ with `paramiko` (and `cryptography`, which
`paramiko` already needs), and a page in plain HTML, CSS and JavaScript:
nothing to build or install from a package index.

```sh
git clone <the repository> homesdn && cd homesdn
./start                        # data/ is made on the first start
```

Work against a **copy** of a setup, not your real `data/`: a running HomeSDN
talks to the APs in its `network.json`, and Apply changes them. Copy the
repository somewhere, put a test `data/` next to `server/`, and start it on
another port: `./start --ip4 127.0.0.1:18080`. Addresses from the
documentation ranges (`192.0.2.0/24`) never reach a real AP.

## Before you send a change

There is no test suite yet. At least:

```sh
python3 -m compileall -q server web-ui          # every Python file parses
for f in web-ui/static/js/*.js; do node --check "$f"; done   # the page's script parses
python3 server/upgrade_data.py --check          # data/ matches the formats
```

Then click through what you changed in the copy, also as a user without the
permission it needs, and at a phone's width.

- **Text for users** (messages, the page, the docs): plain words, for someone
  who isn't a network engineer; say what's wrong and what to do.
- **Docs**: keep them in step with the code. A change that users see goes into
  the [User manual](user-manual.md); a new function or rule here.
- **Secrets**: never put real passwords, keys, addresses or names in code,
  examples or commits.
