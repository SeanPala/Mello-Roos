"""Check a published web release, without provider credentials or inference."""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile


WORKFLOWS = {
    "PreviewConfigured", "ReplayConfigured", "RunConfigured", "RunSchedules", "RunRates",
    "RunProposal", "RunChargeCheck", "RunTableReader", "RunSuggestion", "RunInventory", "RunIndex",
}

# Keep these expectations independent from pack-review.sh and the build project.
REQUIRED = (
    "MelloRoos.Web", "MelloRoos.Web.dll", "MelloRoos.Web.deps.json", "MelloRoos.Web.runtimeconfig.json",
    "MelloRoos.dll", "Microsoft.Data.Sqlite.dll", "SQLitePCLRaw.batteries_v2.dll",
    "SQLitePCLRaw.core.dll", "SQLitePCLRaw.provider.e_sqlite3.dll",
    "scripts/export_cfd_rate_review.py", "scripts/history_backup.py", "scripts/check-release.py",
    "catalog/calculation_types.json", "baml.toml",
    "baml_src/cfd_rate_extract_prompt.baml", "baml_src/comparison_prompt.baml",
    "baml_src/index_refinement_prompt.baml", "baml_src/workflow.baml", "baml_src/workflow_prompt.baml",
    "baml_src/staged/extraction.baml", "baml_src/staged/extraction_prompt.baml",
)
WEB_ASSETS = (
    "app.css", "batch-report.js", "cfd-review.html", "cfd-review.js", "comparison.css", "comparison.js",
    "escalation-review.js", "extraction-comparison.js", "history.css", "history.js", "index.html",
    "index-refinement.js", "login.html", "model-settings.js", "pdf-page-count-worker.js", "pdf-page-count.js",
    "rate-review.js", "review-store.js", "source-page-log.js", "source-review.js", "sql-preview.js",
    "vendor/pdf-lib/pdf-lib-1.17.1.min.js", "workflow-graph.js", "workflow.css", "workflow.js",
)


def require_file(root, name):
    path = root / name
    if (path.resolve() != path or not path.is_file() or not os.access(path, os.R_OK)
            or path.stat().st_size == 0):
        raise ValueError(f"Missing, linked, empty or unreadable release file: {name}")
    return path


def require_linux_binary(path):
    with path.open("rb") as stream:
        header = stream.read(20)
    # ELF64, little endian, EM_X86_64. A macOS pack cannot ride a Linux cross-publish.
    if header[:6] != b"\x7fELF\x02\x01" or header[18:20] != b"\x3e\x00":
        raise ValueError(f"Expected a Linux x86-64 binary: {path.name}")


def check_assets(root, linux_x64, assets_only):
    for name in REQUIRED:
        require_file(root, name)
    for name in WEB_ASSETS:
        require_file(root, "wwwroot/" + name)
    target = json.loads((root / "MelloRoos.Web.deps.json").read_text())["runtimeTarget"]["name"]
    if linux_x64 and not target.endswith("/linux-x64"):
        raise ValueError("Expected dotnet publish -r linux-x64")
    if linux_x64 or target.endswith("/linux-x64"):
        require_linux_binary(root / "MelloRoos.Web")
        require_linux_binary(require_file(root, "libe_sqlite3.so"))
    elif "/" not in target:  # Portable publish used by the local offline suite.
        require_linux_binary(require_file(root, "runtimes/linux-x64/native/libe_sqlite3.so"))
    if assets_only:
        return
    for name in ("cfd-review", "workflow-tools"):
        path = require_file(root, name)
        if not os.access(path, os.X_OK):
            raise ValueError(f"Missing execution permission: {name}")
        if linux_x64 or target.endswith("/linux-x64"):
            require_linux_binary(path)


def check_tools(root, linux_x64, scratch):
    # Never inherit model keys, shell profiles, or an installed BAML CLI. Exercise
    # the same @file argument format and private working directory as WorkflowBaml.
    env = {"HOME": scratch, "TMPDIR": scratch, "PATH": "/usr/bin:/bin", "LANG": "C.UTF-8"}

    def run(*args):
        result = subprocess.run(args, cwd=scratch, env=env, timeout=45, check=True,
                                stdin=subprocess.DEVNULL, capture_output=True, encoding="utf-8")
        return result.stdout

    if linux_x64:
        for tool in ("pdfinfo", "pdftoppm", "pdftotext"):
            run(tool, "-v")
        if "eng" not in run("tesseract", "--list-langs").splitlines():
            raise ValueError("Tesseract English OCR data is missing")
    for script in ("export_cfd_rate_review.py", "history_backup.py"):
        run(sys.executable, "-I", "-B", root / "scripts" / script, "--help")

    if "function ExtractCfdRateReview(" not in run(root / "cfd-review", "--help"):
        raise ValueError("cfd-review does not contain ExtractCfdRateReview")
    workflow = root / "workflow-tools"
    commands = set(re.findall(r"^\s+(\w+)\s+function \1\(", run(workflow, "--help"), re.MULTILINE))
    if commands != WORKFLOWS:
        raise ValueError(f"Unexpected or missing packed operations: {', '.join(sorted(commands ^ WORKFLOWS))}")

    def offline(operation, arguments):
        data = Path(scratch) / "args.json"
        data.write_text(json.dumps(arguments))
        return json.loads(run(workflow, operation, "--json-args", "@" + str(data), "--output-format", "json"))

    args = {"instructions": "Offline control", "rules": "No model", "rma_text": "Synthetic source"}
    preview = offline("PreviewConfigured", args)
    if not isinstance(preview, str) or not all(s in preview for s in (*args.values(), "max_tax_rate")):
        raise ValueError("PreviewConfigured did not render the test input and rate schema")
    reply = {"schedules": [], "issues": [{"path": "smoke", "detail": "Offline replay", "kind": None, "page": 1}]}
    if offline("ReplayConfigured", {"reply": json.dumps(reply)}) != reply:
        raise ValueError("ReplayConfigured did not preserve the test response")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("release", type=Path)
    parser.add_argument("--linux-x64", action="store_true", help="Require Linux x64 publish, Poppler and English OCR")
    parser.add_argument("--assets-only", action="store_true",
                        help="Inspect a cross-publish before packing. Skips all executable probes.")
    args = parser.parse_args()
    root = args.release.resolve()
    check_assets(root, args.linux_x64, args.assets_only)
    if args.assets_only:
        print("PASS published assets only. Packed tools and runtime still require native checks.")
        return
    with tempfile.TemporaryDirectory(prefix="mr-check-") as scratch:
        check_tools(root, args.linux_x64, scratch)
    print("PASS published assets, packed operations, offline preview and replay")


if __name__ == "__main__":
    try:
        main()
    except (KeyError, OSError, ValueError, subprocess.SubprocessError) as exc:
        sys.exit(f"Release check failed: {exc}")
