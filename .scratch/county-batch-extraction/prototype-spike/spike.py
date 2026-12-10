"""PROTOTYPE — throwaway classify -> extract spike for ticket 09. Not production.

Uses Cursor Agent CLI (`agent -p`) against the logged-in Pro session.
Fine-grained dashboard API keys (`grok_…`) currently fail both cursor-sdk and
`agent --api-key`; `agent login` works. No OpenAI/Gemini keys needed.

Setup:
  agent login   # once; must be Pro with model access
  # optional: SPIKE_MODEL / SPIKE_WORKERS / SPIKE_DOC_CAP in the environment
  # SPIKE_DOC_CAP=0 (default) processes the whole set.

Run:
  python3 .scratch/county-batch-extraction/prototype-spike/spike.py
  # optional filter: ... spike.py "CFD 2004-2"
  # regenerate HTML / CSV / SQL from a prior run (no model calls):
  python3 .scratch/county-batch-extraction/prototype-spike/spike.py --export-only

Optional debt keys (survive wiping out/): prototype-spike/debt-ids.json
  { "1. CFD 2017-2, RMA.pdf": 12345 }

Out: report.html, results.json, out/rates/*.csv, out/sql/*.sql. Wipe out/ freely.
SSMS: open a .sql, set @debt_id, set @approved = 1 after review, execute (F5).
  Preview always; INSERT+COMMIT only when @approved = 1.
"""

from __future__ import annotations

import concurrent.futures as cf
import csv
import html
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[2]
OUT = HERE / "out"
TEXT_CACHE = OUT / "text"
SANDBOX = HERE / "sandbox"

MODEL = os.environ.get("SPIKE_MODEL", "composer-2.5")
# Soft stop once billed/reported cents exceed this (0 = plan-included usage often reports 0).
COST_CAP_CENTS = float(os.environ.get("SPIKE_COST_CAP_CENTS", "500"))
DOC_CAP = int(os.environ.get("SPIKE_DOC_CAP", "0"))
BATCH_SIZE_FOR_PROJECTION = 250
WORKERS = int(os.environ.get("SPIKE_WORKERS", "2"))
AGENT_BIN = os.environ.get("SPIKE_AGENT_BIN") or shutil.which("agent") or "agent"


def cfd_rma_pdfs():
    """RMA / FARMA / SARMA PDFs in the Lake Elsinore CFD folders at the repo root.

    CFD 2004-4 is left out: its RMA file is a 318-page bond official statement.
    """
    docs = []
    for folder in sorted(p for p in REPO.iterdir() if p.is_dir() and p.name.startswith("CFD ")):
        if folder.name == "CFD 2004-4":
            continue
        for pdf in sorted(folder.iterdir()):
            if pdf.is_file() and pdf.suffix.lower() == ".pdf" and "rma" in pdf.name.lower():
                docs.append(pdf)
    return docs


DOCS = cfd_rma_pdfs()

STARTER_TYPES = """\
Starter Calculation Types (the ONLY types you may assign; anything else is "none"):
- "1": CFD Type Facilities. A fixed dollar amount per residential unit, chosen by Building Square Footage (BSF) band. BSF is the assessable internal living space of the unit, excluding garages, carports, patios, and other non-living area. The amount is not a rate multiplied by square feet. Example: "< 2,300 → $2,953.53 per Unit". Escalation: Percentage, Percentage + $ Amount, or None.
- "2": CFD Type Services. One flat amount per residential unit, not split into floor-area bands. Escalation: Percentage or Index.
- "none": anything else. That includes Maintenance, per acre, per zone, per parcel, land-use classes priced per acre, and a rate multiplied by square feet. Never force-fit. Do not assign "3".
"""

DOMAIN = """\
Domain: Mello-Roos RMA (Rate and Method of Apportionment) documents. We want the MAXIMUM special tax (the ceiling), not the amount levied.
A Schedule is one separately delineated special tax in the RMA with its own CFD Type (Facilities / Services / Maintenance; documents often say Tax A / Tax B / Tax C, or "Special Tax for Facilities" / "Special Tax for Services"), its own rate table, base year and escalation. Most RMAs have one Schedule; some have two or more.
Backup special taxes, one-time taxes, prepayment formulas and exemptions are NOT separate Schedules.
"""

CLASSIFY_SCHEMA = {
    "type": "object",
    "additionalProperties": False,
    "required": ["schedules"],
    "properties": {
        "schedules": {
            "type": "array",
            "items": {
                "type": "object",
                "additionalProperties": False,
                "required": [
                    "label", "cfd_type", "calculation_type", "confidence",
                    "charged_on", "reason", "evidence_page", "evidence_quote",
                ],
                "properties": {
                    "label": {"type": "string"},
                    "cfd_type": {"type": "string", "enum": ["Facilities", "Services", "Maintenance", "Unknown"]},
                    "calculation_type": {"type": "string", "enum": ["1", "2", "none"]},
                    "confidence": {"type": "number"},
                    "charged_on": {"type": "string"},
                    "reason": {"type": "string"},
                    "evidence_page": {"type": "integer"},
                    "evidence_quote": {"type": "string"},
                },
            },
        }
    },
}

EXTRACT_SCHEMA = {
    "type": "object",
    "additionalProperties": False,
    "required": ["district_name", "schedules"],
    "properties": {
        "district_name": {"type": "string"},
        "schedules": {
            "type": "array",
            "items": {
                "type": "object",
                "additionalProperties": False,
                "required": [
                    "label", "base_fiscal_year", "escalation", "rate_rows",
                    "backup_tax", "exemptions", "term",
                ],
                "properties": {
                    "label": {"type": "string"},
                    "base_fiscal_year": {"type": ["string", "null"]},
                    "escalation": {
                        "type": "object",
                        "additionalProperties": False,
                        "required": ["type", "percent_per_year", "page", "quote"],
                        "properties": {
                            "type": {
                                "type": "string",
                                "enum": ["None", "Percentage", "Index", "Percentage + $ Amount", "Unknown"],
                            },
                            "percent_per_year": {"type": ["number", "null"]},
                            "page": {"type": ["integer", "null"]},
                            "quote": {"type": ["string", "null"]},
                        },
                    },
                    "rate_rows": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "additionalProperties": False,
                            "required": ["class_label", "description", "amount", "unit", "page", "quote"],
                            "properties": {
                                "class_label": {"type": "string"},
                                "description": {"type": "string"},
                                "amount": {"type": "number"},
                                "unit": {"type": "string"},
                                "page": {"type": "integer"},
                                "quote": {"type": "string"},
                            },
                        },
                    },
                    "backup_tax": {
                        "type": "object",
                        "additionalProperties": False,
                        "required": ["page", "quote"],
                        "properties": {
                            "page": {"type": ["integer", "null"]},
                            "quote": {"type": ["string", "null"]},
                        },
                    },
                    "exemptions": {
                        "type": "object",
                        "additionalProperties": False,
                        "required": ["page", "quote"],
                        "properties": {
                            "page": {"type": ["integer", "null"]},
                            "quote": {"type": ["string", "null"]},
                        },
                    },
                    "term": {
                        "type": "object",
                        "additionalProperties": False,
                        "required": ["page", "quote"],
                        "properties": {
                            "page": {"type": ["integer", "null"]},
                            "quote": {"type": ["string", "null"]},
                        },
                    },
                },
            },
        },
    },
}

lock = threading.Lock()
spent = {"cents": 0.0, "docs": 0}


def read_pages(pdf: Path):
    TEXT_CACHE.mkdir(parents=True, exist_ok=True)
    cache = TEXT_CACHE / (pdf.stem + ".json")
    if cache.exists():
        return json.loads(cache.read_text())
    raw = subprocess.run(["pdftotext", "-layout", str(pdf), "-"], capture_output=True, text=True).stdout
    pages = raw.split("\f")
    if pages and not pages[-1].strip():
        pages = pages[:-1]
    kind = "text"
    if sum(len(p.strip()) for p in pages) < 1000:
        kind = "scanned (OCR)"
        with tempfile.TemporaryDirectory() as tmp:
            subprocess.run(["pdftoppm", "-r", "300", "-png", str(pdf), f"{tmp}/p"], check=True)
            pages = [
                subprocess.run(["tesseract", str(img), "-", "--psm", "6"], capture_output=True, text=True).stdout
                for img in sorted(Path(tmp).glob("p-*.png"))
            ]
    data = {"kind": kind, "pages": pages}
    cache.write_text(json.dumps(data))
    return data


def doc_text(pages):
    return "\n".join(f"=== PAGE {i} ===\n{p}" for i, p in enumerate(pages, 1))


def parse_json_blob(text: str):
    text = (text or "").strip()
    if text.startswith("```"):
        text = re.sub(r"^```(?:json)?\s*", "", text)
        text = re.sub(r"\s*```$", "", text)
    start, end = text.find("{"), text.rfind("}")
    if start < 0 or end <= start:
        raise ValueError(f"no JSON object in reply: {text[:300]!r}")
    return json.loads(text[start : end + 1])


def call_model(system: str, user: str, schema: dict, name: str):
    prompt = (
        f"{system}\n\n"
        f"Return ONLY a JSON object matching this schema (no markdown, no commentary):\n"
        f"{json.dumps(schema)}\n\n"
        f"---\n{user}"
    )
    SANDBOX.mkdir(exist_ok=True)
    env = {k: v for k, v in os.environ.items() if k != "CURSOR_API_KEY"}
    # Fine-grained grok_ keys break agent -p; use the logged-in CLI session instead.
    cmd = [
        AGENT_BIN,
        "-p",
        "--trust",
        "--mode",
        "ask",
        "--sandbox",
        "disabled",
        "--model",
        MODEL,
        "--output-format",
        "json",
        "--workspace",
        str(SANDBOX),
        prompt,
    ]
    t0 = time.time()
    proc = subprocess.run(cmd, capture_output=True, text=True, env=env)
    if proc.returncode != 0:
        raise RuntimeError(
            f"{name}: agent exit {proc.returncode}: {(proc.stderr or proc.stdout)[-800:]}"
        )
    raw = (proc.stdout or "").strip()
    if not raw:
        raise RuntimeError(f"{name}: empty agent stdout; stderr={(proc.stderr or '')[-400:]}")
    # Prefer the last JSON object in case of warnings before the result envelope.
    envelope = None
    for match in re.finditer(r"\{.*\}", raw, re.S):
        try:
            envelope = json.loads(match.group(0))
        except json.JSONDecodeError:
            continue
    if not isinstance(envelope, dict):
        raise RuntimeError(f"{name}: no JSON envelope in agent output: {raw[:400]!r}")
    if envelope.get("is_error"):
        raise RuntimeError(f"{name}: agent error envelope: {envelope}")
    text = envelope.get("result") or ""
    usage = envelope.get("usage") or {}
    cents = 0.0  # plan-included CLI usage does not report charged cents here
    with lock:
        spent["cents"] += cents
    u = {
        "in": int(usage.get("inputTokens") or 0),
        "cached": int(usage.get("cacheReadTokens") or 0),
        "out": int(usage.get("outputTokens") or 0),
        "reasoning": int(usage.get("reasoningTokens") or 0),
        "usd": cents / 100.0,
        "seconds": round(time.time() - t0, 1),
        "run_id": envelope.get("request_id") or envelope.get("session_id"),
    }
    return parse_json_blob(text), u


def classify(text):
    system = DOMAIN + "\n" + STARTER_TYPES + (
        "\nTask: list every Schedule in this RMA and classify each. confidence is your probability (0-1) that "
        "calculation_type is right. charged_on = what the rate is levied on, in a few words. "
        "evidence_quote must be copied verbatim from the cited page."
    )
    return call_model(system, text, CLASSIFY_SCHEMA, "classify")


def extract(text, schedules):
    system = DOMAIN + (
        "\nTask: for each Schedule given, extract the base-year maximum special tax rate table. One rate_row per "
        "rate class/cell (if the table has multiple columns of amounts per class, one row per column, and say which "
        "column in description). amount is the base-year number exactly as printed (no escalation applied). "
        "Every quote must be copied verbatim from the cited page and must contain the amount. Use null when the "
        "document does not state a field. Do not invent Schedules beyond those given unless the given list "
        "clearly missed one."
    )
    user = "Schedules found by classify:\n" + json.dumps(schedules, indent=1) + "\n\nDocument:\n" + text
    return call_model(system, user, EXTRACT_SCHEMA, "extract")


def norm(s):
    return re.sub(r"\s+", " ", (s or "").replace("\u2019", "'")).strip().lower()


def amount_on_page(amount, page_text):
    digits = re.sub(r"[,$\s]", "", page_text)
    candidates = {
        f"{amount:.2f}",
        f"{amount:g}",
        f"{amount:.0f}" if amount == int(amount) else f"{amount:g}",
        f"{amount:.3f}",
        f"{amount:.4f}",
    }
    if amount < 1:
        candidates |= {c.lstrip("0") for c in candidates}
    return any(c in digits for c in candidates)


def quote_on_page(quote, page_text):
    q, p = norm(quote), norm(page_text)
    if not q:
        return False
    return q in p or q[:40] in p


def validate(pages, cls, ext):
    checks = []

    def page(n):
        return pages[n - 1] if n and 1 <= n <= len(pages) else ""

    def add(scope, name, ok, detail=""):
        checks.append({"scope": scope, "check": name, "ok": bool(ok), "detail": detail})

    for s in cls["schedules"]:
        add(
            s["label"],
            "classify evidence quote on cited page",
            quote_on_page(s["evidence_quote"], page(s["evidence_page"])),
        )
        if s["calculation_type"] == "1":
            add(
                s["label"],
                "type 1 basis looks like floor area",
                re.search(r"sq|feet|floor|bsf|band", s["charged_on"], re.I),
                s["charged_on"],
            )
        if s["calculation_type"] == "2":
            add(
                s["label"],
                "type 2 basis looks per unit",
                re.search(r"unit|dwelling", s["charged_on"], re.I),
                s["charged_on"],
            )
    if len(cls["schedules"]) != len(ext["schedules"]):
        add(
            "document",
            "classify and extract agree on Schedule count",
            False,
            f"{len(cls['schedules'])} vs {len(ext['schedules'])}",
        )
    for s in ext["schedules"]:
        add(
            s["label"],
            "base fiscal year is a year",
            s["base_fiscal_year"] and re.search(r"(19|20)\d\d", s["base_fiscal_year"]),
            s["base_fiscal_year"] or "null",
        )
        esc = s["escalation"]
        if esc["type"] == "Percentage":
            ok = esc["percent_per_year"] is not None and re.search(
                rf"{esc['percent_per_year']:g}\s*%|{100 + esc['percent_per_year']:g}\s*%|{esc['percent_per_year']:g} percent",
                page(esc["page"]),
                re.I,
            )
            add(s["label"], "escalation percent on cited page", ok, f"{esc['percent_per_year']}% p.{esc['page']}")
        add(s["label"], "has rate rows", s["rate_rows"], f"{len(s['rate_rows'])} rows")
        for r in s["rate_rows"]:
            pt = page(r["page"])
            if not amount_on_page(r["amount"], pt):
                add(s["label"], "amount on cited page", False, f"{r['class_label']}: {r['amount']} p.{r['page']}")
            if not quote_on_page(r["quote"], pt):
                add(s["label"], "row quote on cited page", False, f"{r['class_label']} p.{r['page']}")
        rows_ok = sum(amount_on_page(r["amount"], page(r["page"])) for r in s["rate_rows"])
        add(s["label"], "amounts found on cited pages", rows_ok == len(s["rate_rows"]), f"{rows_ok}/{len(s['rate_rows'])}")
    return checks


def run_doc(pdf):
    rec = {"file": pdf.name, "folder": pdf.parent.name, "source": pdf.parent.name}
    t0 = time.time()
    try:
        data = read_pages(pdf)
        rec.update(kind=data["kind"], pages=len(data["pages"]), chars=sum(len(p) for p in data["pages"]))
        with lock:
            if DOC_CAP and spent["docs"] >= DOC_CAP:
                rec["error"] = "skipped: doc cap reached"
                return rec
            if spent["cents"] >= COST_CAP_CENTS > 0:
                rec["error"] = "skipped: cost cap reached"
                return rec
            spent["docs"] += 1
        text = doc_text(data["pages"])
        cls, u1 = classify(text)
        ext, u2 = extract(text, cls["schedules"])
        rec.update(classify=cls, extract=ext, usage={"classify": u1, "extract": u2}, checks=validate(data["pages"], cls, ext))
    except Exception as e:
        rec["error"] = f"{type(e).__name__}: {e}"
    rec["seconds"] = round(time.time() - t0, 1)
    print(
        f"[{spent['cents']/100:.3f} USD billed · {spent['docs']} docs] {pdf.name}: {rec.get('error', 'ok')} ({rec['seconds']}s)",
        flush=True,
    )
    return rec


# Column order of [dbo].[Rate] as scripted 2026-12-09.
# Facilities = rate_type 1, Services = rate_type 2 (yearly update procedure).
# Maintenance has no rate_type in that procedure, so it stays blank.
# debt_id is blank: the spike has no Debt key yet. One CSV per RMA.
RATE_COLUMNS = [
    "ID",
    "rate_id",
    "debt_id",
    "rate_type",
    "display_order",
    "class_id",
    "class_name",
    "class_description",
    "class_other",
    "land_use",
    "land_use_type",
    "min_sqft",
    "max_sqft",
    "initial_roll_year",
    "max_tax_rate",
    "max_tax_unit",
    "max_tax_qty",
    "max_tax_qty_source",
    "current_roll_year",
    "current_max_tax_rate",
    "max_tax_text",
    "backup_tax_flag",
    "backup_tax_rate",
    "current_backup_tax_rate",
    "backup_tax_text",
    "nost_type_id",
    "RecordCreatedBy",
    "RecordCreatedDate",
    "RecordModifiedBy",
    "RecordModifiedDate",
    "RecordLockedFlag",
    "RecordLockedBy",
    "RecordLockedDate",
]
RATE_TYPE_BY_CFD = {"Facilities": 1, "Services": 2}
RATES_DIR = OUT / "rates"
SQL_DIR = OUT / "sql"
# Columns written to [dbo].[Rate] (identity + audit + current-year left to defaults / later escalation).
RATE_INSERT_COLUMNS = [
    "rate_type",
    "display_order",
    "class_id",
    "class_name",
    "class_description",
    "class_other",
    "land_use",
    "min_sqft",
    "max_sqft",
    "initial_roll_year",
    "max_tax_rate",
    "max_tax_unit",
    "max_tax_qty",
    "max_tax_qty_source",
    "max_tax_text",
    "backup_tax_flag",
    "backup_tax_rate",
    "backup_tax_text",
    "nost_type_id",
]
SQL_INT_COLS = {"rate_type", "display_order", "class_id", "min_sqft", "max_sqft", "nost_type_id"}
SQL_NUM_COLS = {"initial_roll_year", "max_tax_rate", "max_tax_qty", "backup_tax_rate"}
SQL_BIT_COLS = {"backup_tax_flag"}
SQL_LIMITS = {
    "class_name": 100,
    "class_description": 250,
    "class_other": 100,
    "land_use": 100,
    "max_tax_unit": 100,
    "max_tax_qty_source": 50,
    "max_tax_text": 500,
    "backup_tax_text": 1000,
}
SQL_TABLE_TYPES = {
    "rate_type": "INT NULL",
    "display_order": "INT NULL",
    "class_id": "INT NOT NULL",
    "class_name": "VARCHAR(100) NOT NULL",
    "class_description": "VARCHAR(250) NULL",
    "class_other": "VARCHAR(100) NULL",
    "land_use": "VARCHAR(100) NULL",
    "min_sqft": "INT NULL",
    "max_sqft": "INT NULL",
    "initial_roll_year": "NUMERIC(4, 0) NULL",
    "max_tax_rate": "NUMERIC(18, 5) NULL",
    "max_tax_unit": "VARCHAR(100) NULL",
    "max_tax_qty": "NUMERIC(18, 5) NULL",
    "max_tax_qty_source": "VARCHAR(50) NULL",
    "max_tax_text": "VARCHAR(500) NULL",
    "backup_tax_flag": "BIT NOT NULL",
    "backup_tax_rate": "NUMERIC(18, 5) NULL",
    "backup_tax_text": "VARCHAR(1000) NULL",
    "nost_type_id": "INT NULL",
}
_SQFT_HINT = re.compile(
    r"sq\.?\s*ft|square\s+feet|square\s+footage|s\.f\.|floor\s+area|building\s+square|\bbsf\b",
    re.I,
)
_NUM = r"(\d{1,3}(?:,\d{3})+|\d+)"


def _clip(value, limit):
    text = re.sub(r"\s+", " ", str(value or "")).strip()
    if len(text) <= limit:
        return text
    return text[: limit - 3].rstrip() + "..."


def _nint(value):
    return int(value.replace(",", ""))


def _exclusive_upper(value):
    """`<x` / "less than x": x is not included, so the stored max is the last included foot."""
    return _nint(value) - 1


def parse_sqft_bounds(text):
    """Printed size band -> (min_sqft, max_sqft), both inclusive.

    '<2,400 sq. ft.' is 0 and 2399. '2,401-2,600' is 2401 and 2600.
    '2,400 to less than 2,700' is 2400 and 2699.
    An open end ('>3,200', 'or greater') leaves max_sqft empty.
    """
    if not text or not _SQFT_HINT.search(text):
        return None, None
    raw = (
        text.replace("\u2013", "-")
        .replace("\u2014", "-")
        .replace("\u2212", "-")
        .replace("\u00a0", " ")
        .replace("\u2264", "<=")
        .replace("\u2265", ">=")
    )
    hints = [m.start() for m in _SQFT_HINT.finditer(raw)]
    patterns = [
        (rf"(?:<=|less than or equal to)\s*{_NUM}", lambda a: (0, _nint(a))),
        (rf"(?:>=|greater than or equal to)\s*{_NUM}", lambda a: (_nint(a), None)),
        (
            rf"{_NUM}\s*(?:sq\.?\s*ft\.?|s\.f\.|square feet)?\s*or (?:greater|more)",
            lambda a: (_nint(a), None),
        ),
        (
            rf"{_NUM}\s*(?:sq\.?\s*ft\.?|s\.f\.|square feet)?\s*or (?:less|fewer)",
            lambda a: (0, _nint(a)),
        ),
        (rf"{_NUM}\s+to\s+less than\s+{_NUM}", lambda a, b: (_nint(a), _exclusive_upper(b))),
        (rf"{_NUM}\s+sq\.?\s*ft\.?\s+to\s+{_NUM}", lambda a, b: (_nint(a), _nint(b))),
        (rf"(?:less than|<)\s*{_NUM}", lambda a: (0, _exclusive_upper(a))),
        (rf"(?:greater than|more than|>)\s*{_NUM}", lambda a: (_nint(a), None)),
        (rf"{_NUM}\s*(?:-|to|~)\s*{_NUM}", lambda a, b: (_nint(a), _nint(b))),
    ]
    for pattern, build in patterns:
        found = []
        for match in re.finditer(pattern, raw, re.I):
            mid = (match.start() + match.end()) // 2
            dist = min(abs(mid - hint) for hint in hints)
            if dist > 90:
                continue
            lo, hi = build(*match.groups())
            if lo is not None and hi is not None and hi < lo:
                continue
            if (lo or 0) > 5_000_000 or (hi or 0) > 5_000_000:
                continue
            found.append((dist, lo, hi))
        if found:
            found.sort()
            return found[0][1], found[0][2]
    return None, None


def _class_id(label, description):
    label = (label or "").strip()
    if re.fullmatch(r"\d+", label):
        return int(label)
    blob = f"{label} {description or ''}"
    match = re.search(r"(?:land use class|class)\s+(\d+)", blob, re.I)
    if match:
        return int(match.group(1))
    match = re.search(r"\bzone\s+(\d+)\b", blob, re.I)
    if match:
        return int(match.group(1))
    return 0


def _land_use(text):
    low = (text or "").lower()
    if re.search(r"non[-\s]?residential|commercial|industrial", low):
        return "Non-Residential"
    if "undeveloped" in low:
        return "Undeveloped"
    if re.search(r"\bpoa\b|public", low):
        return "POA/Public"
    if re.search(r"single[-\s]?family|residential|dwelling", low):
        return "Residential"
    return ""


def _class_other(text):
    match = re.search(r"((?:prior to|after)\b[^.;]{0,60}bond[^.;]{0,40})", text or "", re.I)
    if match:
        return _clip(match.group(1), 100)
    match = re.search(r"improvement area\s+[A-Z0-9]+", text or "", re.I)
    if match:
        return _clip(match.group(0), 100)
    match = re.search(r"planning areas?\s+[^;,.]{1,40}", text or "", re.I)
    if match:
        return _clip(match.group(0), 100)
    match = re.search(r"\bzone\s+\d+\b", text or "", re.I)
    if match:
        return _clip(match.group(0), 100)
    return ""


def _qty(unit):
    low = (unit or "").lower()
    if "acre" in low:
        return "", "acreage"
    if re.search(r"sq|square|floor", low):
        return "", "building sq ft"
    if re.search(r"unit|dwelling|parcel|lot", low):
        return "1", "unit count"
    if low:
        return "", _clip(unit, 50)
    return "", ""


def _roll_year(text):
    match = re.search(r"(?:19|20)\d{2}", text or "")
    return match.group(0) if match else ""


def _backup(schedule, description):
    quote = ((schedule.get("backup_tax") or {}).get("quote") or "").strip()
    if not re.search(r"backup", quote, re.I):
        return "0", "", ""
    if re.search(r"undeveloped|exempt", description or "", re.I):
        return "0", "", ""
    amount = ""
    match = re.search(r"\$\s*(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?", quote)
    if match:
        amount = match.group(1).replace(",", "")
        if match.group(2):
            amount = f"{amount}.{match.group(2)}"
    return "1", amount, _clip(quote, 1000)


def _blank_rate():
    return {column: "" for column in RATE_COLUMNS}


def rate_rows(rec):
    """One [dbo].[Rate] row per extracted rate class. debt_id stays blank."""
    classify = {s.get("label"): s for s in rec.get("classify", {}).get("schedules", [])}
    classified = rec.get("classify", {}).get("schedules", [])
    rows = []
    order = 0
    for index, schedule in enumerate(rec.get("extract", {}).get("schedules", [])):
        chosen = classify.get(schedule.get("label"))
        if chosen is None and index < len(classified):
            chosen = classified[index]
        chosen = chosen or {}
        rate_type = RATE_TYPE_BY_CFD.get(chosen.get("cfd_type"), "")
        year = _roll_year(schedule.get("base_fiscal_year"))
        for rate in schedule.get("rate_rows") or []:
            order += 1
            label = rate.get("class_label") or ""
            description = rate.get("description") or ""
            blob = f"{label} {description}"
            lo, hi = parse_sqft_bounds(blob)
            class_id = _class_id(label, description)
            name = label if not re.fullmatch(r"\d+", label.strip()) else f"Class {label.strip()}"
            if not name:
                name = f"Class {class_id}" if class_id else "Rate"
            qty, qty_source = _qty(rate.get("unit"))
            flag, backup_rate, _backup_text = _backup(schedule, description)
            amount = rate.get("amount")
            row = _blank_rate()
            row.update(
                {
                    "rate_type": "" if rate_type == "" else str(rate_type),
                    "display_order": str(order),
                    "class_id": str(class_id),
                    "class_name": _clip(name, 100),
                    "class_description": _clip(description, 250),
                    "class_other": _class_other(blob),
                    "land_use": _land_use(blob),
                    "min_sqft": "" if lo is None else str(lo),
                    "max_sqft": "" if hi is None else str(hi),
                    "initial_roll_year": year,
                    "max_tax_rate": "" if amount is None else str(amount),
                    "max_tax_unit": _clip(rate.get("unit"), 100),
                    "max_tax_qty": qty,
                    "max_tax_qty_source": qty_source,
                    "max_tax_text": "",
                    "backup_tax_flag": flag,
                    "backup_tax_rate": backup_rate,
                    "backup_tax_text": "",
                    "nost_type_id": "1",
                }
            )
            rows.append(row)
    return rows


def write_rate_csvs(results):
    RATES_DIR.mkdir(parents=True, exist_ok=True)
    written = []
    for rec in results:
        if "extract" not in rec:
            continue
        rows = rate_rows(rec)
        path = RATES_DIR / f"{Path(rec['file']).stem}.csv"
        with path.open("w", newline="") as handle:
            writer = csv.DictWriter(handle, fieldnames=RATE_COLUMNS)
            writer.writeheader()
            writer.writerows(rows)
        written.append((rec["file"], path.name, len(rows)))
    return written


def load_debt_ids():
    ids = {}
    for path in (HERE / "debt-ids.json", OUT / "debt-ids.json"):
        if not path.exists():
            continue
        raw = json.loads(path.read_text())
        if isinstance(raw, dict):
            for key, value in raw.items():
                if value in (None, ""):
                    continue
                ids[str(key)] = int(value)
    return ids


def sql_literal(column, value):
    if column == "class_id":
        return str(int(value)) if str(value).strip() else "0"
    if column == "class_name":
        text = _clip(value, SQL_LIMITS["class_name"]) or "Rate"
        return "N'" + text.replace("'", "''") + "'"
    if column == "backup_tax_flag":
        return "1" if str(value).strip() not in ("", "0") else "0"
    if column == "nost_type_id":
        return str(int(value)) if str(value).strip() else "1"
    if value is None or str(value).strip() == "":
        return "NULL"
    if column in SQL_INT_COLS:
        return str(int(str(value).replace(",", "")))
    if column in SQL_NUM_COLS:
        return str(value).replace(",", "")
    if column in SQL_BIT_COLS:
        return "1" if str(value).strip() not in ("", "0") else "0"
    text = str(value)
    if column in SQL_LIMITS:
        text = _clip(text, SQL_LIMITS[column])
    return "N'" + text.replace("'", "''") + "'"


def sql_ident_list(columns):
    return ",\n    ".join(f"[{c}]" for c in columns)


def rate_insert_sql(rec, debt_id=None):
    """SSMS script: preview on F5; INSERT+COMMIT only when @approved = 1."""
    source = rec.get("file") or ""
    district = (rec.get("extract") or {}).get("district_name") or ""
    rows = rate_rows(rec)
    debt_sql = str(int(debt_id)) if debt_id not in (None, "") else "NULL"
    header = f"""-- PROTOTYPE — throwaway. Not production.
-- Source RMA: {source}
-- District: {district}
-- {len(rows)} [dbo].[Rate] row(s). Current-year rates are NOT computed.
-- One @debt_id per RMA in this spike (per-Schedule binding is ticket 07).
--
-- SSMS:
--   1. Review the rows in report.html (or the SELECT this script prints).
--   2. Set @debt_id to dbo.Debt.DebtId.
--   3. Set @approved = 1 only after you accept the rows.
--   4. Execute (F5). Preview always; INSERT+COMMIT only when @approved = 1.
"""
    if not rows:
        return (
            header
            + """
USE [California];
GO
PRINT N'No Rate rows extracted for this RMA. Nothing to insert.';
"""
        )
    col_list = sql_ident_list(RATE_INSERT_COLUMNS)
    table_cols = ",\n    ".join(f"[{c}] {SQL_TABLE_TYPES[c]}" for c in RATE_INSERT_COLUMNS)
    value_lines = []
    for row in rows:
        values = ", ".join(sql_literal(c, row.get(c)) for c in RATE_INSERT_COLUMNS)
        value_lines.append(f"    ({values})")
    values_sql = ",\n".join(value_lines)
    insert_cols = "[debt_id],\n    " + col_list
    select_cols = "@debt_id,\n    " + ",\n    ".join(f"[{c}]" for c in RATE_INSERT_COLUMNS)
    return f"""{header}
USE [California];
GO

SET NOCOUNT ON;
SET XACT_ABORT ON;

DECLARE @debt_id INT = {debt_sql}; -- required; FK to dbo.Debt.DebtId
DECLARE @approved BIT = 0;         -- set 1 after review to INSERT and COMMIT
DECLARE @existing INT;

DECLARE @rows TABLE (
    {table_cols}
);

INSERT INTO @rows (
    {col_list}
) VALUES
{values_sql};

PRINT N'=== Debt this insert will attach to ===';
IF @debt_id IS NULL
    PRINT N'@debt_id is not set. Preview only; insert is blocked.';
ELSE
    SELECT [DebtId], [Obligor], [ObligorShort], [Project], [YearFormed], [ReportTitle]
    FROM [dbo].[Debt]
    WHERE [DebtId] = @debt_id;

PRINT N'=== Rate rows that would be inserted ===';
SELECT @debt_id AS [debt_id], * FROM @rows;

IF @debt_id IS NOT NULL
BEGIN
    SET @existing = (SELECT COUNT(*) FROM [dbo].[Rate] WHERE [debt_id] = @debt_id);
    IF @existing > 0
        PRINT CONCAT(N'WARNING: ', @existing, N' Rate rows already exist for this debt_id. This script INSERTs additional rows; it does not replace them.');
END;

IF @approved <> 1
BEGIN
    PRINT N'Preview only. Set @approved = 1 and re-run to INSERT and COMMIT.';
    RETURN;
END;

IF @debt_id IS NULL
BEGIN
    RAISERROR(N'Set @debt_id before inserting.', 16, 1);
    RETURN;
END;

IF NOT EXISTS (SELECT 1 FROM [dbo].[Debt] WHERE [DebtId] = @debt_id)
BEGIN
    RAISERROR(N'No dbo.Debt row for DebtId = %d.', 16, 1, @debt_id);
    RETURN;
END;

BEGIN TRANSACTION;

INSERT INTO [dbo].[Rate] (
    {insert_cols}
)
SELECT
    {select_cols}
FROM @rows;

PRINT CONCAT(@@ROWCOUNT, N' Rate rows inserted.');
COMMIT TRANSACTION;
PRINT N'Committed.';
"""


def write_rate_sqls(results, debt_ids):
    SQL_DIR.mkdir(parents=True, exist_ok=True)
    written = []
    for rec in results:
        if "extract" not in rec:
            continue
        rows = rate_rows(rec)
        path = SQL_DIR / f"{Path(rec['file']).stem}.sql"
        path.write_text(rate_insert_sql(rec, debt_ids.get(rec["file"])))
        written.append((rec["file"], path.name, len(rows)))
    return written


def esc(x):
    return html.escape(str(x if x is not None else "—"))


def doc_usd(r):
    return sum(u["usd"] for u in r.get("usage", {}).values())


def sql_panel_html(rec, debt_ids):
    debt = debt_ids.get(rec.get("file"))
    sql = rate_insert_sql(rec, debt)
    stem = Path(rec.get("file") or "doc").stem
    nrows = len(rate_rows(rec))
    debt_val = "" if debt is None else str(debt)
    return f"""
<div class=sql-panel data-stem="{esc(stem)}" data-file="{esc(rec.get('file'))}">
<h4>SQL insert — [dbo].[Rate]</h4>
<p class=hint>{nrows} row(s). On-disk copy: <code>out/sql/{esc(stem)}.sql</code> (always <code>@approved = 0</code>).
Tick Approved and set <code>debt_id</code> here, then Copy or Download — that script will INSERT+COMMIT when you F5 in SSMS.</p>
<div class=sql-bar>
<label>debt_id <input class=debt-id inputmode=numeric placeholder="required" value="{esc(debt_val)}"></label>
<label><input type=checkbox class=approve> Approved — allow INSERT on F5</label>
<button type=button class=copy-sql>Copy SQL</button>
<button type=button class=download-sql>Download .sql</button>
</div>
<textarea class=sql-template hidden>{esc(sql)}</textarea>
<pre class=sql>{esc(sql)}</pre>
</div>
"""


def format_duration(seconds):
    total = int(round(float(seconds)))
    hours, rem = divmod(total, 3600)
    minutes, secs = divmod(rem, 60)
    if hours:
        return f"{hours}h {minutes}m {secs}s"
    if minutes:
        return f"{minutes}m {secs}s"
    return f"{secs}s"


def load_run_meta():
    path = OUT / "run.json"
    if not path.exists():
        return {}
    return json.loads(path.read_text())


def render(results, debt_ids=None, wall_seconds=None):
    debt_ids = debt_ids or {}
    done = [r for r in results if "extract" in r]
    if wall_seconds is None:
        wall_seconds = sum(r.get("seconds") or 0 for r in results)
        runtime_label = "Sum of document times"
    else:
        runtime_label = "Total runtime"
    total_usd = sum(doc_usd(r) for r in done)
    per_doc = total_usd / len(done) if done else 0
    in_tok = sum(u["in"] for r in done for u in r["usage"].values())
    out_tok = sum(u["out"] for r in done for u in r["usage"].values())
    type_counts = {}
    for r in done:
        for s in r["classify"]["schedules"]:
            type_counts[s["calculation_type"]] = type_counts.get(s["calculation_type"], 0) + 1

    rows = []
    for i, r in enumerate(results):
        if "extract" not in r:
            rows.append(
                f"<tr><td><a href='#d{i}'>{esc(r['file'])}</a></td><td>{esc(r.get('kind'))}</td>"
                f"<td colspan=8 class=bad>{esc(r.get('error'))}</td></tr>"
            )
            continue
        fails = sum(not c["ok"] for c in r["checks"])
        types = ", ".join(f"{s['calculation_type']} ({s['confidence']:.2f})" for s in r["classify"]["schedules"])
        nrows = sum(len(s["rate_rows"]) for s in r["extract"]["schedules"])
        debt = debt_ids.get(r["file"])
        debt_cell = esc(debt) if debt is not None else "—"
        rows.append(
            f"<tr><td><a href='#d{i}'>{esc(r['file'])}</a><br><small>{esc(r['source'])}</small></td>"
            f"<td>{esc(r['kind'])}</td><td>{r['pages']}</td><td>{len(r['classify']['schedules'])}</td>"
            f"<td>{esc(types)}</td><td>{nrows}</td><td class={'bad' if fails else 'good'}>{fails}</td>"
            f"<td>${doc_usd(r):.3f}</td><td>{r['seconds']}s</td>"
            f"<td>{debt_cell}<br><small><a href='#d{i}-sql'>{nrows} INSERT</a></small></td></tr>"
        )

    cards = []
    for i, r in enumerate(results):
        if "extract" not in r:
            cards.append(f"<section id=d{i}><h2>{esc(r['file'])}</h2><p class=bad>{esc(r.get('error'))}</p></section>")
            continue
        cls_by_label = {s["label"]: s for s in r["classify"]["schedules"]}
        sched_html = []
        for j, s in enumerate(r["extract"]["schedules"]):
            c = cls_by_label.get(s["label"]) or (
                r["classify"]["schedules"][j] if j < len(r["classify"]["schedules"]) else {}
            )
            e = s["escalation"]
            rate_for_sched = [
                row
                for row in rate_rows(r)
                if row["display_order"]
                and int(row["display_order"]) > sum(
                    len(prev.get("rate_rows") or [])
                    for prev in r["extract"]["schedules"][:j]
                )
                and int(row["display_order"])
                <= sum(len(prev.get("rate_rows") or []) for prev in r["extract"]["schedules"][: j + 1])
            ]
            row_html = "".join(
                f"<tr><td>{esc(x['display_order'])}</td><td>{esc(x['rate_type'])}</td>"
                f"<td>{esc(x['class_id'])}</td><td>{esc(x['class_name'])}</td>"
                f"<td>{esc(x['class_description'])}</td><td>{esc(x['class_other'])}</td>"
                f"<td>{esc(x['land_use'])}</td>"
                f"<td class=num>{esc(x['min_sqft'])}</td><td class=num>{esc(x['max_sqft'])}</td>"
                f"<td>{esc(x['initial_roll_year'])}</td>"
                f"<td class=num>{esc(x['max_tax_rate'])}</td><td>{esc(x['max_tax_unit'])}</td>"
                f"<td>{esc(x['backup_tax_flag'])}</td>"
                f"<td class=num>{esc(x['backup_tax_rate'])}</td></tr>"
                for x in rate_for_sched
            )
            sched_html.append(
                f"""
<div class=sched><h3>{esc(s['label'])}</h3>
<p><b>rate_type</b> {esc(RATE_TYPE_BY_CFD.get(c.get('cfd_type'), ''))} <small>({esc(c.get('cfd_type'))})</small> · <b>Calculation Type</b> {esc(c.get('calculation_type'))}
 (confidence {c.get('confidence', 0):.2f}) · <b>charged on</b> {esc(c.get('charged_on'))}<br>
<small>Why: {esc(c.get('reason'))} — p.{esc(c.get('evidence_page'))} “{esc(c.get('evidence_quote'))}”</small></p>
<p><b>Base year</b> {esc(s['base_fiscal_year'])} · <b>Escalation</b> {esc(e['type'])} {esc(e['percent_per_year'])}%
 <small>p.{esc(e['page'])} “{esc(e['quote'])}”</small></p>
<p><small><b>Backup tax</b> {esc(s['backup_tax']['quote'])}<br><b>Exemptions</b> {esc(s['exemptions']['quote'])}<br>
<b>Term</b> {esc(s['term']['quote'])}</small></p>
<table><tr><th>#</th><th>rate_type</th><th>class_id</th><th>class_name</th><th>class_description</th>
<th>class_other</th><th>land_use</th><th>min_sqft</th><th>max_sqft</th><th>initial_roll_year</th>
<th>max_tax_rate</th><th>max_tax_unit</th><th>backup_tax_flag</th><th>backup_tax_rate</th></tr>{row_html}</table></div>"""
            )
        check_html = "".join(
            f"<li class={'good' if c['ok'] else 'bad'}>{'✓' if c['ok'] else '✗'} [{esc(c['scope'])}] "
            f"{esc(c['check'])} <small>{esc(c['detail'])}</small></li>"
            for c in r["checks"]
        )
        u = r["usage"]
        cards.append(
            f"""
<section id=d{i}><h2>{esc(r['file'])}</h2>
<p>{esc(r['extract']['district_name'])} · {esc(r['kind'])} · {r['pages']} pages · {r['chars']:,} chars</p>
{''.join(sched_html)}
<h4>Checks</h4><ul>{check_html}</ul>
<p><small>classify: {u['classify']['in']:,} in / {u['classify']['out']:,} out ({u['classify']['reasoning']:,} reasoning)
 ${u['classify']['usd']:.4f} billed {u['classify']['seconds']}s ·
extract: {u['extract']['in']:,} in / {u['extract']['out']:,} out ({u['extract']['reasoning']:,} reasoning)
 ${u['extract']['usd']:.4f} billed {u['extract']['seconds']}s</small></p>
<div id=d{i}-sql>{sql_panel_html(r, debt_ids)}</div>
</section>"""
        )

    return f"""<!doctype html><meta charset=utf-8><title>PROTOTYPE classify→extract spike</title>
<style>body{{font:14px system-ui;margin:24px;max-width:1600px;background:#fff;color:#111}}
table{{border-collapse:collapse;margin:6px 0;background:#fff}}td,th{{border:1px solid #ccc;padding:3px 6px;vertical-align:top}}
a{{color:#0645ad}}
.good{{color:#176317}}.bad{{color:#b00020}}.num{{text-align:right}}section{{border-top:3px solid #333;margin-top:28px}}.sched{{background:#f6f6f6;padding:8px;margin:8px 0}}
.banner{{background:#fff3cd;padding:8px;border:1px solid #e0c060}}
.sql-panel{{background:#f4f4f8;padding:8px;margin:8px 0;border:1px solid #ccc}}
.sql-panel pre.sql{{white-space:pre-wrap;max-height:280px;overflow:auto;font:12px ui-monospace,monospace;background:#fff;color:#111;padding:8px}}
.sql-bar{{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:6px 0}}
.sql-bar input.debt-id{{width:8em}} .hint{{color:#444;font-size:12px}}
.sql-actions{{display:flex;flex-wrap:wrap;gap:8px;margin:12px 0}}</style>
<p class=banner><b>PROTOTYPE — throwaway.</b> Ticket: Classify → extract spike.
One CSV per RMA under <code>out/rates/</code> and one SSMS script under <code>out/sql/</code>, columns of <code>[dbo].[Rate]</code> as scripted 2026-12-09
(<code>assets/dbo.Rate.2026-12-09.ddl.sql</code>).
<code>rate_type</code> 1 = Facilities, 2 = Services. Maintenance and unknown stay blank. There is no CFD Type column.
<code>min_sqft</code> / <code>max_sqft</code> are inclusive. A hyphen range keeps both printed ends (2,401–2,600 → 2401 and 2600). <code>&lt;x</code> and “less than x” are non-inclusive, so <code>max_sqft</code> is x−1 (&lt;2,400 → 0 and 2399).
<code>max_tax_text</code> and <code>backup_tax_text</code> are left blank. Current-year rates are blank; this spike does not escalate.
<code>debt_id</code> is required to INSERT (FK to <code>dbo.Debt.DebtId</code>) — type it per document below, or put a map in <code>prototype-spike/debt-ids.json</code> and re-run <code>--export-only</code>.</p>
<h1>Summary</h1>
<p>{len(done)}/{len(results)} documents extracted · <b>{runtime_label} {format_duration(wall_seconds)}</b> ({float(wall_seconds):.1f}s) · billed ${total_usd:.2f} · ${per_doc:.3f} billed per document ·
projected ${per_doc * BATCH_SIZE_FOR_PROJECTION:.0f} billed per {BATCH_SIZE_FOR_PROJECTION}-document Batch ·
{in_tok:,} input / {out_tok:,} output tokens<br>
Calculation Type picks across all Schedules: {esc(type_counts)}</p>
<div class=sql-actions>
<button type=button id=download-approved>Download approved SQL (SSMS)</button>
<button type=button id=download-debt-ids>Download debt-ids.json</button>
<span class=hint>Approve a document only after you have reviewed its Rate table. Downloaded approved scripts set <code>@approved = 1</code> so F5 in SSMS inserts. On-disk <code>out/sql/</code> files stay preview-only until you change that flag.</span>
</div>
<table><tr><th>Document</th><th>Read as</th><th>Pages</th><th>Schedules</th><th>Calc Type (conf.)</th><th>Rate rows</th><th>Failed checks</th><th>Billed</th><th>Time</th><th>SQL / debt_id</th></tr>{''.join(rows)}</table>
{''.join(cards)}
<script>
(function () {{
  function debtId(panel) {{
    var raw = ((panel.querySelector('.debt-id') || {{}}).value || '').trim();
    return /^\\d+$/.test(raw) ? raw : null;
  }}
  function fill(panel) {{
    var tpl = panel.querySelector('.sql-template').value;
    var id = debtId(panel);
    var ok = panel.querySelector('.approve').checked && !!id;
    var sql = tpl
      .replace(/DECLARE @debt_id INT = [^;]+;/, 'DECLARE @debt_id INT = ' + (id || 'NULL') + ';')
      .replace(/DECLARE @approved BIT = [01];/, 'DECLARE @approved BIT = ' + (ok ? '1' : '0') + ';');
    panel.querySelector('.sql').textContent = sql;
    return sql;
  }}
  function download(name, text) {{
    var blob = new Blob([text], {{type: 'text/plain'}});
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    URL.revokeObjectURL(a.href);
  }}
  document.querySelectorAll('.sql-panel').forEach(function (panel) {{
    panel.addEventListener('input', function () {{ fill(panel); }});
    panel.addEventListener('change', function () {{ fill(panel); }});
    fill(panel);
    panel.querySelector('.copy-sql').addEventListener('click', function () {{
      var sql = fill(panel);
      function selectSql() {{
        var pre = panel.querySelector('.sql');
        var range = document.createRange();
        range.selectNodeContents(pre);
        var sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
      }}
      if (navigator.clipboard && navigator.clipboard.writeText) {{
        navigator.clipboard.writeText(sql).catch(selectSql);
      }} else {{
        selectSql();
      }}
    }});
    panel.querySelector('.download-sql').addEventListener('click', function () {{
      download(panel.dataset.stem + '.sql', fill(panel));
    }});
  }});
  document.getElementById('download-approved').addEventListener('click', function () {{
    var parts = [];
    document.querySelectorAll('.sql-panel').forEach(function (panel) {{
      if (!panel.querySelector('.approve').checked || !debtId(panel)) return;
      parts.push(fill(panel).trim());
    }});
    if (!parts.length) {{
      alert('Tick Approved and set debt_id on at least one document.');
      return;
    }}
    download('approved-rate-inserts.sql', parts.join('\\nGO\\n\\n'));
  }});
  document.getElementById('download-debt-ids').addEventListener('click', function () {{
    var map = {{}};
    document.querySelectorAll('.sql-panel').forEach(function (panel) {{
      var id = debtId(panel);
      if (id) map[panel.dataset.file] = Number(id);
    }});
    if (!Object.keys(map).length) {{
      alert('Set at least one debt_id first.');
      return;
    }}
    download('debt-ids.json', JSON.stringify(map, null, 2));
  }});
}})();
</script>"""


def publish(results, wall_seconds=None):
    debt_ids = load_debt_ids()
    if wall_seconds is not None:
        (OUT / "run.json").write_text(json.dumps({"wall_seconds": round(wall_seconds, 1)}, indent=1) + "\n")
    meta = load_run_meta()
    (OUT / "results.json").write_text(json.dumps(results, indent=1))
    (OUT / "report.html").write_text(render(results, debt_ids, meta.get("wall_seconds")))
    written = write_rate_csvs(results)
    sqls = write_rate_sqls(results, debt_ids)
    for source, name, count in written:
        print(f"  csv {name}: {count} rows  ({source})", flush=True)
    for source, name, count in sqls:
        print(f"  sql {name}: {count} rows  ({source})", flush=True)
    if debt_ids:
        print(f"debt-ids loaded: {len(debt_ids)}", flush=True)
    print(f"Report: {OUT / 'report.html'}")
    print(f"CSVs: {RATES_DIR}")
    print(f"SQL: {SQL_DIR}")


def main():
    started = time.time()
    SANDBOX.mkdir(exist_ok=True)
    OUT.mkdir(exist_ok=True)
    # Avoid fine-grained CURSOR_API_KEY poisoning the CLI (it breaks -p auth).
    os.environ.pop("CURSOR_API_KEY", None)
    args = [a for a in sys.argv[1:] if a != "--export-only"]
    if "--export-only" in sys.argv:
        results = json.loads((OUT / "results.json").read_text())
        if args:
            results = [r for r in results if any(a in r.get("file", "") for a in args)]
        publish(results)
        return
    docs = [d for d in DOCS if not args or any(o in d.name or o in d.parent.name for o in args)]
    if not args:
        for directory in (RATES_DIR, SQL_DIR):
            if directory.exists():
                for child in directory.iterdir():
                    if child.is_file():
                        child.unlink()
    print(f"Model={MODEL} docs={len(docs)} workers={WORKERS} agent={AGENT_BIN}", flush=True)
    print("OCR / text pass...", flush=True)
    with cf.ThreadPoolExecutor(4) as ex:
        list(ex.map(read_pages, docs))
    with cf.ThreadPoolExecutor(WORKERS) as ex:
        results = list(ex.map(run_doc, docs))
    publish(results, wall_seconds=time.time() - started)
    print(f"Billed ${spent['cents']/100:.3f}.")


if __name__ == "__main__":
    main()
