# SPDX-License-Identifier: AGPL-3.0-only

"""Where the firmware inputs and outputs are (worked out from this file's
place, so the scripts can be run from anywhere)."""
import sys
from pathlib import Path

FIRMWARE_DIR = Path(__file__).resolve().parent
SERVER_DIR = FIRMWARE_DIR.parent                   # server/
REPO = SERVER_DIR.parent
CONFIG_DIR = SERVER_DIR / "config"                 # inputs: run on the router, packages
UCI_DEFAULTS_DIR = CONFIG_DIR / "uci-defaults"
SSH_KEYS_DIR = REPO / "data" / "ssh" / "public-keys"   # public keys put on the APs (not in git)
DEFAULT_PACKAGES_FILE = CONFIG_DIR / "os-packages" / "build-packages-AP.json"   # shipped default
CUSTOM_PACKAGES_FILE = REPO / "data" / "build-packages-AP.json"               # edited in the GUI


def packages_file():
    """The package list in use: the edited one if there is one, else the default."""
    return CUSTOM_PACKAGES_FILE if CUSTOM_PACKAGES_FILE.exists() else DEFAULT_PACKAGES_FILE
IMAGES_DIR = REPO / "data" / "images"              # built images (not in git)
NETWORK_DIR = SERVER_DIR / "network"

# the network/ modules (ssh, network.json) are used too
if str(NETWORK_DIR) not in sys.path:
    sys.path.insert(0, str(NETWORK_DIR))
