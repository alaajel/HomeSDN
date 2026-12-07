# SPDX-License-Identifier: AGPL-3.0-only

"""Small helpers for running uci commands over an SSH connection."""

# a command that takes longer than this is given up on (an AP that hangs must
# not block the caller forever); network restarts and wifi reloads fit easily
TIMEOUT = 180


def q(value):
    """A value as one shell word: 'it'\''s' (safe for any text, also quotes,
    $ and ;). Use it for every value that goes into a command."""
    return "'" + str(value).replace("'", "'\\''") + "'"


def run(ssh, cmd, timeout=TIMEOUT):
    """Run a command and wait for it to finish, return stdout.
    Raises socket.timeout (TimeoutError) when it takes longer than timeout."""
    _, stdout, stderr = ssh.exec_command(cmd, timeout=timeout)
    out = stdout.read().decode(errors="replace")
    stderr.read()                     # drain it, so a chatty command can't stall
    stdout.channel.recv_exit_status()
    return out


def run_script(ssh, cmds):
    """Run several commands as one shell script (one round trip)."""
    return run(ssh, "\n".join(cmds))


def snapshot(ssh, config):
    """Current state of a uci config, including uncommitted changes."""
    return run(ssh, f"uci show {config} 2>/dev/null")


def parse_uci_show(text):
    """uci show output -> {section: {"_type": type, option: value}}"""
    sections = {}
    for line in text.splitlines():
        key, _, value = line.partition("=")
        parts = key.split(".")
        value = value.strip("'")
        if len(parts) == 2:
            sections.setdefault(parts[1], {})["_type"] = value
        elif len(parts) == 3:
            sections.setdefault(parts[1], {})[parts[2]] = value
    return sections


def commit_if_changed(device, ssh, config, before, reload_cmd):
    """Commit and reload when the config differs from `before`,
    otherwise drop the pending (no-op) changes. Returns True if changed."""
    name = device["name"]
    if snapshot(ssh, config) == before:
        run(ssh, f"uci revert {config}")
        print(f"[{name}]: no {config} changes, not reloading")
        return False
    print(f"[{name}]: {config} changed, reloading...")
    run(ssh, f"uci commit {config}; {reload_cmd}")
    print(f"[{name}]: {config} reloaded")
    return True
