"""PROTOTYPE — throwaway classify -> extract spike for ticket 09. Not production.

Uses Cursor Agent CLI (`agent -p`) against the logged-in Pro session.
Fine-grained dashboard API keys (`grok_…`) currently fail both cursor-sdk and
`agent --api-key`; `agent login` works. No OpenAI/Gemini keys needed.

Setup:
  agent login   # once; must be Pro with model access
  # optional: SPIKE_MODEL / SPIKE_WORKERS / SPIKE_DOC_CAP in the environment

Run:
  python3 .scratch/county-batch-extraction/prototype-spike/spike.py
  # optional filter: ... spike.py "CFD 6, RMA"

Out: prototype-spike/out/report.html (+ results.json, cached page text). Wipe out/ freely.
"""

from __future__ import annotations

import concurrent.futures as cf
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
DOC_CAP = int(os.environ.get("SPIKE_DOC_CAP", "17"))
BATCH_SIZE_FOR_PROJECTION = 250
WORKERS = int(os.environ.get("SPIKE_WORKERS", "2"))
AGENT_BIN = os.environ.get("SPIKE_AGENT_BIN") or shutil.which("agent") or "agent"

DOCS = sorted((REPO / ".scratch/county-batch-extraction/spike-docs").glob("*.pdf")) + [
    REPO / "Reference-Docs" / name
    for name in [
        "Casitas Municipal Water District, CFD 2013-1, RMA (1).pdf",
        "City of Fillmore, CFD 2, RMA.pdf",
        "City of Fillmore, CFD 3, RMA.pdf",
        "City of Fillmore, CFD 6, RMA.pdf",
        "City of Fillmore, CFD 8, RMA.pdf",
        "City of Fillmore, CFD 1, RMA (1).pdf",
        "CFD No. 2000-1, RMA (1).pdf",
    ]
]

STARTER_TYPES = """\
Starter Calculation Types (the ONLY types you may assign; anything else is "none"):
- "1": CFD Type Facilities. Charged on Residential Floor Area (building square feet, BSF): rate classes are bands of residential floor area. Escalation: Percentage, Percentage + $ Amount, or None.
- "2": CFD Type Services. Charged Per Residential Unit (a flat amount per dwelling unit). Escalation: Percentage or Index.
- "3": CFD Type Maintenance. Charged Per Residential Unit. Escalation: Percentage or Index.
- "none": the Schedule does not clearly fit any of the three above (e.g. per acre, per zone, per parcel, land-use classes priced per acre, mixed bases). Never force-fit.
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
                    "calculation_type": {"type": "string", "enum": ["1", "2", "3", "none"]},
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
                re.search(r"sq|feet|floor|bsf|area", s["charged_on"], re.I),
                s["charged_on"],
            )
        if s["calculation_type"] in ("2", "3"):
            add(
                s["label"],
                "type 2/3 basis looks per unit",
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
    rec = {"file": pdf.name, "source": "stakeholder" if "spike-docs" in str(pdf) else "Reference-Docs"}
    t0 = time.time()
    try:
        data = read_pages(pdf)
        rec.update(kind=data["kind"], pages=len(data["pages"]), chars=sum(len(p) for p in data["pages"]))
        with lock:
            if spent["docs"] >= DOC_CAP:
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


def esc(x):
    return html.escape(str(x if x is not None else "—"))


def doc_usd(r):
    return sum(u["usd"] for u in r.get("usage", {}).values())


def render(results):
    done = [r for r in results if "extract" in r]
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
                f"<td colspan=7 class=bad>{esc(r.get('error'))}</td></tr>"
            )
            continue
        fails = sum(not c["ok"] for c in r["checks"])
        types = ", ".join(f"{s['calculation_type']} ({s['confidence']:.2f})" for s in r["classify"]["schedules"])
        nrows = sum(len(s["rate_rows"]) for s in r["extract"]["schedules"])
        rows.append(
            f"<tr><td><a href='#d{i}'>{esc(r['file'])}</a><br><small>{esc(r['source'])}</small></td>"
            f"<td>{esc(r['kind'])}</td><td>{r['pages']}</td><td>{len(r['classify']['schedules'])}</td>"
            f"<td>{esc(types)}</td><td>{nrows}</td><td class={'bad' if fails else 'good'}>{fails}</td>"
            f"<td>${doc_usd(r):.3f}</td><td>{r['seconds']}s</td></tr>"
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
            row_html = "".join(
                f"<tr><td>{esc(x['class_label'])}</td><td>{esc(x['description'])}</td>"
                f"<td class=num>{x['amount']:,}</td><td>{esc(x['unit'])}</td><td>{x['page']}</td>"
                f"<td><small>{esc(x['quote'])}</small></td></tr>"
                for x in s["rate_rows"]
            )
            sched_html.append(
                f"""
<div class=sched><h3>{esc(s['label'])}</h3>
<p><b>CFD Type</b> {esc(c.get('cfd_type'))} · <b>Calculation Type</b> {esc(c.get('calculation_type'))}
 (confidence {c.get('confidence', 0):.2f}) · <b>charged on</b> {esc(c.get('charged_on'))}<br>
<small>Why: {esc(c.get('reason'))} — p.{esc(c.get('evidence_page'))} “{esc(c.get('evidence_quote'))}”</small></p>
<p><b>Base year</b> {esc(s['base_fiscal_year'])} · <b>Escalation</b> {esc(e['type'])} {esc(e['percent_per_year'])}%
 <small>p.{esc(e['page'])} “{esc(e['quote'])}”</small></p>
<p><small><b>Backup tax</b> {esc(s['backup_tax']['quote'])}<br><b>Exemptions</b> {esc(s['exemptions']['quote'])}<br>
<b>Term</b> {esc(s['term']['quote'])}</small></p>
<table><tr><th>Class</th><th>Description</th><th>Amount</th><th>Unit</th><th>Page</th><th>Quote</th></tr>{row_html}</table></div>"""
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
</section>"""
        )

    return f"""<!doctype html><meta charset=utf-8><title>PROTOTYPE classify→extract spike</title>
<style>body{{font:14px system-ui;margin:24px;max-width:1300px}}table{{border-collapse:collapse;margin:6px 0}}td,th{{border:1px solid #ccc;padding:3px 6px;vertical-align:top}}
.good{{color:#176317}}.bad{{color:#b00020}}.num{{text-align:right}}section{{border-top:3px solid #333;margin-top:28px}}.sched{{background:#f6f6f6;padding:8px;margin:8px 0}}
.banner{{background:#fff3cd;padding:8px;border:1px solid #e0c060}}</style>
<p class=banner><b>PROTOTYPE — throwaway.</b> Ticket: Classify → extract spike.
Cursor Agent CLI model <code>{esc(MODEL)}</code>, ask mode (read-only). Usage counts against your Cursor plan.
Billed $ may be 0 for plan-included usage; token counts are the reliable figure for later Clairic/Jev comparison.</p>
<h1>Summary</h1>
<p>{len(done)}/{len(results)} documents extracted · billed ${total_usd:.2f} · ${per_doc:.3f} billed per document ·
projected ${per_doc * BATCH_SIZE_FOR_PROJECTION:.0f} billed per {BATCH_SIZE_FOR_PROJECTION}-document Batch ·
{in_tok:,} input / {out_tok:,} output tokens<br>
Calculation Type picks across all Schedules: {esc(type_counts)}</p>
<table><tr><th>Document</th><th>Read as</th><th>Pages</th><th>Schedules</th><th>Calc Type (conf.)</th><th>Rate rows</th><th>Failed checks</th><th>Billed</th><th>Time</th></tr>{''.join(rows)}</table>
{''.join(cards)}"""


def main():
    SANDBOX.mkdir(exist_ok=True)
    OUT.mkdir(exist_ok=True)
    # Avoid fine-grained CURSOR_API_KEY poisoning the CLI (it breaks -p auth).
    os.environ.pop("CURSOR_API_KEY", None)
    only = sys.argv[1:]
    docs = [d for d in DOCS if not only or any(o in d.name for o in only)]
    print(f"Model={MODEL} docs={len(docs)} workers={WORKERS} agent={AGENT_BIN}", flush=True)
    print("OCR / text pass...", flush=True)
    with cf.ThreadPoolExecutor(4) as ex:
        list(ex.map(read_pages, docs))
    with cf.ThreadPoolExecutor(WORKERS) as ex:
        results = list(ex.map(run_doc, docs))
    (OUT / "results.json").write_text(json.dumps(results, indent=1))
    (OUT / "report.html").write_text(render(results))
    print(f"Billed ${spent['cents']/100:.3f}. Report: {OUT / 'report.html'}")


if __name__ == "__main__":
    main()
