> Historical workflow notes for the six-table exporter. The active contract is [Current CFD extraction contract](current-cfd-extraction-contract.md).

# Batch review of RMA PDFs with BAML

The batch runner treats each selected PDF as a complete RMA. It uses the existing
`TextAcquisition` page extraction and Tesseract OCR fallback, then calls
`ExtractCfdRateReview`. It does not locate an RMA appendix inside a bond package.
Preparation rejects PDFs over 75 pages or text that has no recognizable CFD/RMA
terms. This is a loose input check, not a legal or document classification.

The default inventory is every PDF with `RMA`, `FARMA`, or `SARMA` in its filename,
including the ten curated files under `.scratch/county-batch-extraction/spike-docs`.
Generated output directories are excluded. Check the inventory first:

```bash
python3 scripts/batch_cfd_rate_review.py --list
```

The versioned [Calculation Type catalog](../catalog/calculation_types.json) has
29 consecutive codes. The expert draft numbered its last nine entries 24–32;
the catalog corrects them to 21–29 and retains `original_expert_number` for
traceability. Type 29 describes a two-Schedule Facilities/Services pairing,
so it is not assigned as either Schedule's code. The BAML extraction receives
the catalog and suggests a code per Schedule from purpose, selector dimensions,
and charge basis; escalation is a consistency check. Ambiguous and unmatched
Schedules keep a null code. A code is descriptive and does not approve an
executable computation method.

To prepare all page-labeled source text and OCR metadata without model calls:

```bash
python3 scripts/batch_cfd_rate_review.py --prepare-only
```

With a working `OPENAI_API_KEY`, run the typed model and export the six proposed
table row sets:

```bash
python3 scripts/batch_cfd_rate_review.py
```

For one PDF, use `--pdf 'Reference-Docs/City of Fillmore, CFD 2, RMA.pdf'`.
Use `--refresh` to rerun successful jobs. The runner retries failed jobs on the
next invocation and skips completed jobs when the PDF, BAML prompt, and model
are unchanged. `--model` selects another OpenAI model.

Results live under `output/cfd-baml-batch/`. `batch_manifest.json` summarizes
each PDF's status. Each document directory contains `source.txt`,
`source_meta.json`, `raw_review.json`, and `tables/` with `sql_rows.json`, six
CSV files, `inserts.sql`, `legacy_inserts.sql`, `review_context.json`, `calculation_type_lookup.json`,
and an export `manifest.json`. The Schedule rows contain `calculation_type_code`.
The review context, table manifest, per-document `job.json`, and batch manifest
show each Schedule's code, catalog description, and matching reason. The web
review overview shows the code and description as well.

The CSVs contain only insert columns from the proposed six-table schema plus
`source_file_path`. Identity columns are omitted; child foreign keys contain
the `@schedule_1`, `@rate_1`, or `@backup_rule_1` variables assigned in
`inserts.sql`. Unresolved required values, including a missing `debt_id`, use
visible `[field_missing]` placeholders in CSV and SQL. Replace these before
executing SQL. The same export also writes `tables/legacy/cfd_rate_types.csv`
and `tables/legacy/cfd_rates.csv`: a lossy projection into the Dec 11
two-table shape (parent identity / rate FK named `cfd_rate_type_id`, not
`cfd_type_id`). Structured backup columns are omitted; a short summary may
appear in `backup_tax_text`. That legacy shape has no Calculation Type column,
so its CSVs do not contain the catalog code. Current-year rate fields stay blank.
The proposed tables have not been deployed, and the source values still require human
review. OCR pages and input errors are recorded in the batch manifest. Check
OCR-derived numbers against the source PDF during review.

The CFD rate review web page (`/cfd-review.html`) uses this same BAML extract
and `export_cfd_rate_review.py` path, including insert-shaped CSV/JSON and
`inserts.sql` downloads. Its Results view toggle shows either the original
two-table draft or the detailed six-table review, one at a time. Both views
allow row edits and download insert-shaped JSON and SQL. Original-schema edits
are saved separately from detailed-schema edits because the projection loses
structured fields. Both SQL scripts are previews and require checking against
the target database DDL before execution. Saved reviews from before the toggle
are projected when first switched. The older
signed-in extractor (`/index.html`) and
`extract-cfd` CLI still use the two-table `cfd_types` / `cfd_rates` projection.
