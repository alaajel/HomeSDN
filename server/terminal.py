# SPDX-License-Identifier: AGPL-3.0-only

"""Terminals: a shell on an AP, in the page (Devices > Terminal).

Each terminal is its own SSH connection to the AP (not the shared one the
status monitor uses, so a terminal and the status never cut each other off)
with a pseudo-terminal and a shell (root's, like `ssh root@ap`). What the
shell prints is kept in a buffer, counted in bytes from the start; the page
asks for what came after the count it has (read(): waits up to WAIT_S for
something new, so a request is answered as soon as there is), and sends
what is typed (write()) and its size (resize()).

A terminal is its opener's: anyone else is told there is none. One the page
stopped asking about (the tab was closed, the computer slept) is closed
after IDLE_S. Only for admins (server/service.py checks).
"""
import base64
import secrets
import threading
import time

from problem import Problem

WAIT_S = 20                 # a read waits this long for something new
IDLE_S = 60                 # not read for this long: closed (the page reads all the time)
KEEP = 1 << 20              # bytes of output kept for a read that's behind (older ones are dropped)
SEND_MAX = 256 * 1024       # bytes in one answer at most
INPUT_MAX = 64 * 1024       # characters in one write (a paste) at most
PER_USER = 4                # terminals open at once, per user
TOTAL = 16                  # ... and in all
TERM = "xterm-256color"     # what the page's terminal (xterm.js) is


class NoTerminal(LookupError):
    """No such terminal (or it isn't this user's): 404 on the web."""


def _size(cols, rows):
    try:
        cols, rows = int(cols or 80), int(rows or 24)
    except (TypeError, ValueError):
        raise Problem("terminal_size_invalid", "the terminal's size isn't a number") from None
    if not (2 <= cols <= 1000 and 2 <= rows <= 1000):
        raise Problem("terminal_size_invalid", f"the terminal's size {cols}x{rows} is out of range", cols=cols, rows=rows)
    return cols, rows


class Terminal:
    def __init__(self, user, name, host, client, channel):
        self.id = secrets.token_urlsafe(12)
        self.user, self.name, self.host = user, name, host
        self.client, self.channel = client, channel
        self.opened = self.seen = time.time()
        self.buf = bytearray()      # the output kept: bytes start .. end
        self.start = 0
        self.closed = False
        self.exit_status = None
        self.cond = threading.Condition()
        threading.Thread(target=self._read, name=f"terminal {name}", daemon=True).start()

    @property
    def end(self):
        return self.start + len(self.buf)

    def _read(self):
        """What the shell prints, into the buffer, until it ends."""
        try:
            while True:
                data = self.channel.recv(32768)
                if not data:
                    break
                with self.cond:
                    self.buf += data
                    if len(self.buf) > KEEP:
                        drop = len(self.buf) - KEEP
                        del self.buf[:drop]
                        self.start += drop
                    self.cond.notify_all()
        except Exception:
            pass                                     # the connection dropped
        if self.channel.exit_status_ready():
            self.exit_status = self.channel.recv_exit_status()
        self.close()

    def read(self, offset, wait=WAIT_S):
        """{"data": base64 of the output after offset, "offset": where it ends,
        "closed", "exit_status"}; waits up to wait seconds for something."""
        self.seen = time.time()
        deadline = time.monotonic() + wait
        with self.cond:
            offset = max(offset, self.start)             # what's older is gone
            while self.end <= offset and not self.closed:
                left = deadline - time.monotonic()
                if left <= 0:
                    break
                self.cond.wait(left)
            offset = min(max(offset, self.start), self.end)
            chunk = bytes(self.buf[offset - self.start:offset - self.start + SEND_MAX])
            self.seen = time.time()
            return {"data": base64.b64encode(chunk).decode(), "offset": offset + len(chunk),
                    "closed": self.closed and offset + len(chunk) >= self.end, "exit_status": self.exit_status}

    def write(self, data):
        self.seen = time.time()
        if self.closed:
            return
        try:
            self.channel.sendall(data)
        except Exception:
            self.close()

    def resize(self, cols, rows):
        self.seen = time.time()
        if not self.closed:
            try:
                self.channel.resize_pty(width=cols, height=rows)
            except Exception:
                pass

    def close(self):
        with self.cond:
            if self.closed:
                return
            self.closed = True
            self.cond.notify_all()
        for part in (self.channel, self.client):
            try:
                part.close()
            except Exception:
                pass
        print(f"terminal on {self.name} ({self.host}) closed, {_who(self.user)}, "
              f"after {int(time.time() - self.opened)} s", flush=True)


def _who(user):
    return user or "local user"


class Terminals:
    """The open terminals. connect(host): a new SSH connection to an AP
    (paramiko.SSHClient, the caller's to close)."""

    def __init__(self, connect):
        self._connect = connect
        self._open = {}                 # id -> Terminal
        self._lock = threading.Lock()
        threading.Thread(target=self._reaper, name="terminal reaper", daemon=True).start()

    def _reaper(self):
        """Close and forget the terminals nobody has read for IDLE_S (a closed
        one stays that long too, so the page's last read hears it ended)."""
        while True:
            time.sleep(10)
            now = time.time()
            with self._lock:
                gone = [t for t in self._open.values() if now - t.seen > IDLE_S]
                for t in gone:
                    del self._open[t.id]
            for t in gone:
                t.close()

    def get(self, user, term_id):
        t = self._open.get(term_id)
        if not t or t.user != user:
            raise NoTerminal(f"no terminal {term_id!r}")
        return t

    def open(self, user, name, host, cols=80, rows=24):
        cols, rows = _size(cols, rows)
        with self._lock:
            live = [t for t in self._open.values() if not t.closed]
            if sum(t.user == user for t in live) >= PER_USER:
                raise Problem("terminal_limit", f"you have {PER_USER} terminals open already: close one first",
                              max=PER_USER)
            if len(live) >= TOTAL:
                raise Problem("terminal_limit_all", f"{TOTAL} terminals are open already: close one first", max=TOTAL)
        client = self._connect(host)              # raises when the AP can't be reached
        try:
            transport = client.get_transport()
            transport.set_keepalive(30)           # notice an AP that went away
            channel = transport.open_session()
            channel.get_pty(term=TERM, width=cols, height=rows)
            channel.invoke_shell()
        except Exception:
            client.close()
            raise
        t = Terminal(user, name, host, client, channel)
        with self._lock:
            self._open[t.id] = t
        print(f"terminal on {name} ({host}) opened by {_who(user)}", flush=True)
        return t

    def read(self, user, term_id, offset):
        try:
            offset = max(0, int(offset or 0))
        except (TypeError, ValueError):
            raise Problem("number_invalid", f"offset: not a number: {offset!r}", name="offset", value=offset) from None
        return self.get(user, term_id).read(offset)

    def write(self, user, term_id, data, binary=False):
        """What's typed (text), or with binary, bytes as characters 0-255
        (xterm.js's onBinary: some mouse reports)."""
        if not isinstance(data, str):
            raise Problem("terminal_input_invalid", "what's typed must be text")
        if len(data) > INPUT_MAX:
            raise Problem("terminal_input_too_long", f"too much at once (at most {INPUT_MAX} characters)",
                          max=INPUT_MAX)
        raw = data.encode("latin-1", "replace") if binary else data.encode("utf-8", "replace")
        self.get(user, term_id).write(raw)

    def resize(self, user, term_id, cols, rows):
        self.get(user, term_id).resize(*_size(cols, rows))

    def close(self, user, term_id):
        t = self.get(user, term_id)
        with self._lock:
            self._open.pop(t.id, None)
        t.close()

    def close_all(self):
        with self._lock:
            open_, self._open = list(self._open.values()), {}
        for t in open_:
            t.close()
