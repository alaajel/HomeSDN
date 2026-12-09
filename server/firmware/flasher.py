# SPDX-License-Identifier: AGPL-3.0-only

"""Flash an AP running OpenWrt with an image, wiping its settings.

Upload over SSH (the APs have no sftp: the image is sent into
"cat > /tmp/firmware.bin"), compare the sha256, let sysupgrade check the
image (sysupgrade -T), then "sysupgrade -n" (keep nothing). The AP reboots
with the image's first-boot setup; apply the settings again afterwards.
"""
import fcntl
import hashlib
import os
import time
from pathlib import Path

import fw_paths
from data_format import APPLIED as APPLIED_FILE, BUILD, FLASHED as FLASHED_FILE, DataVersionError
import known_hosts
import openwrt_api
import progress

REMOTE = "/tmp/firmware.bin"
# what was applied to which AP (written by the GUI's "Apply changes")
APPLIED = fw_paths.REPO / "data" / "applied.json"
# which build each AP was last flashed with from here: {ap name: {"id", "profile", "version", "flashed"}}
FLASHED = fw_paths.REPO / "data" / "flashed.json"


def flashed():
    try:
        return FLASHED_FILE.read(FLASHED, missing={})
    except DataVersionError:
        raise
    except ValueError:
        return {}


def mark_flashed(ap_name, image=None):
    """Note in data/applied.json that this AP was wiped: "Apply changes" then
    lists every step for it, even while it is still rebooting. And in
    data/flashed.json which build it got (the image's build.json)."""
    APPLIED.parent.mkdir(parents=True, exist_ok=True)
    # the same lock as server/changes.py: an Apply finishing at the same time must not undo this
    with open(APPLIED.with_suffix(".lock"), "w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        try:
            applied = APPLIED_FILE.read(APPLIED, missing={})
        except DataVersionError:
            raise
        except ValueError:
            applied = {}
        applied[ap_name] = {"_flashed": int(time.time())}
        APPLIED_FILE.write(applied, APPLIED)
        record = {"flashed": int(time.time()), "file": os.path.basename(str(image or ""))}
        try:
            build = BUILD.read(Path(image).parent / "build.json")
            record.update({"id": build["id"], "profile": build["profile"], "version": build["version"]})
        except (OSError, ValueError, KeyError, TypeError):
            pass                       # an image from somewhere else: only its file name
        done = flashed()
        done[ap_name] = record
        FLASHED_FILE.write(done, FLASHED)


class FlashError(Exception):
    """A flash didn't work (or can't start). code, params: for the page, where
    one can reach it (None: only the message)."""

    def __init__(self, message, code=None, **params):
        super().__init__(message)
        self.code, self.params = code, params


def _run(ssh, cmd, timeout=120):
    """(exit code, output) of a command on the AP."""
    _, stdout, stderr = ssh.exec_command(cmd, timeout=timeout)
    out = stdout.read().decode(errors="replace") + stderr.read().decode(errors="replace")
    return stdout.channel.recv_exit_status(), out.strip()


def board_profile(ssh):
    """(OpenWrt profile id, model) of the AP."""
    code, board = _run(ssh, "cat /tmp/sysinfo/board_name")
    if code or not board:
        raise FlashError("can't read /tmp/sysinfo/board_name: is it OpenWrt?", "ap_not_openwrt")
    _, model = _run(ssh, "cat /tmp/sysinfo/model")
    return openwrt_api.profile_for_board(board), model or board


def flash(ssh, host, image, expect_profile=None, log=print, ap_name=None):
    profile, model = board_profile(ssh)
    log(f"router:  {host} - {model} ({profile})")
    if expect_profile and expect_profile != profile:
        raise FlashError(f"this AP is a {profile}, but the image is for {expect_profile}")
    log(f"image:   {image}")

    data = open(image, "rb").read()
    local_sum = hashlib.sha256(data).hexdigest()
    _, free = _run(ssh, "df -k /tmp | awk 'NR==2 {print $4}'")
    if free.isdigit() and int(free) * 1024 < len(data) + 2 * 1024 * 1024:
        raise FlashError(f"not enough free memory in /tmp ({int(free) // 1024} MiB) for the image")

    log(f"uploading {len(data) / 1048576:.1f} MiB...")
    progress.report(f"{host}: uploading", 0.02, code="progress_uploading", host=host)
    chan = ssh.get_transport().open_session()
    chan.exec_command(f"cat > {REMOTE}")
    for i in range(0, len(data), 1 << 16):
        chan.sendall(data[i:i + (1 << 16)])
        done, total = f"{min(len(data), i + (1 << 16)) / 1048576:.1f}", f"{len(data) / 1048576:.1f}"
        progress.report(f"{host}: uploading {done} / {total} MiB", 0.02 + 0.83 * min(1, (i + (1 << 16)) / len(data)),
                        code="progress_uploading_mib", host=host, done=done, total=total)
    chan.shutdown_write()
    if chan.recv_exit_status():
        raise FlashError("upload failed")
    _, remote = _run(ssh, f"sha256sum {REMOTE}")
    if remote.split()[0:1] != [local_sum]:
        _run(ssh, f"rm -f {REMOTE}")
        raise FlashError("checksum mismatch after upload")
    log("upload ok, checksum matches")
    progress.report(f"{host}: the AP checks the image", 0.9, code="progress_ap_checks", host=host)

    code, out = _run(ssh, f"sysupgrade -T {REMOTE}")
    if code:
        _run(ssh, f"rm -f {REMOTE}")
        raise FlashError(f"the AP rejected the image:\n{out}")
    log("the AP accepts the image")

    # the AP gets a new SSH host key after the wipe: its next changed key is
    # accepted once (data/ssh/known_hosts)
    known_hosts.expect_new_key(host)
    if ap_name:
        mark_flashed(ap_name, image)
    log("flashing with settings wiped (sysupgrade -n); the AP reboots, wifi is off for a few minutes")
    # in the background: sysupgrade stops the SSH server, the connection drops
    _run(ssh, f"(sleep 2; sysupgrade -n {REMOTE}) >/dev/null 2>&1 </dev/null &", timeout=20)
    progress.report(f"{host}: flashing started, the AP reboots", 1, code="progress_flashing", host=host)

    log("done. Its new SSH host key will be accepted when it's back (data/ssh/known_hosts).")
    log("When it's back (it gets its address by DHCP again) the server applies the settings to it by itself "
        "(setting firmware.auto_apply), or apply them by hand.")
