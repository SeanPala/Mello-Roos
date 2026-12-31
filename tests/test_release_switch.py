"""No systemd, network, provider or live accounts. Exercise the real symlink code."""
import json
from pathlib import Path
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
