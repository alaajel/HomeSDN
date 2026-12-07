# SPDX-License-Identifier: AGPL-3.0-only

"""Locations, and makes the network/ scripts importable (they are used as-is)."""
import sys
from pathlib import Path

SERVER_DIR = Path(__file__).resolve().parent
REPO = SERVER_DIR.parent
DOCS_DIR = REPO / "docs"                    # the documentation site (index.json, the viewer, documentation/*.md)
WEB_UI_DIR = REPO / "web-ui"                # the web interface (web-ui/web.py): server.py starts it
NETWORK_DIR = SERVER_DIR / "network"       # the AP scripts (used as they are)
CONFIG_DIR = SERVER_DIR / "config"          # what runs on the routers (first boot), package lists
DATA_DIR = REPO / "data"                    # network.json, history.db, users.json
CONFIG_PATH = DATA_DIR / "network.json"

FIRMWARE_DIR = SERVER_DIR / "firmware"      # image builds and flashing

for d in (NETWORK_DIR, FIRMWARE_DIR, WEB_UI_DIR):
    if str(d) not in sys.path:
        sys.path.insert(0, str(d))
