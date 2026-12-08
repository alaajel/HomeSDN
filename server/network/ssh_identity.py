# SPDX-License-Identifier: AGPL-3.0-only

"""The server's own SSH key: data/ssh/id_ed25519 (+ .pub).

Created when missing, as Ed25519: the most secure key type OpenWrt's SSH
server (dropbear) accepts. All connections to the APs log in with it, and
only with it (not the PC's own keys). It is in every image's first-boot
script, and the GUI adds it to any AP that is missing it (install_on()).
With settings.json ssh.use_system_keys the PC's keys are tried too.
"""
import os
from pathlib import Path

import paramiko
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from data_format import SETTINGS

SSH_DIR = Path(__file__).resolve().parents[2] / "data" / "ssh"   # server/network/ -> the repo
KEY_PATH = SSH_DIR / "id_ed25519"
PUB_PATH = SSH_DIR / "id_ed25519.pub"
COMMENT = "homesdn-management-server"   # only used when the key is first made
AUTHORIZED_KEYS = "/etc/dropbear/authorized_keys"


def ensure_key(log=print):
    """Create the key pair if it doesn't exist. Returns True if it was created."""
    if KEY_PATH.exists() and PUB_PATH.exists():
        return False
    SSH_DIR.mkdir(mode=0o700, parents=True, exist_ok=True)
    key = Ed25519PrivateKey.generate()
    private = key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.OpenSSH,
                                serialization.NoEncryption())
    public = key.public_key().public_bytes(serialization.Encoding.OpenSSH, serialization.PublicFormat.OpenSSH)
    fd = os.open(KEY_PATH, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)   # only you can read it
    with os.fdopen(fd, "wb") as f:
        f.write(private)
    PUB_PATH.write_text(f"{public.decode()} {COMMENT}\n")
    log(f"created the server's SSH key {KEY_PATH} ({fingerprint()})")
    return True


def use_system_keys():
    """settings.json ssh.use_system_keys: also log in with the PC's own keys
    (SSH agent, ~/.ssh) after the server's key. Read on every connection, so
    a change in the Settings tab takes effect right away."""
    try:
        conf = SETTINGS.read(SSH_DIR.parent / "settings.json")
        return conf.get("ssh", {}).get("use_system_keys") is True
    except (OSError, ValueError, AttributeError):
        return False


def private_key():
    """The key for paramiko, or None when there is none."""
    try:
        return paramiko.Ed25519Key.from_private_key_file(str(KEY_PATH))
    except (OSError, paramiko.SSHException):
        return None


def public_line():
    try:
        return PUB_PATH.read_text().strip()
    except OSError:
        return None


def fingerprint():
    k = private_key()
    if not k:
        return None
    import base64
    import hashlib
    return "SHA256:" + base64.b64encode(hashlib.sha256(k.asbytes()).digest()).decode().rstrip("=")


def install_on(ssh):
    """Add the server's public key to an AP's authorized_keys (if missing).
    Returns True if it was added."""
    line = public_line()
    if not line:
        raise RuntimeError("the server has no SSH key yet")
    blob = line.split()[1]
    cmd = (f"touch {AUTHORIZED_KEYS}; chmod 600 {AUTHORIZED_KEYS}; "
           f"grep -q '{blob}' {AUTHORIZED_KEYS} && echo present || "
           f"{{ echo '{line}' >> {AUTHORIZED_KEYS} && echo added; }}")
    _, out, _ = ssh.exec_command(cmd, timeout=30)
    result = out.read().decode().strip()
    out.channel.recv_exit_status()
    if result not in ("present", "added"):
        raise RuntimeError(f"could not update {AUTHORIZED_KEYS}: {result or 'no answer'}")
    return result == "added"
