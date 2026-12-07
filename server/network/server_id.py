# SPDX-License-Identifier: AGPL-3.0-only

"""This HomeSDN server's id: a random UUID, made once and kept in
data/settings.json ("server_id"; not editable in the GUI, kept by Reset to
defaults, carried by backups).

Images built here announce it (discovery: server/config/uci-defaults/discovery.sh),
so APs of another HomeSDN on the same network are told apart. It's a label,
not a secret and not the security check (logging in to the AP with the
server's SSH key is).

Used by the server and by the firmware tools (also without the server
running), so it reads and writes settings.json itself.
"""
import json
import os
import re
import threading
import uuid
from pathlib import Path

SETTINGS_PATH = Path(__file__).resolve().parents[2] / "data" / "settings.json"   # server/network/ -> the repo
KEY = "server_id"
UUID_RE = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
_lock = threading.Lock()


def get():
    """The id; made (and saved in settings.json) the first time.
    Raises ValueError when settings.json has one that isn't a UUID."""
    with _lock:
        try:
            conf = json.loads(SETTINGS_PATH.read_text())
        except FileNotFoundError:
            conf = {}
        except ValueError as e:
            raise ValueError(f"settings.json is not valid JSON: {e}") from None
        if not isinstance(conf, dict):
            raise ValueError("settings.json must be a JSON object")
        sid = conf.get(KEY)
        if sid is not None:
            if not isinstance(sid, str) or not UUID_RE.fullmatch(sid):
                raise ValueError(f"settings.json: {KEY} {sid!r} is not a UUID (it's made by the server: "
                                 "restore it, or remove it to make a new one and rebuild the images)")
            return sid
        sid = str(uuid.uuid4())
        conf[KEY] = sid
        SETTINGS_PATH.parent.mkdir(parents=True, exist_ok=True)
        tmp = SETTINGS_PATH.with_suffix(".tmp")
        with open(tmp, "w") as f:
            json.dump(conf, f, indent=4)
            f.write("\n")
        os.replace(tmp, SETTINGS_PATH)
        return sid


def is_this_server(announced):
    """Is the id an AP announces this server's?"""
    try:
        return bool(announced) and announced == get()
    except ValueError:
        return False
