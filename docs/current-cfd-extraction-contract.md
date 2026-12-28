# Current CFD extraction contract

Levy purpose and `rate_type_id` are the same field. The active BAML function `ExtractCfdRateReview` receives prepared RMA text and a model name. It returns Schedules with nested Rates, their facts, evidence and issues. The exporter generates display order and review-local links by traversal, then flattens the result into `cfd_schedules`, `cfd_rates` and `review_context`. Existing linked reviews remain readable. Search and storage use the run ID. The table and JSON editor display positive local IDs. The downloadable review JSON retains internal links for reprocessing.

The exporter assigns negative, review-only `cfd_schedule_id` and `cfd_rate_id` values in `sql_rows.json`. Insert SQL omits both IDs, inserts the Schedule first, and uses its SQL Server generated identity for each linked Rate. The target `cfd_schedule_id` and `cfd_rate_id` columns must be configured to generate identities; the screenshots show primary keys but do not establish the identity property. Rate `debt_id` and `initial_roll_year` inherit from the linked Schedule and are checked for consistency.

`rate_type_id` uses 0 Unknown, 1 Facilities, 2 Services, 3 Maintenance, and 4 Environment. The model should identify the best supported type, with 0 available for genuinely unresolved or other purposes. `initial_roll_year` is the year starting the **original base rate fiscal period**, not automatically the first levy year. It may be null with a soft issue. First levy year remains in `review_context.schedule_facts` when stated.

`escalation_type_id` uses `type.escalation`: 0 None, 1 Percentage, 5 Amount, 10 Index, 11 Index (Min %), 12 Index (Max %), 13 Index (Min %, Max %), 14 Index Plus %, 19 Index (Custom), 30 ENRCCI, 31 ENRCCI (Min %), 32 ENRCCI (Max %), 33 ENRCCI (Min %, Max %), and 40 Index (Average of 2). Unknown stays null with a soft issue. Type 0 requires source support for no escalation.

`class_id` is assigned by the exporter, starting at 1 in first-appearance order within each Schedule. The model supplies class labels, property use, other eligibility criteria and square-footage bounds. Printed designations such as Class B belong in `class_name`. A repeated definition reuses its ID even if the amount differs. Four Single Family bands get four IDs. A class description alone is sufficient. General land use also qualifies when the extracted pattern explicitly selects by land use or tax class. A Rate without a class definition or band keeps a null ID. Linked review JSON and SQL rows carry the same generated IDs. IDs are recalculated when the review is validated and may change if rows are reordered or definitions edited.

`cfd_area` stores actual geographic designations at Schedule scope, using the literal `districtwide` when the source supports districtwide applicability. Null means the Area is unresolved and calls for a soft issue. Extract every source class and Area assignment, even when amounts match.

Square-footage bands use inclusive whole-number endpoints. BAML reports the original comparisons. The exporter converts strict lower bounds to N+1 and strict upper bounds to N−1. Inclusive endpoints retain N, including reversed comparisons such as 1500 ≤ BSF. For example, 1500 < BSF ≤ 2000 becomes 1501–2000. An open lower end starts at 0. An open upper end is "unlimited" in review JSON and 2147483647 in integer SQL rows and CSV. Both fields are null when building size does not select the Rate.

`max_tax_qty` defaults to 1 unless the source defines another quantity. `max_tax_text`, `backup_tax_type_text`, and `backup_tax_text` hold only brief formulas or units, without explanatory prose. Backup tax has a flag and short formula text, without separate numeric rate, unit, quantity, or amount fields. The Schedule backup flag marks a shared provision; the Rate flag marks its applicability. Full source wording and whether the original amount is Assigned or Maximum stay in `review_context` rather than being mistaken for a numeric maximum.

`nost_type_id` defaults to 1 for each Rate when the extracted value is null. An explicit value is preserved.

The webapp currently exports a reviewable SQL preview. It does not execute the inserts. SQL Server identity generation and live table compatibility require a database check before running the preview.
The repository has no CREATE TABLE DDL for the live SQL Server database. Apply [the backup-column removal migration](../db/migrations/20261216_remove_numeric_backup_tax_columns.sql) to remove the four columns from an existing `dbo.cfd_rates` table.

## Calculation Types

Every Rate supplies its own selectors, charge basis, page and quote. The exporter groups patterns within each Schedule and keeps the existing `variant_identification` output field for saved review compatibility. Escalation has no role in pattern matching. Filters combine independent RMA attributes, so different Schedules within a mixed RMA can satisfy different filters.

Only the exporter reads the numbered catalog. It uses the Schedule purpose, selectors and basis to suggest unique codes for supported components. Generic class, land use and property status selectors remain visible in the filters. Multiple distinct patterns leave the whole Schedule code blank. Maintenance category codes 10 and 11 lack a dedicated category selector. Document pairing code 29 is retained for older reviews. New extractions leave these cases for review.

## Levy purpose review

Check the tax definition and authorized uses together. In the local sample set, Sundance (CFD 2019-1, PDF page 1) names separate Maintenance Services, Public Services and Facilities levies. CFD 2023-1 (page 4) includes park maintenance within a broader Services definition. CFD 2017-2 (page 5) permits school facilities construction and certain operating costs together. Keywords alone cannot distinguish these cases. A single inseparable mixed purpose has no dedicated ID. Use 0 when no primary purpose is established and retain the wording. Missing purpose evidence raises a review issue.

## Escalation review

Classify the formula during the adjustment period. A mandatory annual percentage followed by a freeze remains type 1 with `complex_escalation=false`. The same timing principle applies to amount and index rules. Preserve evidence under `escalation_type_id` even when citing dates separately. A change to a different active formula still requires staged-rule review.

Use ISO dates for the first effective adjustment (`escalation_start_date`) and inclusive cutoff (`escalation_end_date`). For whole fiscal periods use the start of the first and end of the last adjustment period only when the source establishes the boundaries. Leave each unsupported endpoint null. An earlier-of event can make the actual cutoff unknown even with a stated outer limit. Retain both conditions in `escalation_description` and flag the unresolved date in issues. These dates do not establish levy expiration.

The review unit is one completed RMA. The exporter records an `escalation_profile` in the manifest. Each Schedule needs a verbatim governing clause in `review_context.evidence` keyed to `cfd_schedules`, its Schedule key and `escalation_type_id`. The web and batch runners pass prepared page text to the exporter. Standalone exports can supply `--source-text source.txt`. Validation without page text cannot establish source support.

A known nonstandard formula uses a null ID with `complex_escalation` in Schedule facts. An uncertain rule uses null without that flag. The linker downgrades uncited proposals for types 0 and 1 to unknown and records the proposal in an issue. Only explicit no-escalation and unconditional fixed annual percentage rules can pass the simple-rule check. Schedules must agree on the method, rate and escalation dates. The check looks for a matching clause on the cited page and compares a printed percentage with the decimal rate. It can miss unusual wording, OCR errors, omitted Schedules and exceptions outside the quote. Page matching does not establish whether a start date or a calculated amount is correct.

Use the filters to choose a population, then **Review a random unchecked RMA**. Check every Schedule against the PDF and mark **Correct**, **Incorrect** with a correction, or **Unsure**. The latest manual verdict replaces the earlier verdict in the score. **Reset** returns a review to unchecked. Filters and decisions refer to the original extraction or, for older saves, the first available saved version. Edits preserve that baseline and remove batch approval.

The dashboard groups filtered results by predicted method, page check and model. Accuracy is the fraction correct among definitive manual checks. It estimates precision within that group and cannot measure missed instances of a method elsewhere. The two-sided 95% Wilson interval assumes representative independent checks. Selective review or repeated similar templates can overstate confidence. Duplicate PDF hashes are excluded. Earlier saves lack hashes and page checks and stay manual only.

A lower bound of at least 90% enables explicit escalation-only approval of the remaining unchecked, unedited, page-matched results in that group. For example, 35 correct checks out of 35 suffice. Batch decisions never count as manual checks. Later score changes do not revoke previous decisions. Download the review log before clearing browser storage. It includes predictions, review notes, timestamps, decision history and the sample used for each batch. This workflow is browser-local and leaves SQL verification flags unchanged.

## Review workspace

Extraction results and Accuracy share a multi-select toolbar. A review can match any checked value within each category and must match every active category. The counts beside choices incorporate all other active categories. Selections last until the page reloads. The toolbar scopes the results, score groups, random sample and batch actions. Download review log still exports the complete browser history.

Orchestration selects the model and optional key for the next run. The threshold slider recomputes the number of eligible unchecked RMAs from the filtered groups in memory. Moving it never changes the live 90% rule or writes approvals.
