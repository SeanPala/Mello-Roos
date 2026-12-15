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

The web app's default page now runs the same typed BAML function and exporter.
It shows all six review tables, source evidence, and the PDF; validated edits
and source PDFs are saved in that browser. The previous extractor and SQL-run
history remain at `/index.html`. The new six-table path does not produce SQL
inserts or approve runs because the proposed database tables have not been
deployed. Review the JSON and CSV drafts before using them elsewhere.

On the Google Cloud VM, the deployment script packages the pinned BAML 0.28.0
function as a Linux executable inside each release. BAML is needed by root at
deployment time, while the running web service uses the packaged executable.
After installing the BAML CLI for root, deploy the pushed branch with
`scripts/deploy-gcp-vm.sh codex/baml-schema-integration` as root. The script
checks BAML, publishes the web app, packages the extractor, and rolls back the
service if startup fails.
