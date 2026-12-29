"""Prepare every named RMA PDF, run the typed BAML extractor, and export SQL-shaped rows.

The input is assumed to be an individual RMA. A loose preparation guard rejects
obviously oversized or unrelated PDFs; it does not try to locate an RMA section.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

from export_cfd_rate_review import export, link_schedules


ROOT = Path(__file__).resolve().parent.parent
EXCLUDED_DIRS = {".git", ".venv", "bin", "obj", "out", "output", "outputs", "tmp"}
PREPARER = ROOT / "src/bin/Debug/net10.0/MelloRoos.dll"
PREPARATION_VERSION = 2


class ModelAuthenticationError(RuntimeError):
    pass


def find_rmas(root: Path) -> list[Path]:
    # Follow directory symlinks so linked CFD folders are included.
    found: list[Path] = []
    for dirpath, dirnames, filenames in os.walk(root, followlinks=True):
        relative_parts = Path(dirpath).relative_to(root).parts
        if set(relative_parts) & EXCLUDED_DIRS:
            dirnames.clear()
            continue
        dirnames[:] = [name for name in dirnames if name not in EXCLUDED_DIRS]
        for name in filenames:
            if name.lower().endswith(".pdf") and re.search(r"rma|farma|sarma", name, re.IGNORECASE):
                found.append(Path(dirpath) / name)
    return sorted(found, key=lambda path: str(path.relative_to(root)).casefold())


def digest(path: Path) -> str:
    hasher = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            hasher.update(chunk)
    return hasher.hexdigest()


def prompt_digest() -> str:
    hasher = hashlib.sha256()
    for path in sorted((ROOT / "baml_src").rglob("*.baml")):
        hasher.update(path.relative_to(ROOT).as_posix().encode())
        hasher.update(path.read_bytes())
    return hasher.hexdigest()


def job_name(path: Path) -> str:
    relative = path.relative_to(ROOT).with_suffix("").as_posix()
    slug = re.sub(r"[^a-zA-Z0-9]+", "-", relative).strip("-").lower()[-90:]
    suffix = hashlib.sha256(relative.encode()).hexdigest()[:8]
    return f"{slug}-{suffix}"


def write_json(path: Path, value: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, indent=2, ensure_ascii=False) + "\n")


def normalize_page_markers(text_path: Path) -> None:
    # The existing OCR helper may include its own page marker inside a page result.
    source = text_path.read_text()
    normalized = re.sub(r"(?m)^(<<<PAGE (\d+)>>>)\s+<<<PAGE \2>>>\s*", r"\1\n", source)
    if normalized != source:
        text_path.write_text(normalized)


def run_command(args: list[str], cwd: Path, log_path: Path) -> str:
    result = subprocess.run(args, cwd=cwd, capture_output=True, text=True)
    log_path.write_text(result.stderr)
    if result.returncode:
        for code in ("expired_secret_key", "invalid_api_key", "model_not_found"):
            if code in result.stderr:
                raise ModelAuthenticationError(f"BAML model request failed: {code}; see {log_path}")
        # The full stderr remains in the per-document log; keep the summary brief.
        lines = result.stderr.strip().splitlines()
        error = next((line for line in lines if "exception:" in line.lower()),
                     lines[-1] if lines else "no stderr")
        error = re.sub(r"sk-[A-Za-z0-9_-]+", "[REDACTED KEY]", error)
        raise RuntimeError(f"exit {result.returncode}: {error[:350]}")
    return result.stdout


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pdf", type=Path, action="append", help="process only this RMA PDF (repeatable)")
    parser.add_argument("--list", action="store_true", help="list selected PDFs without running")
    parser.add_argument("--prepare-only", action="store_true", help="prepare pagewise OCR text without model calls")
    parser.add_argument("--refresh", action="store_true", help="rerun even successful jobs")
    parser.add_argument("--limit", type=int, help="limit selected PDFs for a pilot run")
    parser.add_argument("--model", default="gpt-6-luna", help="OpenAI model for ExtractCfdRateReview")
    parser.add_argument("--output-dir", type=Path, default=ROOT / "output/cfd-baml-batch")
    args = parser.parse_args()

    # Keep paths under ROOT without resolve(), so directory symlinks stay in-repo.
    selected = []
    for path in (args.pdf if args.pdf else find_rmas(ROOT)):
        candidate = path if path.is_absolute() else ROOT / path
        candidate = candidate.expanduser().absolute()
        if not candidate.is_file():
            parser.error(f"PDF not found: {path}")
        try:
            candidate.relative_to(ROOT)
        except ValueError:
            parser.error(f"PDF must be within the repository: {path}")
        selected.append(candidate)
    if args.limit is not None:
        selected = selected[:args.limit]
    if args.list:
        for path in selected:
            print(path.relative_to(ROOT))
        print(f"{len(selected)} PDF(s)", file=sys.stderr)
        return 0

    out = args.output_dir.resolve()
    out.mkdir(parents=True, exist_ok=True)
    build = subprocess.run(["dotnet", "build", "src/MelloRoos.csproj", "-nologo", "--no-restore"],
                           cwd=ROOT, capture_output=True, text=True)
    (out / "build.log").write_text(build.stdout + build.stderr)
    if build.returncode and not PREPARER.is_file():
        print(f"dotnet build failed; see {out / 'build.log'}", file=sys.stderr)
        return 1
    if build.returncode:
        print(f"dotnet build failed; reusing existing preparer at {PREPARER}", file=sys.stderr)

    prompt_sha = prompt_digest()
    results = []
    for index, pdf in enumerate(selected, 1):
        source_ref = pdf.relative_to(ROOT).as_posix()
        directory = out / job_name(pdf)
        directory.mkdir(parents=True, exist_ok=True)
        text_path = directory / "source.txt"
        meta_path = directory / "source_meta.json"
        raw_path = directory / "raw_review.json"
        rows_path = directory / "tables/sql_rows.json"
        job_path = directory / "job.json"
        pdf_sha = digest(pdf)
        signature = {
            "pdf_sha256": pdf_sha,
            "prompt_sha256": prompt_sha,
            "preparation_version": PREPARATION_VERSION,
            "model": args.model,
        }
        old = json.loads(job_path.read_text()) if job_path.exists() else {}
        result = {"source_ref": source_ref, "directory": str(directory.relative_to(out)),
                  **signature, "status": "started"}
        print(f"[{index}/{len(selected)}] {source_ref}", file=sys.stderr, flush=True)
        try:
            same_source = (old.get("status") in ("prepared", "complete") or old.get("source_ready") is True)
            same_source = same_source and all(old.get(key) == signature[key]
                                              for key in ("pdf_sha256", "preparation_version"))
            if args.refresh or not same_source or not (text_path.exists() and meta_path.exists()):
                run_command(["dotnet", str(PREPARER), "prepare-cfd-review", str(pdf),
                             "--text-output", str(text_path), "--metadata-output", str(meta_path)],
                            ROOT, directory / "prepare.stderr.log")
            metadata = json.loads(meta_path.read_text())
            normalize_page_markers(text_path)
            text_chars = len(text_path.read_text())
            if metadata.get("text_char_count") != text_chars:
                metadata["text_char_count"] = text_chars
                write_json(meta_path, metadata)
            result["source_ready"] = True
            result["ocr_pages"] = metadata["ocr_pages"]
            result["pdf_page_count"] = metadata["pdf_page_count"]
            if args.prepare_only:
                result["status"] = "prepared"
            elif (not args.refresh and all(old.get(key) == value for key, value in signature.items())
                  and old.get("status") == "complete" and raw_path.exists() and rows_path.exists()):
                table_manifest = export(raw_path, directory / "tables", text_path.read_text())
                result["status"] = "complete"
                result["cached"] = True
                result["review_status"] = table_manifest["review_status"]
                result["table_counts"] = table_manifest["table_counts"]
                result["calculation_type_matches"] = table_manifest["calculation_type_matches"]
                result["variant_identification"] = table_manifest["variant_identification"]
                result["escalation_profile"] = table_manifest["escalation_profile"]
                result["calculation_type_catalog_version"] = table_manifest["calculation_type_catalog_version"]
            else:
                if len(text_path.read_text()) > 400_000:
                    raise RuntimeError("Prepared RMA exceeds 400,000 characters; review source.txt before model call")
                expression = (f"ExtractCfdRateReview("
                              f"baml.fs.read({json.dumps(str(text_path))}), "
                              f"model = {json.dumps(args.model)})")
                raw = run_command(["baml", "run", "-e", expression, "--output-format", "json"],
                                  ROOT, directory / "baml.stderr.log")
                parsed = link_schedules(json.loads(raw), source_ref, text_path.read_text())
                raw_path.write_text(json.dumps(parsed, indent=2, ensure_ascii=False) + "\n")
                table_manifest = export(raw_path, directory / "tables", text_path.read_text())
                result["status"] = "complete"
                result["review_status"] = table_manifest["review_status"]
                result["table_counts"] = table_manifest["table_counts"]
                result["calculation_type_matches"] = table_manifest["calculation_type_matches"]
                result["variant_identification"] = table_manifest["variant_identification"]
                result["escalation_profile"] = table_manifest["escalation_profile"]
                result["calculation_type_catalog_version"] = table_manifest["calculation_type_catalog_version"]
        except Exception as exc:
            result["status"] = "error"
            result["error"] = str(exc)
            print(f"  ERROR: {exc}", file=sys.stderr, flush=True)
        write_json(job_path, result)
        results.append(result)
        write_json(out / "batch_manifest.json", {
            "generated_at_utc": datetime.now(timezone.utc).isoformat(),
            "selected_count": len(selected),
            "processed_count": len(results),
            "jobs": results,
        })
        if isinstance(result.get("error"), str) and result["error"].startswith("BAML model request failed:"):
            print("Stopping after model authentication/access failure.", file=sys.stderr)
            break

    counts = {status: sum(job["status"] == status for job in results)
              for status in ("complete", "prepared", "error")}
    print(json.dumps(counts), file=sys.stderr)
    return 1 if counts["error"] else 0


if __name__ == "__main__":
    raise SystemExit(main())
