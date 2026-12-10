# Classify → extract spike

Type: prototype
Status: resolved
Blocked by: 03, 11

## Question

Against a small mixed set (Reference-Docs + stakeholder test RMAs), does a throwaway spike of **classify → structured extract** (model-agnostic; provisional Path, not Jev/Clairic as v1 defaults) plus cheap regex validation feel right for coverage and cost — enough to react to before freezing Paths in the destination spec? Record enough to support a later **Clairic/Jev cost comparison**, but do not require those vendors in the spike. Link the prototype artifact; do not productize it in this ticket.

## Answer

**Yes — enough signal to react.** Classify → structured extract → regex validation is a workable provisional Path shape. Do not productize this script; use the report to pick the next Path / Calculation Type decisions.

### Artifact

- Runner: `.scratch/county-batch-extraction/prototype-spike/spike.py`
- Report: `.scratch/county-batch-extraction/prototype-spike/out/report.html`
- Raw: `.scratch/county-batch-extraction/prototype-spike/out/results.json`
- Runtime: Cursor Agent CLI (`agent -p --mode ask`, model `composer-2.5`) on the logged-in Pro session. Fine-grained dashboard API keys (`grok_…`) failed both `cursor-sdk` and `agent --api-key`; CLI login works. Plan-billed usage reported **$0**; use token counts for Clairic/Jev comparison.

### Set (17 / 17 extracted)

10 stakeholder + 5 Reference-Docs + 2 short scans. Starter Calculation Types **1–3** only (+ `none`).

### Verdict criteria

1. **Schedule / type picks.** Mostly `none` (27 Schedules) vs type `2` (4). No type `1` or `3` in this set. One doc (`5. CFD 2023-09, IA 2`) returned **zero** Schedules. The TRA-style doc (`8. CFD 2014-01`) exploded into **9** Schedules — review UX must tolerate multi-Schedule noise. Per-acre / land-use / zone bases correctly fell to `none` under the starter-type rule (e.g. Fillmore CFD 6).
2. **Rate-row correctness (cheap checks).** 11 failed checks across 17 docs. Common miss: escalation percent string not found on the cited page (format mismatch). A few missing/empty evidence quotes and one empty rate table (`CFD 113` Services). Majority of docs had **0** failed checks; amounts usually matched cited pages.
3. **Batch-scale cost.** ~396k input / ~92k output tokens for 17 docs (~23k in / ~5.4k out per doc). At 250 docs ≈ **5.8M in / 1.4M out**. Wall ~38s/doc with 2 workers (~5.5 min for 17). Billed $0 on Pro plan-included CLI usage.

### React-to notes (not decisions)

- Starter types 1–3 cover little of this mixed set; Path/catalog work should expand easy types or accept heavy `none` → mandatory review.
- Empty classify on one stakeholder RMA needs a harder Path or OCR/layout check.
- Escalation validation needs looser matching before trusting the fail count as quality signal.

## Comments

### Round 1 (human, 2026-12-08)

- **Set:** 10 stakeholder test RMAs (copied to `spike-docs/`, not committed) + 5 readable Reference-Docs + 2 short scans (Fillmore CFD 1, CFD No. 2000-1). Excludes Series 2002 and the disclosure report. 17 documents, 6 scanned; all OCR cleanly.
- **Classify against starter types 1–3 only** (Facilities by BSF, Services per unit, Maintenance per unit), "none" otherwise. Note: type 3 is Maintenance, which [How rates and computation work](11-how-rates-and-computation-work.md) set aside for now.
- **Output:** one HTML report + raw JSON; throwaway branch `prototype/classify-extract-spike`.
- **Verdict basis:** Schedule split and type picks, Rate-row correctness, cost per document at Batch scale, judged by eye.

### Model selection (2026-12-08)

- OpenAI key returns 401; owner chose Gemini.
- Owner chose Gemini 4 Carbon over a bake-off. The Gemini key is free tier and Carbon is paid-only, so the owner switched to Gemini 4 Hydrogen.
- Hydrogen and 3.8 Flash both returned 503 "high demand" on the free tier, even for a trivial prompt. Blocked on capacity or billing.
- Noted for later: Google's **Gemini Decision 1** (calibrated choice / yes-no, Jev-like) is a candidate classify Path once System One models are back in scope.

Spike script: `prototype-spike/spike.py` (ready, uncommitted). Page text for all 17 is cached in `prototype-spike/out/text/`, so a rerun skips OCR. To resume once a model is reachable: `python3 .scratch/county-batch-extraction/prototype-spike/spike.py` (set `SPIKE_MODEL` and the `SPIKE_PRICE_*` variables to switch model). Paused by the owner on 2026-12-08; claim released.

### Run (2026-12-09)

- Reclaimed; switched from Gemini/OpenAI to Cursor Agent CLI after Pro login (`spala@sandiego.edu`).
- Full 17-doc run completed; report opened. Ticket resolved with verdict above.

### Starter types (human, 2026-12-09)

CFD 2000-1 (Lake Elsinore Unified School District, SARMA) is a fixed dollar per unit by Building Square Footage band: catalog Type 1, escalation None. The spike had labeled it `none` because the Type 1 wording sounded like a charge on floor area rather than a flat amount per unit.

Future runs classify Type 1 (that shape) and Type 2 (Services, one flat amount per unit). Catalog Type 3 (Maintenance per unit) is no longer a classify target; it took that slot and is removed. Maintenance stays ignored ([How rates and computation work](11-how-rates-and-computation-work.md)). The Lake Elsinore `out/results.json` is from the prior prompt and was not reclassified.

### SQL insert iteration (2026-12-09)

Throwaway follow-on, still not productizing: `spike.py --export-only` now writes one SSMS script per RMA under `prototype-spike/out/sql/` and a SQL panel on `report.html`. F5 previews the `[dbo].[Rate]` rows; INSERT+COMMIT only when `@approved = 1` and `@debt_id` is set (FK to `dbo.Debt.DebtId`). Optional `prototype-spike/debt-ids.json` bakes keys into the scripts. One `debt_id` per RMA in this spike; per-Schedule binding stays on ticket 07.
