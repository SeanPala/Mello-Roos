"""Hash, verify and export only the reviewed Mello-Roos Linux release sources."""
import argparse
from hashlib import sha256
import io
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile

ROOT = Path(__file__).resolve().parents[1]
MANIFEST = "deploy/release-inputs.sha256"
FILES = set("""
.gitignore .github/workflows/linux-smoke.yml CONTEXT.md STACK.md
baml.toml catalog/calculation_types.json finder/ActiveRmaFinder.cs src/rates.json
deploy/README.md deploy/Caddyfile deploy/melloroos.service deploy/model.env.example
deploy/backup.env.example deploy/pilot.env.example deploy/melloroos-history-backup.service deploy/melloroos-history-backup.timer
deploy/melloroos-history-backup-check.service deploy/melloroos-history-backup-check.timer
docs/current-cfd-extraction-contract.md docs/index-refinement.md docs/review-parity.md
docs/shared-review.md docs/history-recovery.md
scripts/check-history-offline.sh scripts/check-release.py scripts/deploy-gcp-vm.sh
scripts/export_cfd_rate_review.py scripts/history_backup.py scripts/pack-review.sh
scripts/release-inputs.py scripts/release_switch.py
web/Admin.html web/wwwroot/vendor/pdf-lib/LICENSE.md
""".split())
SUFFIXES = {
    "src": {".cs", ".csproj"},
    "web": {".cs", ".csproj"},
    "web/wwwroot": {".js", ".css", ".html"},
    "baml_src": {".baml"},
    "tests": {".cs", ".csproj", ".py", ".js", ".cjs"},
}


def selected(name):
    path = Path(name)
    if not re.fullmatch(r"[a-zA-Z0-9._/-]+", name) or path.is_absolute() or ".." in path.parts:
        return False
    if name in FILES:
        return True
    if any(part in {"bin", "obj", "data", "tmp", "output", "history-v1", "__pycache__"}
           or part.startswith(".") for part in path.parts):
        return False
    return any(name.startswith(prefix + "/") and path.suffix in extensions
               for prefix, extensions in SUFFIXES.items())


def inventory(root):
    names = FILES.copy()
    for folder in ("src", "web", "tests", "baml_src"):
        for path in (root / folder).rglob("*"):
            name = path.relative_to(root).as_posix()
            if selected(name):
                names.add(name)
    return names


def regular(root, name):
    path = root / name
    if path.resolve() != path or not path.is_file():
        raise ValueError("Missing or linked release input: " + name)
    return path


def checksums(root):
    return "".join(sha256(regular(root, name).read_bytes()).hexdigest() + "  " + name + "\n"
                   for name in sorted(inventory(root)))


def verify(root):
    expected = regular(root, MANIFEST).read_text(encoding="utf8")
    for line in expected.splitlines():
        name = line[66:]
        if not selected(name):
            raise ValueError("Unexpected path in release manifest")
        if not (root / name).is_file():
            raise ValueError("Missing release input: " + name)
    actual = checksums(root)
    if expected != actual:
        changed = set(expected.splitlines()) ^ set(actual.splitlines())
        paths = {line[66:] for line in changed if selected(line[66:])}
        raise ValueError("Release manifest mismatch. Review paths before refresh: " + ", ".join(sorted(paths)))
    print(f"PASS {len(actual.splitlines())} verified release inputs")


def export(root, output):
    verify(root)
    output.mkdir()
    for name in sorted(inventory(root) | {MANIFEST}):
        dest = output / name
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy(regular(root, name), dest)
    verify(output)


def export_commit(repo, sha, output):
    # Pull blobs from the selected Git tree. Never build the mutable checkout or
    # extract unrelated repository content such as the reference PDFs.
    if not re.fullmatch("[a-f0-9]{40}", sha):
        raise ValueError("Expected a full Git SHA")
    def git(*args):
        return subprocess.check_output(["git", "-C", repo, *args])
    names = FILES | {MANIFEST}
    tree = git("ls-tree", "--name-only", "-r", "-z", sha, "--", "src", "web", "baml_src", "tests")
    names.update(name for name in tree.decode().split("\0") if selected(name))
    archive = git("archive", "--format=tar", sha, "--", *sorted(names))
    output.mkdir()
    with tarfile.open(fileobj=io.BytesIO(archive)) as tar:
        for member in tar:
            if member.isdir():
                continue
            if not member.isfile() or member.name not in names:
                raise ValueError("Unexpected Git archive entry")
            dest = output / member.name
            dest.parent.mkdir(parents=True, exist_ok=True)
            with dest.open("xb") as handle:
                shutil.copyfileobj(tar.extractfile(member), handle)
            dest.chmod(0o755 if member.mode & 0o111 else 0o644)
    verify(output)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    actions = parser.add_subparsers(dest="operation", required=True)
    for name in ("verify", "refresh", "list"):
        actions.add_parser(name)
    actions.add_parser("export").add_argument("output", type=Path)
    commit = actions.add_parser("export-commit")
    commit.add_argument("repo", type=Path)
    commit.add_argument("sha")
    commit.add_argument("output", type=Path)
    args = parser.parse_args()
    if args.operation == "list":
        print("\n".join(sorted(inventory(ROOT) | {MANIFEST})))
    elif args.operation == "verify":
        verify(ROOT)
    elif args.operation == "refresh":
        (ROOT / MANIFEST).write_text(checksums(ROOT), encoding="utf8")
    elif args.operation == "export":
        export(ROOT, args.output.resolve())
    else:
        export_commit(args.repo, args.sha, args.output.resolve())


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, subprocess.CalledProcessError, tarfile.TarError) as error:
        sys.exit(str(error))
