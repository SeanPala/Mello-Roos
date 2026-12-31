"""Rehearse a real local release switch and forced rollback without a VM or provider."""
import datetime as dt
import http.client
import http.server
import json
import os
from pathlib import Path
import re
import shutil
import ssl
import subprocess
import sys
import tempfile
import threading
import time
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from release_switch import PilotConfig, Probe, ReleaseError, activate, identity, require


class Proxy(http.server.BaseHTTPRequestHandler):
    """Local stand-in for the HTTPS terminator. No non-loopback route."""
    def do_GET(self):
        upstream = http.client.HTTPConnection("127.0.0.1", self.server.backend, timeout=10)
        try:
            headers = {k: v for k, v in self.headers.items() if k.lower() in ("cookie", "content-type", "host")}
            headers["X-Forwarded-Proto"] = "https"
            body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
            upstream.request(self.command, self.path, body, headers)
            response = upstream.getresponse()
            self.send_response(response.status)
            for k, v in response.getheaders():
                if k.lower() in ("content-type", "set-cookie", "cache-control"):
                    self.send_header(k, v)
            self.end_headers()
            self.wfile.write(response.read())
        finally:
            upstream.close()

    do_POST = do_GET

    def log_message(self, *args):
        pass


def temporary_proxy(root):
    # An ephemeral, locally trusted certificate tests normal TLS validation and SNI.
    cert, key = root / "cert.pem", root / "key.pem"
    config = root / "openssl.cnf"
    config.write_text("[req]\ndistinguished_name=dn\nx509_extensions=ext\n"
                      "[dn]\n[ext]\nsubjectAltName=DNS:pilot.test\n")
    subprocess.run(["openssl", "req", "-config", config, "-newkey", "rsa:2048", "-nodes", "-x509",
                    "-days", "1", "-subj", "/CN=pilot.test", "-out", cert, "-keyout", key],
                   check=True, capture_output=True, timeout=20)
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.load_cert_chain(cert, key)
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Proxy)
    server.socket = tls.wrap_socket(server.socket, server_side=True)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, ssl.create_default_context(cafile=str(cert))


class Fixture:
    def __init__(self, root, package):
        self.root = root
        self.package = package
        self.server = None
        self.log = root / "startup.log"
        self.current = root / "current"
        self.hold = root / "maintenance"
        self.dll = "MelloRoos.Web.dll"
        self.dotnet = shutil.which("dotnet")
        self.sandbox = []
        if sys.platform == "darwin":
            self.sandbox = ["/usr/bin/sandbox-exec", "-p",
                            '(version 1)(allow default)(deny network-outbound (remote ip "*:*"))']
        for folder in ("releases", "library", "backups"):
            (root / folder).mkdir(mode=0o700)
        with zipfile.ZipFile(root / "listing.xlsx", "w") as workbook:
            workbook.writestr("xl/worksheets/sheet1.xml", """
                <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
                <row r="1"><c r="A1" t="str"><v>DebtId</v></c><c r="B1" t="str"><v>DocumentLink</v></c></row>
                <row r="2"><c r="A2"><v>1</v></c><c r="B2" t="str"><v>office/CA/Sample/Docs/Example/CFD 2018-2/A RMA.pdf</v></c></row>
                </sheetData></worksheet>""")
        self.env = dict(
            PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin", HOME=str(root), TMPDIR=str(root),
            ASPNETCORE_ENVIRONMENT="Production", DOTNET_CLI_TELEMETRY_OPTOUT="1", DOTNET_NOLOGO="1",
            MELLOROOS_WEB_REQUIRE_LOGIN="true", MELLOROOS_WEB_BEHIND_LOCAL_PROXY="true",
            MELLOROOS_WEB_KEY_PATH=str(root / "keys"), MELLOROOS_CLIENTS_PATH=str(root / "accounts.json"),
            MELLOROOS_DEBT_LISTING_PATH=str(root / "listing.xlsx"), MELLOROOS_RMA_LIBRARY_ROOT=str(root / "library"),
            MELLOROOS_MAINTENANCE_FILE=str(self.hold), MELLOROOS_DEBT_LOOKUP="workbook",
            MELLOROOS_ADMIN_ACCOUNTS="probe", MELLOROOS_HISTORY_ACCOUNTS="probe",
            Logging__LogLevel__Default="Warning")
        self.env["Logging__LogLevel__Microsoft.Hosting.Lifetime"] = "Information"
        self.save_settings("pilot.env")
        self.users = {}
        for name in ("probe", "other"):
            created = subprocess.check_output([*self.sandbox, self.dotnet, self.dll, "client", "add", name],
                                              cwd=package, env=self.env, text=True, timeout=15)
            self.users[name] = dict(name=name, password=re.search(r"Password:\s+(\S+)", created)[1])
        self.proxy, self.context = temporary_proxy(root)

    def probe(self, user="probe"):
        return Probe("pilot.test", self.users[user], self.proxy.server_port, self.context)

    def release(self, digit, defect=None):
        dest = self.root / "releases" / ("fixture-" + digit)
        shutil.copytree(self.package, dest, ignore=shutil.ignore_patterns("release.sha"))
        (dest / "release.sha").write_text(digit * 40 + "\n")
        if defect == "preview":
            (dest / "workflow-tools").write_text("#!/bin/sh\nexit 1\n")
        if defect == "missing":
            (dest / "workflow-tools").unlink()
        return dest

    def launch(self, stream):
        _, settings = PilotConfig.parse((self.root / "pilot.env").read_bytes())
        return subprocess.Popen([*self.sandbox, self.dotnet, self.dll, "--urls", "http://127.0.0.1:0"],
                                env={**self.env, **settings}, cwd=self.current, stdout=stream, stderr=subprocess.STDOUT)

    def service(self, action):
        if action == "stop":
            if self.server and self.server.poll() is None:
                self.server.terminate()
                try:
                    self.server.wait(timeout=12)
                except subprocess.TimeoutExpired:
                    self.server.kill()
                    self.server.wait(timeout=5)
                    raise
            self.server = None
        elif action == "start":
            require(self.server is None, "Second service start")
            with self.log.open("wb") as log:
                self.server = self.launch(log)
            deadline = time.monotonic() + 15
            while time.monotonic() < deadline:
                require(self.server.poll() is None, "Temporary service failed to start")
                match = re.search(r"Now listening on: http://127\.0\.0\.1:(\d+)", self.log.read_text())
                if match:
                    self.proxy.backend = int(match[1])
                    return
                time.sleep(0.08)
            raise RuntimeError("Temporary service timeout")
        else:
            require(action == "is-active" and self.server.poll() is None, "Inactive service")

    def save_settings(self, name):
        path = self.root / name
        path.write_text("".join(f"MELLOROOS_{key}={self.env.get('MELLOROOS_' + key, default)}\n"
                                for key, default in (("ADMIN_ACCOUNTS", ""), ("HISTORY_ACCOUNTS", ""),
                                                     ("HISTORY_PATH", ""), ("HISTORY_READ_ONLY", "false"))))
        path.chmod(0o600)

    def switch(self, release, mode="pilot", transition="upgrade"):
        self.save_settings("pilot.next.env")
        activate(self.root, release, mode, transition, self.probe(), self.service, PilotConfig(self.root))
        require(not self.hold.exists() and self.current.resolve() == release, "Switch did not finish")

    def close(self):
        self.service("stop")
        self.proxy.shutdown()
        self.proxy.server_close()

    def exercise(self):
        browser = self.release("1")
        self.switch(browser, "browser", "first")
        direct = http.client.HTTPConnection("127.0.0.1", self.proxy.backend, timeout=5)
        direct.request("GET", "/api/me")
        require(direct.getresponse().status == 403, "Missing HTTPS check")
        direct.close()
        state = self.root / "state"
        self.env["MELLOROOS_HISTORY_PATH"] = str(state)
        try:
            self.switch(self.release("0", "preview"))
            raise AssertionError("Defective pilot transition was accepted")
        except ReleaseError as error:
            require("/preview" in str(error), "Unexpected failure during pilot transition")
        require(self.current.resolve() == browser and not self.hold.exists() and
                PilotConfig.parse((self.root / "pilot.env").read_bytes())[0] == "browser",
                "Failed pilot transition did not restore browser mode")
        print("PASS forced pilot failure restored browser configuration and code")
        pilot = self.release("2")
        self.switch(pilot)
        admin, other = self.probe(), self.probe("other")
        admin.request("/api/login", self.users["probe"])
        other.request("/api/login", self.users["other"])
        other.request("/admin.html", expected=403)
        other.request("/api/admin/diagnostics", expected=403)
        other.request("/api/history/status", expected=403)
        require(other.request("/api/me")["historyEnabled"] is False, "Ineligible pilot account")
        with self.launch(subprocess.DEVNULL) as duplicate:
            try:
                require(duplicate.wait(timeout=8) != 0, "A second writer was accepted")
            finally:
                if duplicate.poll() is None:
                    duplicate.kill()
        print("PASS HTTPS, browser-only upgrade, packed preview, pilot isolation and exclusive queue ownership")
        marker = state / "history-v1" / "backup-status.json"
        now = dt.datetime.now(dt.timezone.utc)
        marker.write_text(json.dumps(dict(status="verified", checkedAt=now.isoformat(), snapshotAt=now.isoformat())))
        require(admin.request("/api/admin/diagnostics")["backup"]["status"] == "unknown",
                "Unidentified backup was accepted")
        def check_marker(expected, status="verified", age=0, checked=0):
            marker.write_text(json.dumps(dict(status=status, checkedAt=(now-dt.timedelta(hours=checked)).isoformat(),
                snapshotAt=(now-dt.timedelta(hours=age)).isoformat(), database="A"*64)))
            details = admin.request("/api/admin/diagnostics")
            require(details["backup"]["status"] == expected, "Wrong backup status")
            encoded = json.dumps(details)
            for value in (str(self.root), "A"*64, self.users["probe"]["password"], "Sample/Docs", "other"):
                require(value not in encoded, "Diagnostic information leak")
        check_marker("unknown", age=-1)
        check_marker("degraded", status="failed")
        check_marker("stale", age=27)
        check_marker("degraded", age=4, checked=3)
        check_marker("verified")
        draft = {"kind": "workflow", "name": "Synthetic staged workflow", "content": {
            "pages": {"forceOcr": True}, "primary": "rates",
            "nodes": [{"id": "map", "kind": "schedules", "inputs": []},
                      {"id": "rates", "kind": "rates", "inputs": ["map"]}]}}
        saved = admin.request("/api/history/workflows/draft", draft)
        version = admin.request("/api/history/workflows/publish", {"id": saved["id"], "kind": "workflow"})["id"]
        self.hold.touch()
        for route in ("/api/history/workflows/draft", "/api/cfd-review", "/api/extract", "/api/models/discover"):
            try:
                admin.request(route, {})
                raise AssertionError("Intake remained open during maintenance")
            except ReleaseError as error:
                require("temporarily unavailable" in str(error), "Unexpected maintenance response")
        self.hold.unlink()
        for digit, defect, reason in (("3", "missing", "workflow-tools"), ("4", "preview", "/preview")):
            broken = self.release(digit, defect)
            try:
                self.switch(broken)
                raise AssertionError("Defective package was accepted")
            except ReleaseError as error:
                require(reason in str(error), "Wrong rollback reason: " + str(error))
            require(not self.hold.exists() and self.current.resolve() == pilot, "Rollback did not finish")
            require(admin.request("/api/admin/diagnostics")["release"] == identity(pilot), "Wrong rollback version")
            require(admin.request("/api/history/workflows")["defaults"]["workflow"] == version, "Lost publication")
            other.request("/api/history/status", expected=403)
        print("PASS failed tool and failed prompt rollback, session continuity and saved workflow isolation")
        tool = self.current / "scripts" / "history_backup.py"
        def backup(*args):
            return subprocess.check_output([sys.executable, "-I", "-B", tool, *args],
                                           cwd=self.current, env=self.env, text=True, timeout=15).strip()
        snapshot = backup("backup", state / "history-v1", self.root / "backups")
        backup("verify", snapshot)
        backup("check", self.root / "backups")
        require(json.loads(backup("drill", snapshot, self.root))["status"] == "verified", "Restore drill failed")
        restore = self.root / "restore"
        restore.mkdir(mode=0o700)
        backup("restore", snapshot, restore / "history-v1")
        self.env.update(MELLOROOS_HISTORY_PATH=str(restore), MELLOROOS_HISTORY_READ_ONLY="true",
                        MELLOROOS_HISTORY_ACCOUNTS="probe,other")
        self.switch(browser, "recovery")
        require(other.request("/api/history/workflows")["defaults"]["workflow"] is None, "Cross-account read")
        require(admin.request("/api/history/workflows")["defaults"]["workflow"] == version, "Restore lost data")
        try:
            admin.request("/api/history/workflows/draft", draft)
            raise AssertionError("Recovery allowed writes")
        except ReleaseError as error:
            require("temporarily unavailable" in str(error), "Unexpected recovery response")
        self.env.update(MELLOROOS_HISTORY_PATH="", MELLOROOS_HISTORY_READ_ONLY="false")
        self.switch(pilot, "browser")
        admin.request("/api/history/status", expected=404)
        self.env.update(MELLOROOS_HISTORY_PATH=str(state))
        self.switch(browser)
        require(admin.request("/api/history/workflows")["defaults"]["workflow"] == version, "Lost pilot state")
        print("PASS packaged backup and drill, read-only restore, browser fallback and forward recovery")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="release-smoke-") as temp:
        test = Fixture(Path(temp).resolve(), Path(sys.argv[1]).resolve(strict=True))
        try:
            test.exercise()
        finally:
            test.close()
