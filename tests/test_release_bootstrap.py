"""Simulate only the host bootstrap in a private tree with an allowlisted fake PATH."""
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest


SOURCE = Path(__file__).resolve().parents[1] / "scripts/deploy-gcp-vm.sh"


class BootstrapTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        root = self.root = Path(directory.name).resolve()
        (root / "source/.git").mkdir(parents=True)
        self.bootstrap = root / "reviewed.sh"
        # The installed script keeps its root-only and Linux-only restrictions.
        script = SOURCE.read_text().replace("readonly root=/opt/melloroos", 'readonly root="$FIXTURE"')
        self.bootstrap.write_text(script.replace("$EUID -ne 0", "0 -ne 0"))
        tools = root / "tools"
        tools.mkdir()
        for cmd in ("grep", "cmp", "mkdir", "mktemp", "rm", "chmod", "date", "find", "cp", "diff"):
            (tools / cmd).symlink_to(shutil.which(cmd))
        stubs = {
            "uname": 'if [ "$1" = -s ]; then echo Linux; else echo x86_64; fi',
            "realpath": 'echo "$1"',
            "flock": "exit 0",
            "git": """
if [ "$1" = check-ref-format ]; then exit 0; fi
[ "$1" = -C ] && [ "$2" = "$FIXTURE/source" ] || exit 8
case "$3" in
 remote) echo git@github.com:SeanPala/Mello-Roos.git ;;
 fetch) [ "$6" = refs/heads/topic ] || exit 8 ;;
 rev-parse) echo "$TIP" ;;
 show) case "$4" in
   *:scripts/deploy-gcp-vm.sh) if [ "$FAIL" = stale ]; then echo old; else /bin/cat "$FIXTURE/reviewed.sh"; fi ;;
   *:scripts/release-inputs.py) echo fixture ;;
   *) exit 8 ;;
 esac ;;
 *) exit 8 ;;
esac""",
            "systemctl": """
[ "$1" = show ] || exit 8
echo MELLOROOS_MAINTENANCE_FILE=/opt/melloroos/maintenance /etc/melloroos/pilot.env""",
            "dotnet": 'if [ "$1" = --list-sdks ]; then echo 10.0.400; else for output do :; done; mkdir "$output"; fi',
            "baml": "exit 0",
            "install": 'mkdir -p "$4"',
            "python3": """
case "$3" in
 */inputs.py) mkdir "$7" "$7/scripts"; echo 'echo pack >> "$FIXTURE/trace"' > "$7/scripts/pack-review.sh" ;;
 scripts/release_switch.py) echo "switch $6 $7" >> "$FIXTURE/trace" ;;
 *) exit 8 ;;
esac""",
            "bash": 'exec /bin/bash "$@"',
            "mv": 'exec /bin/mv "$2" "$3"',
            "runuser": """
if [ "${8:-}" = --help ]; then
  [ "$2" = melloroos ] && [ -x "$7" ] || exit 8
  echo previous-check >> "$FIXTURE/trace"
  echo 'function ExtractCfdRateReview('
  exit 0
fi
[ "$2" = melloroos ] && [ "$4" = env ] && [ "$5" = -i ] && [ "${12}" = --linux-x64 ] || exit 8
echo service-check >> "$FIXTURE/trace"
[ "$FAIL" != service ]""",
        }
        for name, script in stubs.items():
            file = tools / name
            file.write_text("#!/bin/sh\nset -eu\n" + script + "\n")
            file.chmod(0o700)

    def simulate(self, fail="", mode="browser", transition="--legacy-drained"):
        env = dict(FIXTURE=str(self.root), PATH=str(self.root / "tools"), FAIL=fail,
                   TIP=("b" if fail == "moved" else "a") * 40)
        result = subprocess.run(["/bin/bash", self.bootstrap, "topic", "a"*40, "pilot.test", mode,
                                 transition], cwd=self.root, env=env, capture_output=True, text=True)
        trace = self.root / "trace"
        return result, trace.read_text().splitlines() if trace.exists() else []

    def test_moved_tip_and_stale_bootstrap_stop_before_packaging(self):
        for fail, reason in [("moved", "Branch tip"), ("stale", "reviewed bootstrap")]:
            result, trace = self.simulate(fail)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn(reason, result.stderr)
            self.assertFalse(trace)

    def test_switch_only_after_service_account_checks(self):
        result, trace = self.simulate()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(trace, ["pack", "service-check", "switch browser legacy"])

    def test_packaged_verification_failure_never_switches(self):
        result, trace = self.simulate("service")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(trace, ["pack", "service-check"])

    def previous(self):
        old = self.root / "releases" / "old"
        (old / "baml_src").mkdir(parents=True)
        (old / "baml_src/original.baml").write_text("original")
        (old / "baml.toml").write_text("original")
        (old / "release.sha").write_text("b" * 40)
        (old / "cfd-review").write_text("original executable")
        (old / "cfd-review").chmod(0o755)
        (self.root / "current").symlink_to(old)
        return old

    def test_queue_switch_keeps_previous_baseline(self):
        self.previous()
        result, trace = self.simulate(mode="pilot", transition="--resume-queue")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(trace, ["pack", "service-check", "previous-check", "switch pilot queue"])
        compat, = (self.root / "releases").glob("release-*/previous-baseline")
        self.assertEqual((compat / "cfd-review").read_text(), "original executable")
        self.assertEqual((compat / "baml_src/original.baml").read_text(), "original")

    def test_queue_switch_refuses_wrong_mode_or_linked_program(self):
        result, trace = self.simulate(transition="--resume-queue")
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(trace)
        old = self.previous()
        (old / "untrusted").symlink_to(old / "cfd-review")
        result, trace = self.simulate(mode="pilot", transition="--resume-queue")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(trace, ["pack"])
