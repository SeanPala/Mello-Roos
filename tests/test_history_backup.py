"""History recovery and retention on a temporary filesystem, with no service."""
from contextlib import closing, redirect_stdout
import datetime as dt
import hashlib
import io
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from scripts import history_backup as backup


class HistoryBackupTests(unittest.TestCase):
    def setUp(self):
        home = tempfile.TemporaryDirectory()
        self.addCleanup(home.cleanup)
        self.root = Path(home.name).resolve()
        self.live = self.root / "history-v1"
        self.objects = self.live / "objects"
        self.destination = self.root / "off-host"
        self.destination.mkdir(mode=0o700)
        self.live.mkdir(mode=0o700)
        self.objects.mkdir(mode=0o700)
        self.content = b"only the first day"
        self.name = hashlib.sha256(self.content).hexdigest().upper()
        (self.objects / self.name).write_bytes(self.content)
        with closing(sqlite3.connect(self.live / "history.db")) as db:
            db.executescript("""
                PRAGMA user_version=1;
                PRAGMA journal_mode=WAL;
                CREATE TABLE runs(body TEXT);
                CREATE TABLE records(kind TEXT,body TEXT);
            """)
            db.execute("INSERT INTO runs VALUES(?)", (json.dumps({
                "pdf": self.name, "versions": [], "candidates": [],
            }),))
            db.commit()

    def snapshot(self, hours_ago):
        result = backup.backup(self.live, self.destination)
        timestamp = dt.datetime.now(backup.UTC) - dt.timedelta(hours=hours_ago)
        meta = result / "manifest.json"
        meta.write_text(json.dumps({**json.loads(meta.read_text()), "at": timestamp.isoformat()}))
        return result.rename(self.destination / timestamp.strftime("history-%Y%m%dT%H%M%S%fZ"))

    def test_previous_day_survives_a_damaged_latest_copy(self):
        prior = self.snapshot(24)
        latest = self.snapshot(0)
        (latest / "objects" / self.name).unlink()
        target = self.root / "isolated"
        with self.assertRaises(ValueError):
            backup.restore(latest, target)
        self.assertFalse(target.exists())
        backup.restore(prior, target)
        self.assertEqual((target / "objects" / self.name).read_bytes(), self.content)
        self.assertEqual(backup.digest(target / "history.db"), backup.verify(prior)["database"])

    def test_stale_alarm_and_expiry_leave_live_and_recent_sets_intact(self):
        expired = self.snapshot(32 * 24)
        recent = self.snapshot(29 * 24)
        yesterday = self.snapshot(27)
        with patch.object(sys, "argv", ["history_backup.py", "check", str(self.destination)]), \
                patch("os.umask"), redirect_stdout(io.StringIO()):
            with self.assertRaisesRegex(ValueError, "stale"):
                backup.main()
            today = self.snapshot(0)
            backup.main()
        backup.prune(self.destination, 30)
        self.assertFalse(expired.exists())
        for keep in (recent, yesterday, today):
            self.assertEqual(backup.verify(keep)["objects"], [self.name])
        self.assertTrue((self.objects / self.name).exists())

    def test_interrupted_copy_publishes_nothing_and_retains_previous_backup(self):
        prior = self.snapshot(24)
        with patch.object(backup.shutil, "copyfile", side_effect=OSError("out of space")):
            with self.assertRaises(OSError):
                backup.backup(self.live, self.destination)
        self.assertEqual(list(self.destination.iterdir()), [prior])
        self.assertEqual(backup.verify(prior)["objects"], [self.name])

    def test_live_write_after_freeze_cannot_change_the_backup(self):
        # Write between the database image and copying its first object.
        copy = backup.shutil.copyfile

        def write_after_snapshot(original, target):
            if original.name == "history.db":
                with closing(sqlite3.connect(self.live / "history.db")) as db:
                    db.execute("INSERT INTO runs VALUES(?)", (json.dumps({"versions": [], "candidates": []}),))
                    db.commit()
            return copy(original, target)

        with patch.object(backup.shutil, "copyfile", side_effect=write_after_snapshot):
            snapshot = backup.backup(self.live, self.destination)
        with backup.database(self.live / "history.db") as db:
            self.assertEqual(db.execute("SELECT count(*) FROM runs").fetchone(), (2,))
        with backup.database(snapshot / "history.db") as db:
            self.assertEqual(db.execute("SELECT count(*) FROM runs").fetchone(), (1,))
        self.assertEqual(backup.verify(snapshot)["objects"], [self.name])

    def test_referenced_workflows_evidence_and_feedback_survive(self):
        def put(value):
            content = json.dumps(value).encode()
            name = hashlib.sha256(content).hexdigest().upper()
            (self.objects / name).write_bytes(content)
            return name

        catalog = put("catalog")
        config = put({"catalog": catalog})
        run = {"configuration": config, "pdf": self.name, "importedDraft": put("draft"),
               "originalPrediction": put("prediction"),
               "snapshot": {"pdf": self.name, "text": put("text"), "metadata": put("metadata")},
               "versions": [{"content": put("review")}],
               "candidates": [{"raw": put("raw"), "result": put("validated"), "assessment": put("estimate")}],
               "events": [{"kind": "Prior evidence estimate", "detail": {"assessment": put("previous")}}]}
        with closing(sqlite3.connect(self.live / "history.db")) as db:
            db.execute("UPDATE runs SET body=?", (json.dumps(run),))
            db.execute("INSERT INTO records VALUES('feedback/x', ?)", (json.dumps({"assisted": put("feedback")}),))
            db.execute("INSERT INTO records VALUES('comparison', ?)", (json.dumps({"content": put("comparison")}),))
            db.commit()
        expected = sorted(p.name for p in self.objects.iterdir())
        put("unused object")
        snapshot = backup.backup(self.live, self.destination)
        self.assertEqual(backup.verify(snapshot)["objects"], expected)
        (snapshot / "objects" / catalog).unlink()
        with self.assertRaises(ValueError):
            backup.verify(snapshot)

    def test_invalid_or_unmatched_snapshot_date_cannot_satisfy_check(self):
        future = self.snapshot(-2)
        with self.assertRaisesRegex(ValueError, "future"):
            backup.latest(self.destination)
        meta = future / "manifest.json"
        meta.write_text(json.dumps({**json.loads(meta.read_text()), "at": dt.datetime.now(backup.UTC).isoformat()}))
        with self.assertRaisesRegex(ValueError, "disagree"):
            backup.latest(self.destination)

    def test_invalid_revision_reference_prevents_publication(self):
        with closing(sqlite3.connect(self.live / "history.db")) as db:
            db.execute("UPDATE runs SET body=?", (json.dumps({"versions": [{"content": None}], "candidates": []}),))
            db.commit()
        with self.assertRaisesRegex(ValueError, "Invalid artifact"):
            backup.backup(self.live, self.destination)
        self.assertEqual(list(self.destination.iterdir()), [])

    def test_sidecars_and_incomplete_retention_set_prevent_expiry(self):
        prior = self.snapshot(40 * 24)
        damaged = self.snapshot(24)
        latest = self.snapshot(0)
        (damaged / "history.db-wal").write_bytes(b"unexpected")
        with self.assertRaisesRegex(ValueError, "unexpected"):
            backup.prune(self.destination, 30)
        self.assertTrue(prior.exists())
        (latest / "objects" / "other").write_bytes(b"extra")
        with self.assertRaisesRegex(ValueError, "unexpected"):
            backup.verify(latest)

    @unittest.skipUnless(os.name == "posix", "Unix deployment")
    def test_snapshot_and_restore_reject_links(self):
        snapshot = self.snapshot(0)
        link = self.root / "target"
        link.symlink_to(self.root / "absent", target_is_directory=True)
        with self.assertRaises(ValueError):
            backup.restore(snapshot, link)
        (snapshot / "objects").rename(self.root / "moved")
        (snapshot / "objects").symlink_to(self.objects, target_is_directory=True)
        with self.assertRaises(ValueError):
            backup.verify(snapshot)
        (self.objects / self.name).unlink()
        (self.objects / self.name).symlink_to(self.root / "moved" / self.name)
        with self.assertRaises(ValueError):
            backup.backup(self.live, self.destination)

    @unittest.skipUnless(os.name == "posix", "Unix deployment")
    def test_mounted_operations_pin_source_check_freshness_and_record_failure(self):
        marker = self.live / backup.MARKER
        with patch.dict(os.environ, {"MELLOROOS_BACKUP_SOURCE": ""}):
            with self.assertRaisesRegex(ValueError, "MELLOROOS_BACKUP_SOURCE"):
                backup.mounted(self.live, self.destination, create=True)
            self.assertEqual(json.loads(marker.read_text())["status"], "failed")
            self.assertIsNone(json.loads(marker.read_text())["snapshotAt"])
        with patch.dict(os.environ, {"MELLOROOS_BACKUP_SOURCE": "approved"}), \
                patch.object(subprocess, "run") as run:
            run.return_value = subprocess.CompletedProcess([], 0, stdout="wrong")
            with self.assertRaisesRegex(ValueError, "missing or changed"):
                backup.mounted(self.live, self.destination, create=True)
            run.return_value = subprocess.CompletedProcess([], 0, stdout="approved\n")
            with self.assertRaisesRegex(ValueError, "shares a filesystem"):
                backup.mounted(self.live, self.destination, create=True)
        self.assertEqual(list(self.destination.iterdir()), [])
        # Substitute only the otherwise real mount identity and device checks.
        with patch.object(backup, "require_mount"):
            snapshot = backup.mounted(self.live, self.destination, create=True, expire=True)
            self.assertEqual(json.loads(marker.read_text())["status"], "verified")
            verified = backup.mounted(self.live, self.destination)
            self.assertEqual(verified["at"], json.loads(marker.read_text())["snapshotAt"])
            with patch.object(backup, "latest", side_effect=ValueError("post-publication check failed")):
                with self.assertRaisesRegex(ValueError, "post-publication"):
                    backup.mounted(self.live, self.destination, create=True)
            self.assertEqual(verified["at"], json.loads(marker.read_text())["snapshotAt"])
            self.assertEqual(json.loads(marker.read_text())["status"], "failed")
            # A new successful mounted backup is needed before checks can pass.
            with self.assertRaisesRegex(ValueError, "does not match"):
                backup.mounted(self.live, self.destination)
            snapshot = backup.mounted(self.live, self.destination, create=True)
            verified = backup.mounted(self.live, self.destination)
            (snapshot / "objects" / self.name).write_bytes(b"corrupt")
            with self.assertRaisesRegex(ValueError, "Damaged"):
                backup.mounted(self.live, self.destination)
            failed = json.loads(marker.read_text())
            self.assertEqual(failed["status"], "failed")
            self.assertEqual(failed["snapshotAt"], verified["at"])
            self.assertEqual(failed["database"], verified["database"])
            self.assertEqual(marker.stat().st_mode & 0o077, 0)

    @unittest.skipUnless(os.name == "posix", "Unix deployment")
    def test_unpinned_local_snapshot_does_not_claim_mounted_protection(self):
        self.snapshot(0)
        marker = self.live / backup.MARKER
        self.assertFalse(marker.exists())
        with patch.object(backup, "require_mount"), self.assertRaisesRegex(ValueError, "does not match"):
            backup.mounted(self.live, self.destination)
        self.assertEqual(json.loads(marker.read_text())["status"], "failed")

    @unittest.skipUnless(os.name == "posix", "Unix deployment")
    def test_preflight_checks_space_and_sync_before_copy(self):
        with patch.object(backup, "require_mount"), patch.object(backup.shutil, "disk_usage") as usage:
            usage.return_value.free = 0
            with self.assertRaisesRegex(ValueError, "scratch space"):
                backup.preflight(self.live, self.destination)
            usage.return_value.free = 10**9
            with patch.object(backup, "flush", side_effect=OSError("no sync")):
                with self.assertRaises(OSError):
                    backup.preflight(self.live, self.destination)
        self.assertEqual(list(self.destination.iterdir()), [])

    @unittest.skipUnless(os.name == "posix", "Unix deployment")
    def test_restore_drill_reports_aggregates_and_removes_scratch(self):
        snapshot = self.snapshot(48)
        scratch = self.root / "scratch"
        scratch.mkdir(mode=0o700)
        report = backup.drill(snapshot, scratch)
        self.assertEqual(report["database"], backup.digest(snapshot / "history.db"))
        self.assertEqual(report["status"], "verified")
        self.assertEqual(report["runs"], 1)
        self.assertEqual(report["sources"], 1)
        self.assertNotIn(self.name, json.dumps(report))
        self.assertEqual(list(scratch.iterdir()), [])
        with self.assertRaises(ValueError):
            backup.drill(snapshot, self.live)
        (snapshot / "objects" / self.name).write_bytes(b"damaged")
        with self.assertRaises(ValueError):
            backup.drill(snapshot, scratch)
        self.assertEqual(list(scratch.iterdir()), [])
