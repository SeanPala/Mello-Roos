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
CSV files, `review_context.json`, and an export `manifest.json`. The table
rows contain explicit JSON nulls for unused columns. Review keys are temporary;
the proposed six-table schema is not deployed, and these files are not SQL
INSERT statements. OCR pages and input errors are recorded in the batch
manifest. Check OCR-derived numbers against the source PDF during review.

The existing web review and `extract-cfd` paths still use their older extraction
and SQL projection. The batch's typed output is the reviewable artifact for
evaluating a replacement; it does not feed the old two-table SQL generator.
