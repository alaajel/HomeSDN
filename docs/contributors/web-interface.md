# Web interface

Two parts: `web-ui/web.py`, the HTTP side, and `web-ui/static/`, the page.
Neither has logic of its own: the server decides ([Server API](server-api.md)).

## web-ui/web.py

Python's own `http.server` (a `ThreadingHTTPServer`, one thread per request),
no framework. `server/server.py` calls, in order:

| Function | Does |
|---|---|
| `bind(listen)` | opens the listening sockets (from settings `listen`, or `--ip4` / `--ip6`); fails early on a bad or busy address |
| `init(api)` | gives the handler the `Server` object |
| `serve(servers)` | answers requests until the process ends |
| `parse_listen(value, v6, default_port)`, `addresses(listen)` | the listen addresses, checked |
| `_check_listen(listen)` | handed to `save_settings()`, so new addresses are checked the same way before they're saved |

### A request

`Handler` answers every request:

1. `do_GET` / `do_POST` / `do_PUT` / `do_DELETE` hand it to `_guard`, which turns
   the server's exceptions into HTTP statuses
   ([Server API > Conventions](server-api.md#conventions)) and anything else
   into a 500 with the error.
2. A changing request (POST, PUT, DELETE) goes through `_changing` first: it's
   refused when it comes from another site (`_same_origin`: the browser's
   `Origin` must be this server's `Host`), and needs a login except for login,
   setup and logout.
3. `_user()` finds who is asking: the session token from the cookie, given to
   `Server.user_of()`. Not logged in: `_deny` answers 401 for `/api/...`, or
   sends a page to the login (or setup) page.
4. `_do_get`, `_post`, `_put`, `_delete` call the `Server` method for the path
   and send its answer as JSON (`_send`, `_ok`).

| Helper | Does |
|---|---|
| `_send(code, body, ctype, headers)` | an answer; a dict becomes JSON; never cached (`Cache-Control: no-store`) |
| `_ok(**extra)` | `{"ok": true, ...}` |
| `_send_file(path, name, ctype)` | a file, as a download when `name` is given |
| `_static(rel)` | a file of `web-ui/static/` (nothing outside it) |
| `_obj()`, `_body()` | the JSON body (an object / anything), at most 10 MB |
| `_upload()` | a file sent as the body (an import), streamed to a temporary file |
| `_query()` | `q("name")`: a value from the query string |
| `_token()`, `_user()` | the session token from the cookie, and its user |
| `_agent()` | the User-Agent of the browser or app, given at login for the sessions list |
| `_client()` | the client's address; behind a trusted reverse proxy (settings `login.trusted_proxies`) the last `X-Forwarded-For` entry |
| `_session_cookie(token, max_age)`, `_send_session(token)` | the login cookie (below) |

### Addresses

- `/` and each page's name (`/overview`, `/wifi`, ... in `TABS`): the page,
  `index.html`. The page shows the right tab from the address.
- `/static/...`: the page's files. `/docs/...`: this documentation.
- `/api/...`: the server's methods, listed with each method in
  [Server API](server-api.md#the-methods).
- Without a login only `PUBLIC_GET` (the login and setup pages, their files,
  `/license`, `/api/project`), `/api/me` (it says there's no login) and
  `/docs/...` answer.

### The login cookie

The server makes the session (`Server.login()` returns a random token, and
keeps only its hash). `_send_session` puts the token in the cookie
`owrt_session`: `HttpOnly` (scripts can't read it), `SameSite=Strict` (other
sites' requests don't carry it), `Path=/`, and a `Max-Age` of the longest a
session lasts. On each request the token goes back to the server
(`user_of()`), which checks it.

### Using the API from an app

An app or script uses the API exactly as the page does; there are no API keys
or other ways to log in:

1. `POST /api/login` with `{"username": "...", "password": "..."}`: the answer
   sets the session cookie (`owrt_session`).
2. Send that cookie with every request. Reads are `GET`; changes are `POST`,
   `PUT` or `DELETE` with a JSON body.
3. `POST /api/logout` when done (or let the session end on its own).

```sh
B=http://127.0.0.1:8080
curl -s -c cookies -H "Content-Type: application/json" -X POST $B/api/login \
     -d '{"username":"admin","password":"..."}'
curl -s -b cookies $B/api/status
```

It's a session like a browser's: it shows in the user's Profile (named after
the app's User-Agent), lasts as long as the session settings allow, and can be
ended there. It has exactly the user's permissions. A changing request with an
`Origin` header from another site is refused; an app that sends none is fine.
The addresses and answers aren't versioned yet: they change with the page.

Every request, with what it takes and answers: [HTTP API](http-api.md).

## web-ui/static/

| File | Is |
|---|---|
| `index.html` | the page: the navbar and one `<section id="tab-...">` per page |
| `app.js` | everything the page does |
| `style.css` | the look, light and dark, and the phone layout |
| `theme.js` | the light / dark switch, run before the page is drawn |
| `login.html`, `login.js`, `setup.html`, `setup.js` | the login and first-run pages |

No framework and no build step: edit, reload.

### app.js

The page loads `network.json` once (`saved`) and edits a copy (`draft`); **Save**
sends `draft`, **Discard** copies `saved` back. The status and the history are
read again every few seconds.

| Function or value | Does |
|---|---|
| `$(selector)` | `document.querySelector` |
| `api(method, url, body)` | a request to the server; returns the JSON answer, or throws an `Error` with the server's message (a missing login goes to the login page) |
| `toast(message, bad)` | a short message at the top; `bad`: an error |
| `esc(text)` | text made safe to put into HTML: use it for everything that comes from the server or the user |
| `me`, `can(perm)` | who is logged in, and whether they have a permission (only to show or hide things: the server checks again) |
| `saved`, `draft` | `network.json` as saved, and as being edited |
| `updateDirty()` | shows the save bar when `draft` differs from `saved` |
| `renderAll()` | draws every page from `draft` again |
| `showTab(name)` | opens a page (and puts its name in the address) |
| `options(list, value)`, `withCurrent(list, value)` | a `<select>`'s options; a value that isn't in the list is shown as it is, not replaced |

Each page has its `render...()` function (`renderWifi`, `renderVlans`,
`renderDevices`, ...) and an input handler on its table that changes `draft`
and calls `updateDirty()`. A problem the server would refuse is shown before
saving (outlined in red, explained above the table), with the same rules as
the server.

### Writing for the page

- Everything from the server or the user goes through `esc()` before it's
  put into HTML.
- Hide what a user may not do (`can()`), but don't rely on it: the server
  refuses it anyway.
- Say errors in plain words with `toast(message, true)`; the server's
  messages are already written for the user.
- Check the page at a phone's width (390 px): the tables turn into cards there
  (`table.stack`, `data-label` on each cell).
