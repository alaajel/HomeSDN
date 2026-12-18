# SPDX-License-Identifier: AGPL-3.0-only

"""One SSH connection per AP, shared by everything that talks to it."""
import threading
from concurrent.futures import ThreadPoolExecutor

import paramiko

import known_hosts
import ssh_identity


class SSHSessionManager:
    """
    Keeps one SSH connection per AP.

    connect_all() opens every connection up front (in parallel), so
    unreachable APs are found before anything is changed. Later
    get_session_by_device() hands out the open connection and reconnects
    if it dropped (e.g. after a network restart).

    Host keys are checked against data/ssh/known_hosts (see known_hosts.py):
    recorded the first time, refused when they change.

    Logins use the server's own key (data/ssh/id_ed25519, see
    ssh_identity.py); the SSH agent and the PC's ~/.ssh keys only when
    settings.json ssh.use_system_keys is true.
    """

    def __init__(self, username="root", port=22, timeout=5, handshake_timeout=None):
        self.username = username
        self.port = port
        self.timeout = timeout
        # the SSH banner and the login (None: paramiko's own, up to 15 s and 30 s):
        # the status monitor gives up sooner on an AP that's busy restarting
        self.handshake_timeout = handshake_timeout
        self._sessions = {}  # host -> paramiko.SSHClient
        # one lock per AP: threads that find a dropped connection at the same
        # time must not each open a new one (all but one would leak)
        self._locks = {}
        self._locks_lock = threading.Lock()

    def _lock(self, host):
        with self._locks_lock:
            return self._locks.setdefault(host, threading.Lock())

    def _connect(self, host, retried=False):
        client = paramiko.SSHClient()
        known_hosts.add_known(client)                       # only data/ssh/known_hosts
        ssh_identity.ensure_key()                           # made the first time
        key = ssh_identity.private_key()
        if key is None:
            raise RuntimeError(f"can't read the server's SSH key {ssh_identity.KEY_PATH}")
        system = ssh_identity.use_system_keys()
        client.set_missing_host_key_policy(known_hosts.TrustOnFirstUse())
        try:
            client.connect(
                hostname=host,
                port=self.port,
                username=self.username,
                timeout=self.timeout,
                pkey=key,                          # the server's own key first;
                allow_agent=system,                # the SSH agent and ~/.ssh
                look_for_keys=system,              # only when settings say so
                **({"banner_timeout": self.handshake_timeout, "auth_timeout": self.handshake_timeout}
                   if self.handshake_timeout else {}),
            )
        except paramiko.BadHostKeyException as e:
            client.close()
            if not retried and known_hosts.take_expected(host):
                # it was just reflashed: its new key replaces the old one
                known_hosts.forget(host, self.port)
                print(f"[{host}]: reflashed, its new SSH host key replaces the old one", flush=True)
                return self._connect(host, retried=True)
            raise known_hosts.HostKeyChanged(known_hosts.changed_message(host, e)) from None
        return client

    @staticmethod
    def _is_alive(client):
        transport = client.get_transport() if client else None
        return bool(transport and transport.is_active())

    def connect_all(self, devices):
        """Connect to every device in parallel.
        Returns {host: error} for the devices that could not be reached."""
        hosts = sorted({d["host"] for d in devices} - set(self._sessions))
        failed = {}
        if not hosts:
            return failed

        with ThreadPoolExecutor(max_workers=min(16, len(hosts))) as pool:
            futures = {host: pool.submit(self._connect, host) for host in hosts}

        for host, future in futures.items():
            try:
                client = future.result()
            except Exception as e:
                failed[host] = e
                continue
            with self._lock(host):
                old = self._sessions.get(host)
                if self._is_alive(old):
                    client.close()          # someone else connected meanwhile
                else:
                    self._sessions[host] = client
        return failed

    def connect(self, host):
        """A new connection of its own (not shared, not kept here), with the
        same login and host key checks: for a terminal, which the caller
        closes (closing the shared one would cut everything else off)."""
        return self._connect(host)

    def get_session_by_device(self, device):
        return self.get_session(device["host"])

    def get_session(self, host):
        """Return the open connection, reconnecting if it dropped."""
        client = self._sessions.get(host)
        if self._is_alive(client):
            return client
        with self._lock(host):
            client = self._sessions.get(host)      # another thread may have reconnected
            if self._is_alive(client):
                return client
            self.close_session(host)
            client = self._connect(host)
            self._sessions[host] = client
            return client

    def close_session(self, host):
        client = self._sessions.pop(host, None)
        if client:
            try:
                client.close()
            except Exception:
                pass

    def close_all(self):
        for host in list(self._sessions):
            self.close_session(host)
