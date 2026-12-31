"""Stop a drained service, atomically replace current, and verify or restore it."""
import argparse
from contextlib import closing
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import signal
import socket
import sqlite3
import ssl
import stat
import subprocess
import sys
import tempfile
import time


class ReleaseError(Exception):
    pass


class Waiting(ReleaseError):
    pass


def require(condition, message):
    if not condition:
        raise ReleaseError(message)


def identity(directory):
    value = (directory / "release.sha").read_text().strip()
    require(re.fullmatch("[a-f0-9]{40}", value), "Invalid release identity")
    return value


def private_bytes(path):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW), "rb") as handle:
        info = os.fstat(handle.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid() and
                info.st_mode & 0o077 == 0 and info.st_size < 16384, "Protect the private operator files")
        return handle.read()


def read_credentials(path):
    # Never pass an account secret as a process argument, shell variable or URL.
    data = json.loads(private_bytes(path))
    require(isinstance(data, dict) and data.keys() == {"name", "password"} and
            all(isinstance(v, str) and v.strip() for v in data.values()), "Invalid probe credentials")
    return data


class PilotConfig:
    """Stage role and history settings independently of credentials and the build."""
    def __init__(self, directory):
        self.active = directory / "pilot.env"
        self.staged = directory / "pilot.next.env"
        self.previous = directory / "pilot.previous.env"
        self.original = private_bytes(self.active)
        self.pending = private_bytes(self.staged) if os.path.lexists(self.staged) else None

    @staticmethod
    def parse(data):
        settings = {}
        for line in data.decode().splitlines():
            if not line.strip() or line.startswith("#"):
                continue
            key, sep, value = line.partition("=")
            require(sep and key not in settings and re.fullmatch(r"[\w .@,/-]*", value) and
                    value == value.strip(), "Use simple, unquoted pilot settings, one per line")
            settings[key] = value
        require(set(settings) == {"MELLOROOS_ADMIN_ACCOUNTS", "MELLOROOS_HISTORY_ACCOUNTS",
                                  "MELLOROOS_HISTORY_PATH", "MELLOROOS_HISTORY_READ_ONLY"},
                "Supply exactly the settings in pilot.env.example")
        readonly = settings["MELLOROOS_HISTORY_READ_ONLY"]
        path = settings["MELLOROOS_HISTORY_PATH"]
        require(readonly in ("true", "false") and (path or readonly == "false"), "Invalid recovery settings")
        require(not path or (Path(path).is_absolute() and ".." not in Path(path).parts), "Invalid history path")
        mode = "browser" if not path else "recovery" if readonly == "true" else "pilot"
        return mode, settings

    def validate(self, old_mode, mode, account):
        if old_mode:
            require(self.parse(self.original)[0] == old_mode, "Active pilot.env differs from the running mode")
        planned, settings = self.parse(self.pending if self.pending is not None else self.original)
        require(planned == mode, "Requested mode differs from staged pilot settings")
        for key in ["MELLOROOS_ADMIN_ACCOUNTS"] + ([] if mode == "browser" else ["MELLOROOS_HISTORY_ACCOUNTS"]):
            require(account.casefold() in {s.strip().casefold() for s in settings[key].split(",")},
                    "Grant the probe account access in the staged pilot settings")

    def install(self):
        require(private_bytes(self.active) == self.original, "Active settings changed during deployment")
        if self.pending is None:
            return
        require(private_bytes(self.staged) == self.pending, "Pilot settings changed during deployment")
        with tempfile.NamedTemporaryFile(dir=self.active.parent, delete=False) as copy:
            copy.write(self.original)
            copy.flush()
            os.fsync(copy.fileno())
        os.replace(copy.name, self.previous)
        os.replace(self.staged, self.active)

    def rollback(self):
        if self.pending is not None and private_bytes(self.active) != self.original:
            require(private_bytes(self.previous) == self.original, "Cannot restore original pilot settings")
            os.replace(self.previous, self.active)


def queue_snapshot(config, expected=None):
    """Inspect live WAL data in read-only mode. Never log account or document fields.

    Before the hold a shared job may still be finishing. After the hold, compare
    every queued row in dispatch order, including the saved workflow and engine.
    """
    require(not os.path.lexists(config.staged) and private_bytes(config.active) == config.original,
            "A queue upgrade requires unchanged pilot settings")
    mode, settings = config.parse(config.original)
    require(mode == "pilot", "Queue upgrades require a writable pilot")
    path = Path(settings["MELLOROOS_HISTORY_PATH"]) / "history-v1" / "history.db"
    require(path.is_file() and not path.is_symlink(), "Missing shared history database")
    fingerprint = hashlib.sha256()
    count = 0
    try:
        with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=5)) as db:
            db.execute("PRAGMA query_only=ON")
            require(db.execute("PRAGMA user_version").fetchone() == (1,), "Unsupported history database")
            for row in db.execute("""
                    SELECT account,id,batch,position,state,created,pdf,body FROM runs
                    WHERE state IN ('running','queued','uploading') ORDER BY created,position,rowid"""):
                account, key, batch, position, state, created, pdf, body = row
                require(state != "uploading", "Finish all uploads before maintenance")
                require(expected is None or state == "queued", "Extraction is still running")
                run = json.loads(body)
                require(isinstance(run, dict) and account and key and batch and created and
                        run.get("id") == key and run.get("batch") == batch and run.get("position") == position
                        and run.get("status") == state and run.get("pdf") == pdf
                        and re.fullmatch("[A-Fa-f0-9]{64}", pdf or "")
                        and re.fullmatch("[A-Fa-f0-9]{64}", run.get("engine") or "")
                        and "configuration" in run, "Inconsistent extraction queue record")
                require(run.get("personal") is False, "A personal model key cannot survive a restart")
                if expected is None:
                    continue
                for digest in [pdf] + ([run["configuration"]] if run["configuration"] is not None else []):
                    require(re.fullmatch("[A-Fa-f0-9]{64}", digest), "Invalid queue object reference")
                    source = path.parent / "objects" / digest
                    require(source.is_file() and not source.is_symlink() and source.stat().st_size > 0,
                            "Missing saved PDF or workflow")
                fingerprint.update(json.dumps(row, separators=(",", ":")).encode())
                count += 1
    except (sqlite3.Error, OSError, ValueError, TypeError) as exc:
        raise ReleaseError("Could not verify the saved extraction queue") from exc
    if expected is not None:
        require(count == expected, "Stored queue does not match the worker's queue")
        return fingerprint.digest()


def queue_counts(status):
    require(status.get("mode") == "pilot", "Queue upgrades require a writable pilot")
    require(status.get("backup", {}).get("status") == "verified", "A verified backup is required")
    queue = status["queue"]
    counts = queue.get("counts")
    require(isinstance(counts, dict) and all(type(n) is int and n >= 0 for n in counts.values()),
            "Missing or invalid worker queue counts")
    require(queue.get("unclaimed") == 0 and counts.get("uploading", 0) == 0,
            "Finish uploads and collect all browser results before maintenance")
    return counts


class LocalHTTPS(http.client.HTTPSConnection):
    """Reach this VM's Caddy via loopback. Preserve TLS verification, SNI and Host."""
    def connect(self):
        raw = socket.create_connection(("127.0.0.1", self.port), timeout=self.timeout)
        self.sock = self._context.wrap_socket(raw, server_hostname=self.host)


class Probe:
    def __init__(self, hostname, credentials, port=443, context=None):
        require(re.fullmatch(r"[A-Za-z0-9.-]+", hostname), "Supply the HTTPS hostname without a scheme or port")
        self.host = hostname
        self.port = port
        self.context = context or ssl.create_default_context()
        self.credentials = credentials
        self.cookie = None

    def request(self, route, data=None, expected=200):
        connection = LocalHTTPS(self.host, self.port, context=self.context, timeout=8)
        try:
            headers = {"Accept": "application/json"}
            if self.cookie:
                headers["Cookie"] = self.cookie
            if data is not None:
                headers["Content-Type"] = "application/json"
            connection.request("POST" if data is not None else "GET", route,
                               None if data is None else json.dumps(data), headers)
            response = connection.getresponse()
            if response.status in (502, 503, 504):
                raise Waiting(f"{route} temporarily unavailable")
            require(response.status == expected, f"{route} returned HTTP {response.status}")
            if route == "/api/login":
                cookie = response.getheader("Set-Cookie", "")
                fields = [part.strip().lower() for part in cookie.split(";")]
                require(fields[0].startswith("mr_session=") and
                        {"secure", "httponly", "samesite=strict"}.issubset(fields), "Invalid session cookie")
                self.cookie = cookie.split(";")[0]
            if expected != 200:
                return None
            body = response.read(2_000_001)
            require(len(body) <= 2_000_000, "Unexpected probe response size")
            if route.endswith(".html"):
                require(b"<html" in body.lower(), "Review UI unavailable")
                return None
            result = json.loads(body)
            require(isinstance(result, dict), "Unexpected API response")
            return result
        finally:
            connection.close()

    def authenticated_status(self, sha):
        if not self.cookie:
            self.request("/api/me", expected=401)
            self.request("/api/login", self.credentials)
        user = self.request("/api/me")
        require(user.get("requireLogin") is True and user.get("name") == self.credentials["name"] and
                user.get("lookupSource") == "workbook", "Unexpected login or lookup mode")
        self.request("/cfd-review.html")
        if sha is None:  # Only the explicitly drained pre-history release lacks diagnostics.
            require("historyEnabled" not in user, "Refusing legacy treatment for a history-capable release")
            return user, None
        require(user.get("admin") is True, "Probe account requires diagnostic access")
        status = self.request("/api/admin/diagnostics")
        require(status.get("release") == sha, "The running revision differs from the selected commit")
        return user, status

    def preflight(self, sha, queue_target=None):
        _, status = self.authenticated_status(sha)
        if status is None:
            require(not queue_target, "Missing pilot diagnostics")
            return "browser"
        queue = status["queue"]
        if queue_target:
            counts = queue_counts(status)
            running = counts.get("running", 0)
            require(queue.get("held") is False and queue.get("activeRequests") == 0 and
                    running <= 1 and queue.get("extracting") is (running == 1),
                    "Wait for active writes and browser extractions before maintenance")
            return status["mode"]
        require(not queue["held"] and not queue["extracting"] and not queue["activeRequests"]
                and not queue["unclaimed"], "Wait for requests and collect all outstanding browser results")
        if status["mode"] == "pilot":
            require(queue["counts"] is not None and not any(queue["counts"].get(key) for key in ("running", "queued")),
                    "Let the queue finish before maintenance")
        return status["mode"]

    def check(self, sha, mode, draining, queue_target=None):
        user, status = self.authenticated_status(sha)
        if status is None:
            require(not queue_target, "Missing pilot diagnostics")
            return
        queue = status["queue"]
        require(queue.get("held") is True, "Application has not acknowledged the maintenance hold")
        if queue_target:
            counts = queue_counts(status)
            # The previous release includes queued rows in 'drained'. Require every
            # other drain condition on both versions, including during rollback.
            if (queue.get("state") != "held" or queue.get("activeRequests") != 0 or
                    queue.get("extracting") is not False or counts.get("running", 0)):
                raise Waiting("Waiting for the current document to finish and the worker to pause")
            if sha == queue_target:
                require(queue.get("resumeReady") is True, "Candidate cannot resume the pinned queue")
        elif queue.get("drained") is not True:
            raise Waiting("Waiting for requests, browser results or queued work")
        if draining:
            return counts.get("queued", 0) if queue_target else None
        require(status.get("mode") == mode and user.get("historyEnabled") is (mode != "browser") and
                user.get("historyReadOnly") is (mode == "recovery"), "Unexpected pilot or recovery mode")
        for group in ("checks", "tools"):
            failed = [name for name, ok in status[group].items() if ok is not True]
            require(status[group] and not failed, f"Failed {group}: " + ", ".join(failed))
        if mode != "browser":
            history = self.request("/api/history/status")
            require(history.get("readOnly") is (mode == "recovery") and history.get("lowSpace") is False and
                    queue.get("counts") is not None, "History storage is unavailable or low")
            if mode == "pilot":
                result = self.request("/api/history/workflows/preview", {"prompt": {
                    "instructions": "Release smoke control", "rules": "Synthetic rule only"}})
                require(all(t in result["rendered"] for t in
                            ("Release smoke control", "Synthetic rule only", "max_tax_rate")),
                        "Packed prompt preview failed")
            else:
                require(queue.get("state") == "read-only", "Recovery worker was not disabled")
            if mode == "pilot" and status["backup"]["status"] != "verified":
                require(status.get("solePilot") is True, "A verified backup is required before admitting reviewers")
                print("Backup not verified. Keep real reviewer work out of the pilot.", file=sys.stderr)
        return counts.get("queued", 0) if queue_target else None

    def wait(self, sha, mode, draining=False, seconds=60, queue_target=None):
        if not draining:
            self.cookie = None
        deadline = time.monotonic() + seconds
        last = "Startup timed out"
        while time.monotonic() < deadline:
            try:
                return self.check(sha, mode, draining, queue_target)
            except (Waiting, ConnectionError, TimeoutError, http.client.RemoteDisconnected) as exc:
                last = str(exc) if isinstance(exc, Waiting) else "HTTPS connection unavailable"
                time.sleep(1)
        raise ReleaseError(last)


def systemd(action):
    subprocess.run(["systemctl", action, "melloroos"], check=True, timeout=100,
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def point(current, target):
    link = current.with_name(".next-" + str(os.getpid()))
    link.symlink_to(target, target_is_directory=True)
    try:
        os.replace(link, current)
    finally:
        link.unlink(missing_ok=True)


def activate(root, target, mode, transition, probe, service=systemd, config=None):
    """The target and previous release are immutable directories under releases."""
    current, hold = root / "current", root / "maintenance"
    require(target.parent == root / "releases" and not target.is_symlink(), "Unexpected target directory")
    sha = identity(target)
    previous = None
    previous_sha = None
    if transition == "first":
        require(not current.exists() and not current.is_symlink(), "First install already has a release")
    else:
        require(current.is_symlink(), "Missing previous release")
        previous = current.resolve(strict=True)
        require(previous.parent == root / "releases" and previous != target, "Unexpected previous release")
        if transition == "legacy":
            require(mode == "browser" and not (previous / "release.sha").exists(),
                    "First upgrade must retain browser mode")
        else:
            previous_sha = identity(previous)
    print(f"Previous {previous.name if previous else 'none'}  Target {target.name}", flush=True)
    require(not os.path.lexists(hold), "Resolve the existing maintenance hold first")
    resume = transition == "queue"
    options = {"queue_target": sha} if resume else {}
    if resume:
        require(mode == "pilot" and config is not None and config.pending is None and sha != previous_sha,
                "Queue upgrades require a new pilot release without staged changes")
    previous_mode = probe.preflight(previous_sha, **options) if previous else None
    if config:
        config.validate(previous_mode, mode, probe.credentials["name"])
    if resume:
        require(previous_mode == "pilot", "Queue upgrades require an existing pilot")
        queue_snapshot(config)
    with hold.open("x") as marker:
        marker.write("Maintenance in progress\n")
    # No cutover on an unacknowledged hold, a busy service, or a failed precheck.
    try:
        if resume:
            count = probe.wait(previous_sha, None, draining=True, seconds=1200, **options)
            saved = queue_snapshot(config, count)
            print(f"Worker paused between documents. Preserving {count} queued runs.", flush=True)
        elif previous:
            probe.wait(previous_sha, None, draining=True)
    except BaseException:
        hold.unlink()
        raise
    try:
        service("stop")
        if config:
            config.install()
        point(current, target)
        service("start")
        service("is-active")
        count = probe.wait(sha, mode, **options)
        if resume:
            require(queue_snapshot(config, count) == saved, "Queued work changed during activation")
    except BaseException as problem:
        print("Activation failed. Checking rollback.", file=sys.stderr)
        try:
            service("stop")
            if config:
                config.rollback()
            if previous:
                point(current, previous)
                service("start")
                service("is-active")
                count = probe.wait(previous_sha, previous_mode, **options)
                if resume:
                    require(queue_snapshot(config, count) == saved, "Queued work changed during rollback")
            elif current.is_symlink() and current.resolve() == target:
                current.unlink()
        except BaseException as rollback:
            raise ReleaseError("Rollback unverified. Maintenance remains active. Inspect the service.") from rollback
        if previous:
            hold.unlink()
            print("Verified previous release " + previous.name, file=sys.stderr)
        else:
            print("First install stopped. Maintenance remains active.", file=sys.stderr)
        raise problem
    hold.unlink()
    print("Verified release " + sha)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("target", type=Path)
    parser.add_argument("hostname")
    parser.add_argument("mode", choices=["browser", "pilot", "recovery"])
    parser.add_argument("transition", choices=["first", "legacy", "upgrade", "queue"])
    args = parser.parse_args()
    require(os.geteuid() == 0, "Run the pinned VM bootstrap as root")
    credentials = read_credentials("/etc/melloroos/probe.json")
    probe = Probe(args.hostname, credentials)
    def stop(*_):
        raise ReleaseError("Activation interrupted")
    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGHUP, stop)
    activate(Path("/opt/melloroos"), args.target, args.mode, args.transition, probe,
             config=PilotConfig(Path("/etc/melloroos")))


if __name__ == "__main__":
    try:
        main()
    except ReleaseError as error:
        sys.exit(str(error))
    except Exception as error:
        # Credentials and response bodies must stay out of terminal and journal logs.
        sys.exit("Release switch failed (" + type(error).__name__ + ")")
