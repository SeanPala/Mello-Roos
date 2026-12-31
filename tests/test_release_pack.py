"""Regression tests for incomplete publishes and unusable packed commands."""
import importlib.util
import json
from pathlib import Path
from subprocess import CompletedProcess
import tempfile
import unittest
from unittest.mock import patch


path = Path(__file__).resolve().parents[1] / "scripts" / "check-release.py"
spec = importlib.util.spec_from_file_location("check_release", path)
check = importlib.util.module_from_spec(spec)
spec.loader.exec_module(check)


class ReleasePackTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name).resolve()

    def test_linux_publish_requires_complete_assets_and_native_tools(self):
        for name in (*check.REQUIRED, *("wwwroot/" + asset for asset in check.WEB_ASSETS)):
            file = self.root / name
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_text("fixture")
        (self.root / "MelloRoos.Web.deps.json").write_text('{"runtimeTarget":{"name":"test/linux-x64"}}')
        for name in ("MelloRoos.Web", "libe_sqlite3.so", "cfd-review", "workflow-tools"):
            binary = self.root / name
            binary.write_bytes(b"\x7fELF\x02\x01" + bytes(12) + b"\x3e\x00")
            binary.chmod(0o700)
        check.check_assets(self.root, True, False)

        for name in ("baml_src/staged/extraction_prompt.baml", "scripts/history_backup.py",
                     "wwwroot/history.js", "libe_sqlite3.so", "workflow-tools"):
            file = self.root / name
            backup = file.rename(file.with_suffix(".disabled"))
            with self.subTest(name=name), self.assertRaisesRegex(ValueError, file.name):
                check.check_assets(self.root, True, False)
            backup.rename(file)
        (self.root / "workflow-tools").write_text("macOS")
        with self.assertRaisesRegex(ValueError, "Linux x86-64"):
            check.check_assets(self.root, True, False)

    def test_rejects_missing_english_and_packed_workflow_regressions(self):
        def invoke(args, **options):
            self.assertEqual(set(options["env"]), {"PATH", "HOME", "TMPDIR", "LANG"})
            self.assertEqual(options["cwd"], str(self.root))
            stdout = ""
            if args[0] == "tesseract":
                stdout = language
            elif args[0] == self.root / "cfd-review":
                self.assertEqual(args[1:], ("--help",))
                stdout = "function ExtractCfdRateReview("
            elif args[0] == self.root / "workflow-tools":
                if args[1] == "--help":
                    stdout = "\n".join(f"  {name}  function {name}(" for name in workflows)
                else:
                    self.assertIn(args[1], ("PreviewConfigured", "ReplayConfigured"))
                    self.assertEqual(args[2], "--json-args")
                    data = json.loads(Path(args[3].removeprefix("@")).read_text())
                    if args[1] == "PreviewConfigured":
                        stdout = json.dumps(" ".join(data.values()) + schema)
                    else:
                        stdout = data["reply"] if replay else "{}"
            return CompletedProcess(args, 0, stdout)

        language, workflows, schema, replay = "eng\n", check.WORKFLOWS, "max_tax_rate", True
        with patch.object(check.subprocess, "run", side_effect=invoke):
            check.check_tools(self.root, True, str(self.root))
            replay = False
            with self.assertRaisesRegex(ValueError, "ReplayConfigured"):
                check.check_tools(self.root, True, str(self.root))
            schema = ""
            with self.assertRaisesRegex(ValueError, "PreviewConfigured"):
                check.check_tools(self.root, True, str(self.root))
            for name in ("RunSchedules", "RunRates"):
                workflows = check.WORKFLOWS - {name}
                with self.subTest(name=name), self.assertRaisesRegex(ValueError, name):
                    check.check_tools(self.root, True, str(self.root))
            language = "fra\n"
            with self.assertRaisesRegex(ValueError, "English"):
                check.check_tools(self.root, True, str(self.root))


if __name__ == "__main__":
    unittest.main()
