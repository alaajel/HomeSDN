# SPDX-License-Identifier: AGPL-3.0-only

"""The SSH public keys put on the APs (data/ssh/public-keys/*.pub).

They go into each image's first-boot script (root login is by key only), so
they apply to APs flashed afterwards; APs already running keep their keys.
"""
import base64
import hashlib
import re
import struct

import fw_paths

KEY_TYPES = ("ssh-ed25519", "ssh-rsa", "ecdsa-sha2-nistp256", "ecdsa-sha2-nistp384", "ecdsa-sha2-nistp521",
             "sk-ssh-ed25519@openssh.com", "sk-ecdsa-sha2-nistp256@openssh.com")
NAME_RE = re.compile(r"[A-Za-z0-9_.-]{1,64}")


class KeyError_(ValueError):
    pass


def parse(line):
    """'ssh-ed25519 AAAA... comment' -> {"type", "comment", "fingerprint", "line"}; ValueError if it isn't one."""
    parts = line.strip().split(None, 2)
    if len(parts) < 2 or parts[0] not in KEY_TYPES:
        raise KeyError_(f"not an SSH public key (it must start with one of: {', '.join(KEY_TYPES[:3])}, ...)")
    try:
        blob = base64.b64decode(parts[1], validate=True)
        n = struct.unpack(">I", blob[:4])[0]
        inner = blob[4:4 + n].decode()
    except (ValueError, struct.error, UnicodeDecodeError):
        raise KeyError_("the key data is damaged (not valid base64 / key format)") from None
    if inner != parts[0]:
        raise KeyError_(f"the key data is a {inner} key but the line says {parts[0]}")
    fp = base64.b64encode(hashlib.sha256(blob).digest()).decode().rstrip("=")
    return {"type": parts[0], "comment": parts[2] if len(parts) > 2 else "",
            "fingerprint": f"SHA256:{fp}", "line": f"{parts[0]} {parts[1]}" + (f" {parts[2]}" if len(parts) > 2 else "")}


def list_keys():
    """[{"file", "type", "comment", "fingerprint"}] (bad lines show as errors)."""
    d = fw_paths.SSH_KEYS_DIR
    out = []
    for f in sorted(d.glob("*.pub")) if d.is_dir() else []:
        for line in f.read_text().splitlines():
            if not line.strip() or line.lstrip().startswith("#"):
                continue
            try:
                k = parse(line)
                out.append({"file": f.name, "type": k["type"], "comment": k["comment"], "fingerprint": k["fingerprint"]})
            except ValueError as e:
                out.append({"file": f.name, "error": str(e)})
    return out


def add_key(name, text):
    """Save a public key as data/ssh/public-keys/<name>.pub. Returns the file name."""
    name = str(name or "").strip()
    if name.endswith(".pub"):
        name = name[:-4]
    if not NAME_RE.fullmatch(name):
        raise KeyError_("name: letters, digits, . _ - (up to 64), e.g. laptop-mohammed")
    text = str(text or "").strip()
    if "PRIVATE KEY" in text:
        raise KeyError_("that is a PRIVATE key: paste the public one (the .pub file), and keep the private key secret")
    lines = [l for l in text.splitlines() if l.strip()]
    if len(lines) != 1:
        raise KeyError_("paste exactly one public key (one line)")
    key = parse(lines[0])
    existing = {k["fingerprint"]: k["file"] for k in list_keys() if "fingerprint" in k}
    if key["fingerprint"] in existing:
        raise KeyError_(f"this key is already configured ({existing[key['fingerprint']]})")
    path = fw_paths.SSH_KEYS_DIR / f"{name}.pub"
    if path.exists():
        raise KeyError_(f"{path.name} already exists, choose another name")
    fw_paths.SSH_KEYS_DIR.mkdir(parents=True, exist_ok=True)
    path.write_text(key["line"] + "\n")
    return path.name


def delete_key(file_name):
    path = fw_paths.SSH_KEYS_DIR / str(file_name)
    if not NAME_RE.fullmatch(path.stem) or path.suffix != ".pub" or path.parent != fw_paths.SSH_KEYS_DIR:
        raise KeyError_("no such key file")
    if not path.exists():
        raise KeyError_(f"{path.name} doesn't exist")
    path.unlink()
