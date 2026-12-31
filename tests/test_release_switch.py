"""No systemd, network, provider or live accounts. Exercise the real symlink code."""
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import Mock, call, patch

from scripts.release_switch import activate, PilotConfig, Probe, read_credentials, ReleaseError, Waiting


class SwitchTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name).resolve()
        self.old = self.root / "releases" / "old"
        self.new = self.old.with_name("target")
        for folder, letter in ((self.old, "a"), (self.new, "b")):
            folder.mkdir(parents=True)
            (folder / "release.sha").write_text(letter * 40)
        self.current = self.root / "current"
        self.current.symlink_to(self.old)
        self.hold = self.root / "maintenance"
        self.service = Mock()
        self.probe = Mock()
        self.probe.preflight.return_value = "pilot"

    def switch(self, mode="pilot", transition="upgrade"):
        activate(self.root, self.new, mode, transition, self.probe, service=self.service)

    def test_preflight_drain_failure_never_restarts(self):
        self.probe.wait.side_effect = Waiting("busy")
        with self.assertRaises(Waiting):
            self.switch()
        self.service.assert_not_called()
        self.assertEqual(self.old, self.current.resolve())
        self.assertFalse(self.hold.exists())

    def test_legacy_upgrade_requires_explicit_browser_transition_and_verifies_fallback(self):
        self.probe.preflight.return_value = "browser"
        (self.old / "release.sha").unlink()
        with self.assertRaises(OSError):
            self.switch()
        with self.assertRaises(ReleaseError):
            self.switch(transition="legacy")
        self.service.assert_not_called()
        self.probe.wait.side_effect = [None, ReleaseError("wrong version"), None]
        with self.assertRaisesRegex(ReleaseError, "wrong version"):
            self.switch("browser", "legacy")
        self.assertEqual(self.old, self.current.resolve())
        self.assertEqual(self.probe.wait.call_args_list, [
            call(None, None, draining=True), call("b" * 40, "browser"), call(None, "browser")])
        self.assertFalse(self.hold.exists())

    def test_startup_failure_stops_before_restoring(self):
        observed = []
        def service(action):
            self.assertTrue(self.hold.is_file())
            observed.append((action, self.current.resolve().name))
            if observed[-1] == ("start", "target"):
                raise ReleaseError("failed startup")
        self.service = service
        with self.assertRaisesRegex(ReleaseError, "failed startup"):
            self.switch()
        self.assertEqual(observed, [("stop", "old"), ("start", "target"), ("stop", "target"),
                                    ("start", "old"), ("is-active", "old")])
        self.probe.wait.assert_called_with("a" * 40, "pilot")
        self.assertFalse(self.hold.exists())

    def test_failed_rollback_keeps_hold_and_blocks_another_switch(self):
        self.probe.wait.side_effect = [None, ReleaseError("wrong version"), ReleaseError("unavailable")]
        with self.assertRaisesRegex(ReleaseError, "Rollback unverified"):
            self.switch()
        self.assertEqual(self.old, self.current.resolve())
        self.assertTrue(self.hold.exists())
        self.service.reset_mock()
        with self.assertRaisesRegex(ReleaseError, "existing maintenance"):
            self.switch()
        self.service.assert_not_called()

    def test_first_install_failure_leaves_no_live_link(self):
        self.current.unlink()
        self.probe.wait.side_effect = ReleaseError("no login")
        with self.assertRaisesRegex(ReleaseError, "no login"):
            self.switch("browser", "first")
        self.assertFalse(self.current.is_symlink())
        self.service.assert_called_with("stop")
        self.assertTrue(self.hold.exists())

    def test_credentials_require_private_regular_file(self):
        path = self.root / "probe.json"
        path.write_text(json.dumps({"name": "probe", "password": "temporary"}))
        path.chmod(0o644)
        with self.assertRaises(ReleaseError):
            read_credentials(path)
        path.chmod(0o600)
        self.assertEqual(read_credentials(path)["name"], "probe")
        alias = self.root / "alias"
        alias.symlink_to(path)
        with self.assertRaises(OSError):
            read_credentials(alias)

    def test_settings_change_restores_previous_mode_on_rollback(self):
        original = ("MELLOROOS_ADMIN_ACCOUNTS=probe\nMELLOROOS_HISTORY_ACCOUNTS=\n"
                    "MELLOROOS_HISTORY_PATH=\nMELLOROOS_HISTORY_READ_ONLY=false\n")
        next_settings = original.replace("HISTORY_PATH=", "HISTORY_PATH=/var/lib/melloroos").replace(
            "HISTORY_ACCOUNTS=", "HISTORY_ACCOUNTS=probe")
        for name, contents in (("pilot.env", original), ("pilot.next.env", next_settings)):
            file = self.root / name
            file.write_text(contents)
            file.chmod(0o600)
        config = PilotConfig(self.root)
        self.probe.preflight.return_value = "browser"
        self.probe.credentials = {"name": "probe"}
        self.probe.wait.side_effect = [None, ReleaseError("bad package"), None]
        modes = []
        def check(action):
            if action == "start":
                modes.append(config.active.read_text())
        with self.assertRaisesRegex(ReleaseError, "bad package"):
            activate(self.root, self.new, "pilot", "upgrade", self.probe, check, config)
        self.assertEqual(modes, [next_settings, original])
        self.probe.wait.assert_called_with("a" * 40, "browser")
        self.assertFalse(self.hold.exists())

    def test_busy_queue_prevents_hold(self):
        probe = Probe("pilot.test", {"name": "probe"})
        queue = dict(held=False, extracting=False, activeRequests=0, unclaimed=0, counts={"queued": 1})
        probe.authenticated_status = Mock(return_value=({}, {"mode": "pilot", "queue": queue}))
        with self.assertRaisesRegex(ReleaseError, "queue finish"):
            activate(self.root, self.new, "pilot", "upgrade", probe, service=self.service)
        self.assertFalse(self.hold.exists())
        self.service.assert_not_called()

    def queue_fixture(self):
        settings = self.root / "pilot.env"
        settings.write_text("MELLOROOS_ADMIN_ACCOUNTS=probe\nMELLOROOS_HISTORY_ACCOUNTS=probe\n"
                            f"MELLOROOS_HISTORY_PATH={self.root}\nMELLOROOS_HISTORY_READ_ONLY=false\n")
        settings.chmod(0o600)
        store = self.root / "history-v1"
        objects = store / "objects"
        objects.mkdir(parents=True)
        self.run_record = dict(id="item", batch="batch", position=0, status="queued", personal=False,
                               engine="A"*64, configuration="B"*64, pdf="C"*64)
        for digest in ("B"*64, "C"*64):
            (objects / digest).write_bytes(b"fixture")
        self.db = sqlite3.connect(store / "history.db", isolation_level=None)
        self.addCleanup(self.db.close)
        self.db.executescript("""
            PRAGMA journal_mode=WAL;
            PRAGMA user_version=1;
            CREATE TABLE runs(account,id,batch,position,state,created,pdf,body);
        """)
        self.db.execute("INSERT INTO runs VALUES('owner','item','batch',0,'queued','today',?,?)",
                        ("C"*64, json.dumps(self.run_record)))
        self.probe = Probe("pilot.test", {"name": "probe"})
        self.probe.request = Mock(side_effect=lambda route, *args:
            {"readOnly": False, "lowSpace": False} if route == "/api/history/status" else
            {"rendered": "Release smoke control Synthetic rule only max_tax_rate"})

    @staticmethod
    def diagnostic(held=True, backup="verified", mode="pilot", **queue):
        fields = dict(held=held, state="held" if held else "idle", activeRequests=0, extracting=False,
                      unclaimed=0, drained=False, counts={"queued": 1})
        fields.update(queue)
        return ({"historyEnabled": True, "historyReadOnly": False},
                dict(mode=mode, queue=fields, checks={"workbook": True}, tools={"workflow-tools": True},
                     backup={"status": backup}, solePilot=True))

    def queue_switch(self, *statuses, mode="pilot"):
        self.probe.authenticated_status = Mock(side_effect=statuses)
        activate(self.root, self.new, mode, "queue", self.probe, self.service, PilotConfig(self.root))

    def test_queue_waits_for_document_before_restart(self):
        self.queue_fixture()
        busy = dict(state="processing", extracting=True, counts={"running": 1, "queued": 1})
        def stopping(action):
            self.assertTrue(self.hold.is_file())
            if action == "stop":
                self.assertEqual(self.probe.authenticated_status.call_count, 3)
        self.service.side_effect = stopping
        with patch("time.sleep") as sleep:
            self.queue_switch(self.diagnostic(False, **busy), self.diagnostic(**busy),
                              self.diagnostic(), self.diagnostic(resumeReady=True))
        sleep.assert_called_once_with(1)
        self.assertEqual(self.service.call_args_list, [call("stop"), call("start"), call("is-active")])
        self.assertEqual(self.new, self.current.resolve())
        self.assertFalse(self.hold.exists())

    def test_queue_rejects_incompatible_candidate_and_verifies_previous_without_new_field(self):
        self.queue_fixture()
        for candidate in (self.diagnostic(), self.diagnostic(resumeReady=False),
                          self.diagnostic(resumeReady=1), self.diagnostic(resumeReady=True, backup="stale")):
            with self.subTest(candidate=candidate), self.assertRaisesRegex(ReleaseError, "resume|backup"):
                self.queue_switch(self.diagnostic(False), self.diagnostic(), candidate, self.diagnostic())
            self.assertEqual(self.old, self.current.resolve())
            self.assertFalse(self.hold.exists())
            self.assertEqual(self.probe.authenticated_status.call_args_list[-1], call("a"*40))

    def test_queue_rejects_changes_during_restart_and_keeps_hold_if_rollback_cannot_restore_queue(self):
        self.queue_fixture()
        def change(action):
            if action == "start" and self.current.resolve() == self.new:
                self.db.execute("UPDATE runs SET body=?", (json.dumps(dict(self.run_record, engine="F"*64)),))
        self.service.side_effect = change
        with self.assertRaisesRegex(ReleaseError, "Rollback unverified"):
            self.queue_switch(self.diagnostic(False), self.diagnostic(),
                              self.diagnostic(resumeReady=True), self.diagnostic())
        self.assertEqual(self.old, self.current.resolve())
        self.assertTrue(self.hold.exists())

    def test_queue_preflight_requires_unstaged_pilot_and_quiet_browser(self):
        self.queue_fixture()
        for fields in (dict(mode="browser"), dict(backup="stale"), dict(activeRequests=1), dict(unclaimed=1),
                       dict(extracting=True), dict(counts=None), dict(counts={"uploading": 1}),
                       dict(counts={"running": 2}, extracting=True), dict(counts={"queued": -1})):
            with self.subTest(fields=fields), self.assertRaises(ReleaseError):
                self.queue_switch(self.diagnostic(False, **fields))
        with self.assertRaises(ReleaseError):
            self.queue_switch(mode="recovery")
        staged = self.root / "pilot.next.env"
        staged.write_bytes((self.root / "pilot.env").read_bytes())
        staged.chmod(0o600)
        with self.assertRaisesRegex(ReleaseError, "staged"):
            self.queue_switch()
        self.service.assert_not_called()
        self.assertFalse(self.hold.exists())

    def test_queue_requires_quiet_held_worker_or_times_out_before_stop(self):
        self.queue_fixture()
        for fields in (dict(state="waiting"), dict(activeRequests=1), dict(extracting=True),
                       dict(counts={"running": 1})):
            with self.subTest(fields=fields), patch("time.monotonic", side_effect=[0, 1199, 1200]), \
                    patch("time.sleep"), self.assertRaisesRegex(ReleaseError, "document"):
                self.queue_switch(self.diagnostic(False), self.diagnostic(**fields))
            self.assertFalse(self.hold.exists())
        for fields in (dict(unclaimed=1), dict(held=False), dict(counts={"uploading": 1}),
                       dict(counts={"queued": 2})):
            with self.subTest(fields=fields), self.assertRaises(ReleaseError):
                self.queue_switch(self.diagnostic(False), self.diagnostic(**fields))
            self.assertFalse(self.hold.exists())
        self.service.assert_not_called()

    def test_queue_requires_intact_shared_records_and_saved_objects(self):
        self.queue_fixture()
        for fields in (dict(personal=True), dict(id="wrong"), dict(status="running"), dict(pdf=None),
                       dict(configuration="D"*64), dict(engine="unavailable")):
            self.db.execute("UPDATE runs SET body=?", (json.dumps(dict(self.run_record, **fields)),))
            with self.subTest(fields=fields), self.assertRaises(ReleaseError):
                self.queue_switch(self.diagnostic(False), self.diagnostic())
            self.assertFalse(self.hold.exists())
        self.service.assert_not_called()

    def test_retry_budget_and_version_gate(self):
        probe = Probe("pilot.test", {"name": "probe"})
        with patch.object(probe, "check", side_effect=Waiting("busy")) as check, \
                patch("time.monotonic", side_effect=[1, 1, 2, 4]), patch("time.sleep"):
            with self.assertRaisesRegex(ReleaseError, "busy"):
                probe.wait("c"*40, "pilot", seconds=3)
            self.assertEqual(check.call_count, 2)
        probe.cookie = "fixture"
        probe.request = Mock(side_effect=[{"requireLogin": True, "name": "probe", "admin": True,
                                           "lookupSource": "workbook"}, None, {"release": "a" * 40}])
        with self.assertRaisesRegex(ReleaseError, "running revision"):
            probe.check("b" * 40, "pilot", False)

    def test_unverified_backups_only_allow_probe_account(self):
        probe = Probe("pilot.test", {"name": "probe"})
        probe.cookie = "fixture"
        probe.request = Mock(side_effect=[
            {"requireLogin": True, "name": "probe", "admin": True, "historyEnabled": True,
             "historyReadOnly": False, "lookupSource": "workbook"}, None,
            {"release": "c" * 40, "queue": {"held": True, "drained": True, "counts": {}},
             "mode": "pilot", "checks": {"workbook": True}, "tools": {"workflow-tools": True},
             "backup": {"status": "stale"}, "solePilot": False},
            {"readOnly": False, "lowSpace": False},
            {"rendered": "Release smoke control Synthetic rule only max_tax_rate"}])
        with self.assertRaisesRegex(ReleaseError, "verified backup"):
            probe.check("c" * 40, "pilot", False)
