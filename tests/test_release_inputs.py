import importlib.util
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

root = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("inputs", root / "scripts/release-inputs.py")
inputs = importlib.util.module_from_spec(spec)
spec.loader.exec_module(inputs)


class ReleaseInputTests(unittest.TestCase):
    def test_pinned_git_tree_export_ignores_the_checkout_and_excluded_files(self):
        # A throwaway bare object database with a tree only. No commits or remotes.
        with tempfile.TemporaryDirectory() as directory:
            temp = Path(directory).resolve()
            source, repo, output = temp / "source", temp / "objects", temp / "output"
            inputs.export(root, source)
            env = dict(PATH=os.environ["PATH"], HOME=str(temp), GIT_CONFIG_NOSYSTEM="1")
            subprocess.run(["git", "init", "--quiet", "--bare", repo], cwd=temp, env=env, check=True)
            (source / "example.pdf").write_text("synthetic excluded content")
            git = ["git", "--git-dir", repo, "--work-tree", source]
            files = sorted(inputs.inventory(source) | {inputs.MANIFEST, "example.pdf"})
            subprocess.run([*git, "update-index", "--add", "--stdin"], cwd=source, env=env,
                           input="\n".join(files) + "\n", text=True, check=True)
            tree = subprocess.check_output([*git, "write-tree"], cwd=source, env=env, text=True).strip()
            (source / "web/Program.cs").write_text("unreviewed changes")
            inputs.export_commit(repo, tree, output)
            self.assertFalse((output / "example.pdf").exists())
            self.assertEqual((output / "web/Program.cs").read_bytes(), (root / "web/Program.cs").read_bytes())

    def test_exclusions(self):
        for name in ("data/clients.json", "tmp/session.cs", "output/private.js", "web/obj/build.cs",
                     "web/bin/run.js", "tests/data/user.js", "deploy/model.env", "deploy/probe.json",
                     "Reference-Docs/document.pdf", ".scratch/research.js", "tests/../tmp/template.py",
                     "web/wwwroot/credentials.json", "web/wwwroot/history-v1/objects/file.js"):
            self.assertFalse(inputs.selected(name), name)
        for name in ("web/History/HistoryWorker.cs", "web/wwwroot/workflow.js",
                     "baml_src/staged/extraction.baml", "deploy/melloroos-history-backup.timer",
                     "scripts/history_backup.py", "tests/history-recovery.cjs", "docs/shared-review.md"):
            self.assertTrue(inputs.selected(name), name)

    def test_clean_export_detects_edits_missing_inputs_links_and_added_source(self):
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory).resolve() / "source"
            inputs.export(root, target)
            exported = {p.relative_to(target).as_posix() for p in target.rglob("*") if p.is_file()}
            self.assertEqual(exported, inputs.inventory(root) | {inputs.MANIFEST})
            new = target / "web/NewSource.cs"
            new.write_text("fixture")
            with self.assertRaisesRegex(ValueError, "mismatch"):
                inputs.verify(target)
            new.unlink()
            worker = target / "web/History/HistoryWorker.cs"
            worker.write_text("changed")
            with self.assertRaisesRegex(ValueError, "mismatch"):
                inputs.verify(target)
            worker.unlink()
            with self.assertRaisesRegex(ValueError, "Missing"):
                inputs.verify(target)
            worker.symlink_to(root / "web/History/HistoryWorker.cs")
            with self.assertRaisesRegex(ValueError, "linked"):
                inputs.verify(target)
