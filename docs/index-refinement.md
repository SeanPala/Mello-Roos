# Optional index escalation review

In **Workflows**, choose **Index refinement and inventory** or add **Refine index rules** after a complete extraction. Keep the unchanged baseline as the primary extraction for a paired trial. The index step reads the parent's linked review, original page text and a frozen set of catalog candidates. Running it against a provider makes another model call. The offline checks below exercise parsing and validation using saved answers, with no paid calls.

Open **All activity** on a document run, then inspect the index step. Expand each Schedule under **Index refinement**. Compare the input with the validated candidate and inspect each quoted page, proposed series, catalog match and reason for withholding an unsupported value. The complete typed proposal remains under Original output. Review changes before saving. The original candidate and any earlier human revisions remain available.

## What the checks establish

- The [BAML task](../baml_src/index_refinement_prompt.baml) requests one decision per Schedule, including non-index predictions. It distinguishes the governing maximum from prepayment and cost provisions. It keeps observation dates separate from effective dates and captures component definitions, comparisons, lags, weights, discretion and successor language.
- The [source checks](../web/History/IndexEvidence.cs) verify each cited page, examine the method, distinguish ENR Construction and Building, and check the scope of multi-Schedule changes. A proposed percentage must appear both in its own citation and the governing clause. A fixed year needs a reference observation. Unsupported dates and reversed bounds are withheld. Ambiguous scope or conflicting method evidence leaves the prior answer in place for review.
- The [refinement](../web/History/IndexRefinement.cs) changes only established Schedule escalation fields and supporting context. It passes the candidate through the normal exporter against the prepared text. It never changes Rate values or adds database columns. The proposed evidence, checked differences, catalog version and reasons live in `review_context.index_refinement`. Two components retain separate observations and cannot share a single series ID. A stated latest-available reading can legitimately leave the period blank.
- Citation checks cannot independently verify OCR, completeness, legal applicability or accuracy. An untouched original may still contain unsupported fields. The refinement produces a proposal, grants no approval, retrieves no index readings and applies no tax formulas.

## Private catalog setup

A reviewer should prepare a correctly quoted UTF-8 CSV using the following exact column order. This example uses synthetic data. Set `MELLOROOS_INDEX_CATALOG_PATH` to its private path only when the real crosswalk is ready. Leave it unset for formula-only review. New series IDs cannot be assigned without a catalog.

```csv
series_id,family,name,publisher,geography,population,frequency
DEMO,cpi,Consumer Price Index,BLS,"Example City, CA",All Urban Consumers,monthly
```

Use the source wording. Families are `cpi`, `enr_cci`, `enr_bci` or `other`. Frequency is `monthly`, `quarterly`, `semiannual`, `annual` or `unknown`. IDs, names and publishers are required. CPI also requires geography and population. The original five-field export with unquoted commas must first be corrected and mapped to these fields. The loader rejects malformed rows, repeated headers, duplicate IDs and unsupported categories before launching the trial.

The optional `MELLOROOS_INDEX_PERIODS_PATH` supplies reviewed period coverage only. Use a distinct key per row and resolve conflicting duplicates before creating this file. Do not supply the raw values export.

```csv
series_id,year,period
DEMO,2024,M12
```

The accepted codes are M01–M13, Q01–Q05 and S01–S03. For a fixed year with supplied coverage, the check considers that year. For a recurring requirement, it checks whether the period appears in any supplied year for that series. A coverage gap flags a possible mismatch. The source observation stays intact even when a proposed series ID is withheld. Without coverage for that series, the check can only compare its stated frequency. No successor or substitute month is inferred.

A new batch freezes the parsed catalog and coverage as a private content-addressed artifact. Changing the input files leaves that batch untouched. A series can be assigned only when one proposed ID agrees with one supported identity in that frozen catalog. Match identity using the quoted name, publisher, geography and population. Keep ambiguous names, historical labels and unsupported IDs in the evidence. The catalog is limited to 2,000 series and files to 16 MiB each. The combined review, source and catalog request is limited to 500,000 characters.

## Offline checks

From the repository root with .NET 10, Python 3, BAML 0.28.0, Node and Playwright Chromium installed, run

```sh
baml check
baml test -i 'root::Index proposals retain independent observations and scope decisions' -i 'root::Index prompt includes the source, parent and frozen catalog without calling a model'
dotnet build tests/IndexRefinementChecks --disable-build-servers -m:1
dotnet tests/IndexRefinementChecks/bin/Debug/net10.0/MelloRoos.IndexRefinementChecks.dll
node tests/index-history.cjs
```

Add `--pdf-controls` to the DLL invocation when Poppler and the local reference PDFs are present. It verifies a Casitas RMA where an ENR Building Cost Index appears in prepayment while the maximum increases by 2%. The second source is a notice excerpt with a prior July CPI-U observation, a 4% floor and a July 1, 2015 start. These checks pass supplied proposals through actual source matching and the Python exporter. They do not measure model quality on either document.

For a future authorized comparison, include broad county inputs, unrelated RMA families, routine fixed increases, index references outside maximum clauses, historical geographies, two-index rules and different Schedules in one RMA. Freeze the baseline and trial on identical inputs. Compare final outputs and retained intermediate answers. Report missed and invented rules, changes lost on export, justified blanks, unnecessary warnings, failures, elapsed time and costs. Use the ordinary assessment alongside distinct human checks. Keep the step optional until a reviewer chooses it after examining material regressions.
