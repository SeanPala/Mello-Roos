# Current CFD extraction contract

Levy purpose and `rate_type_id` are the same field. The active BAML function `ExtractCfdRateReview` receives prepared RMA text and a model name. It returns Schedules with nested Rates, their facts, evidence and issues. The exporter generates display order and review-local links by traversal, then flattens the result into `cfd_schedules`, `cfd_rates` and `review_context`. Existing linked reviews remain readable. Search and storage use the run ID. The table and JSON editor display positive local IDs. The downloadable review JSON retains internal links for reprocessing.

The exporter assigns negative, review-only `cfd_schedule_id` and `cfd_rate_id` values in `sql_rows.json`. Insert SQL omits both IDs, inserts the Schedule first, and uses its SQL Server generated identity for each linked Rate. The target `cfd_schedule_id` and `cfd_rate_id` columns must be configured to generate identities; the screenshots show primary keys but do not establish the identity property. Rate `debt_id` and `initial_roll_year` inherit from the linked Schedule and are checked for consistency.

`rate_type_id` uses 0 Unknown, 1 Facilities, 2 Services, 3 Maintenance, and 4 Environment. The model should identify the best supported type, with 0 available for genuinely unresolved or other purposes. `initial_roll_year` is the year starting the **original base rate fiscal period**, not automatically the first levy year. It may be null with a soft issue. First levy year remains in `review_context.schedule_facts` when stated.

`escalation_type_id` uses `type.escalation`: 0 None, 1 Percentage, 5 Amount, 10 Index, 11 Index (Min %), 12 Index (Max %), 13 Index (Min %, Max %), 14 Index Plus %, 19 Index (Custom), 30 ENRCCI, 31 ENRCCI (Min %), 32 ENRCCI (Max %), 33 ENRCCI (Min %, Max %), and 40 Index (Average of 2). Unknown stays null with a soft issue. Type 0 requires source support for no escalation.

Check `escalation_index_period` on every Schedule. It identifies the observation used for index methods 10–14, 19, 30–33 and 40. Methods 0, 1 and 5 leave it null. A July 1 increase using the preceding December CPI has period M12. A recurring month alone establishes no `escalation_index_year`. Preserve the lag, comparison and any exceptions in `escalation_description`.

Use [monthly BLS codes M01–M12](https://www.bls.gov/help/column.htm), [calendar quarters Q01–Q04](https://api.bls.gov/publicAPI/v2/timeseries/data/CIU1010000000000I) or [calendar halves S01–S02](https://api.bls.gov/publicAPI/v2/timeseries/data/CUUSA421SA0?annualaverage=true). An explicit published calendar-year average can use [M13](https://api.bls.gov/publicAPI/v2/timeseries/data/CUUR0000SA0?annualaverage=true), [Q05](https://api.bls.gov/publicAPI/v2/timeseries/data/PRS85006092?annualaverage=true) or S03 according to the source series. Check the [CPI series periodicity](https://www.bls.gov/cpi/factsheets/cpi-series-ids.htm). A year-over-year comparison alone does not establish an annual average.

Fresh extractions need Schedule-specific period evidence on the cited page. Use a short quote identifying the observation and cite the whole governing clause separately under `escalation_type_id`. A single explicit phrase such as “December CPI” can recover an omitted monthly code. Missing, conflicting and unsupported observations stay null with a non-blocking review issue. Linked reviews submitted without page text accept explicit reviewer edits after code and method checks. The exporter normalizes complete month names and common abbreviations. It does not query live series availability.

`class_id` is assigned by the exporter, starting at 1 in first-appearance order within each Schedule. The model supplies class labels, property use, other eligibility criteria and square-footage bounds. Printed designations such as Class B belong in `class_name`. A repeated definition reuses its ID even if the amount differs. Four Single Family bands get four IDs. A class description alone is sufficient. General land use also qualifies when the extracted pattern explicitly selects by land use or tax class. A Rate without a class definition or band keeps a null ID. Linked review JSON and SQL rows carry the same generated IDs. IDs are recalculated when the review is validated and may change if rows are reordered or definitions edited.

Use the most specific source property-use label in `land_use`. When older reviews are revalidated, a nonblank `class_land_use` becomes `land_use` and retains its class-defining role. A differing general label is preserved in the Rate review facts as `previous_land_use`. Only `land_use` is exported.

The review, class IDs, table rows and CSV use the complete `land_use` label. When a label exceeds 100 characters, the review warns before SQL download and shows the original and proposed values. Editing and validating the label refreshes the preview. If left unchanged, only the generated INSERT uses the shortened label. The exporter collapses whitespace and adds `...` if it must cut text. It leaves `class_description` unchanged. Revalidating a saved draft applies the same rules without another model call.

`cfd_area` stores actual geographic designations at Schedule scope, using the literal `districtwide` when the source supports districtwide applicability. Null means the Area is unresolved and calls for a soft issue. Extract every source class and Area assignment, even when amounts match.

Square-footage bands use inclusive whole-number endpoints. BAML reports the original comparisons. The exporter converts strict lower bounds to N+1 and strict upper bounds to N−1. Inclusive endpoints retain N, including reversed comparisons such as 1500 ≤ BSF. For example, 1500 < BSF ≤ 2000 becomes 1501–2000. An open lower end starts at 0. An open upper end is "unlimited" in review JSON and 2147483647 in integer SQL rows and CSV. Both fields are null when building size does not select the Rate.

`max_tax_qty` is the quantity covered by the published rate. It defaults to 1 unless the source defines another quantity. A price per acre covers one acre regardless of parcel size. For SQL, the validator accepts numbers followed by a redundant matching unit (acre, lot, parcel or unit) and preserves the model wording in the review. Conflicting units or formulas remain drafts for review against the source before correction. `max_tax_text`, `backup_tax_type_text`, and `backup_tax_text` hold only brief formulas or units, without explanatory prose. Backup tax has a flag and short formula text, without separate numeric rate, unit, quantity, or amount fields. The Schedule backup flag summarizes coverage across its Rates. Full source wording and whether the original amount is Assigned or Maximum stay in `review_context` rather than being mistaken for a numeric maximum.

`nost_type_id` defaults to 1 for each Rate when the extracted value is null. An explicit value is preserved.

The webapp currently exports a reviewable SQL preview. It does not execute the inserts. SQL Server identity generation and live table compatibility require a database check before running the preview.
The repository has no CREATE TABLE DDL for the live SQL Server database. Apply [the backup-column removal migration](../db/migrations/20261216_remove_numeric_backup_tax_columns.sql) to remove the four columns from an existing `dbo.cfd_rates` table.

## Backup tax scope

On fresh extractions, each applicable Rate must carry its own `backup_tax_flag` and `facts.backup_basis`. Use `named` for an expressly applicable Backup Special Tax. Use `inferred` only when the RMA establishes a contingent alternate calculation that can exceed the ordinary parcel maximum. Cite the comparison or replacement authority under `backup_tax_flag`, the contingency under `backup_trigger` and the calculation under `backup_tax_text` on that Rate. Preserve qualifications in `maximum_rule_text`. The exporter checks the quoted pages and withholds unsupported flags with a review issue. Evidence checks are conservative and do not verify the legal application of a formula.

Each Rate controls its own coverage. The Schedule flag defaults to true when any linked Rate has a backup. The dropdown offers true and false. Changing the flag away from the calculated value sets `manual_backup_tax_flag` in the Schedule review facts and preserves the selection through validation and SQL export. Changing it back to the calculated value restores automatic updates. Neither choice changes Rate flags. Reserve Schedule backup type and text for a provision shared by all Rates. Partial coverage does not split the Schedule. In CMFA 2019-3, Section C.1 compares the developed parcel base against Section D's alternate maximum. The comparison, coverage shortfall and proportional adjustment after missed prepayment jointly support a formula backup. Sections C.2–3 give other classes separate acreage maximums. A change of land use, cost forecast, levy priority or reduction in aggregate coverage alone cannot establish a backup. Revalidation preserves existing Rate flags and explicit Rate edits.

## Calculation Types

Every Rate supplies its own selectors, charge basis, page and quote. The exporter groups patterns within each Schedule and keeps the existing `variant_identification` output field for saved review compatibility. Escalation has no role in pattern matching. Filters combine independent RMA attributes, so different Schedules within a mixed RMA can satisfy different filters.

Only the exporter reads the numbered catalog. It uses the Schedule purpose, selectors and basis to suggest unique codes for supported components. Generic class, land use and property status selectors remain visible in the filters. Multiple distinct patterns leave the whole Schedule code blank. Maintenance category codes 10 and 11 lack a dedicated category selector. Document pairing code 29 is retained for older reviews. New extractions leave these cases for review.

## Levy purpose review

Check the tax definition and authorized uses together. In the local sample set, Sundance (CFD 2019-1, PDF page 1) names separate Maintenance Services, Public Services and Facilities levies. CFD 2023-1 (page 4) includes park maintenance within a broader Services definition. CFD 2017-2 (page 5) permits school facilities construction and certain operating costs together. Keywords alone cannot distinguish these cases. A single inseparable mixed purpose has no dedicated ID. Use 0 when no primary purpose is established and retain the wording. Missing purpose evidence raises a review issue.

## Parcel allocation

The filter measures how much of an RMA depends on dividing a shared maximum. Mark each Rate in `review_context.rate_facts` with `allocation_required` independently of escalation, Schedule and Calculation Type. Cite the governing division on each affected Rate. The original Rates, SQL and CSV columns do not change.

- **Required throughout** flags the RMA when every Rate needs an allocation, such as a parent maximum shared by taxable land area or eligible unit count.
- **Mixed** covers any combination of allocation-dependent and independent Rates, even within one Schedule. West Sacramento CFD 12 has a successor allocation on page 5 and independent conversion and annexation prices on page 6.
- **Not required** requires every Rate to be independent. A published unit price times the subject property's own acreage, square footage or unit count is independent.

Only RMAs classified as **Required throughout** get the **Parcel allocation required** flag. The filter can narrow existing escalation scores and rules. Missing assessments and unsupported positive claims remain unclassified unless both kinds are already established. Unclassified results remain visible with this filter clear.

## Escalation review

Within a separately governed tax and Area, keep Rates together by default. Prices, selectors, tables, charge bases and levy priorities alone do not create Schedules. Split only when distinct governing provisions are established. Group all Rates covered by each escalation rule, including its parameters and adjustment period. Cite each rule and its scope, preserving the original purpose and Area. Flag uncertain coverage for review.

Val Verde School District CFD 87-1 (original RMA, PDF p. 2, Table B-1) has six classes. Classes 1–5 share 2% annual increases beginning July 1, 1989 despite different prices and units. Class 6 has a fixed $2,750 per acre maximum. These make two Schedules. San Jacinto CFD 2002-1 (PDF pp. 6–7) keeps all eleven developed classes together. Two other groups have distinct adjustment start dates.

The Escalation filter lists No escalation (0), Fixed percentage (1) and Fixed amount (5) first. Index includes 10–14, 19, 30–33 and 40. Each Schedule retains its exact SQL method and detailed evidence. An RMA containing only index formulas appears under Index even when observation periods or formulas differ. Historical predictions retain their original methods. Previously saved optional-review rules for specific index subtypes retain their original scope.

Use `review_context.schedule_facts[].escalation_exception` for these review categories.

- `discretionary` covers agency discretion over an increase in the governing maximum and substantive conditions on an increase, even in one stage. Cite the definition of any chosen factor and its application. A percentage ceiling belongs in `escalation_rate_max`. Preserve a known index ID, otherwise use a null ID. Activation of backup or substitute taxes, shortfall collections, and annual levy choices alone do not qualify. An automatic index limit and a timing trigger alone do not qualify either.
- `staged` covers successive different mandatory active formulas for the same Rates over time. Keep those stages together on one Schedule and describe each formula.
- Leave the exception null for ordinary rules, remaining nonstandard formulas and missing evidence. Other complex means a known formula lacks a category. Unresolved means a method cannot be established.

Index and Discretionary each match an RMA with a qualifying Schedule, including mixed RMAs. Accuracy counts each RMA once. An indexed discretionary rule appears in the Discretionary accuracy group with the index subtype in the audit. These categories never qualify for simple-rule batch approval.

Discretion applies to the periodic adjustment itself. In CMFA CFD 2019-3 (Elk Grove, Milestone), Section C on PDF pages 6–7 sets type 1 at 2% every July 1 starting in 2020. Section D can reset the base after a land-use change to restore required coverage. Keep that provision with the affected Rate's maximum rule. Section H's January adjustment concerns prepayment inputs. Neither provision creates discretionary escalation. When an unsupported discretionary label conflicts with an independently cited fixed percentage, retain the supported proposal for individual review. A reset alone cannot establish a percentage.

Classify the formula during the adjustment period. A mandatory annual percentage followed by a freeze remains type 1 with `complex_escalation=false`. The same timing principle applies to amount and index rules. Preserve evidence under `escalation_type_id` even when citing dates separately. A change to a different active formula still requires staged-rule review.

Use ISO dates for the first effective adjustment (`escalation_start_date`) and inclusive cutoff (`escalation_end_date`). For whole fiscal periods use the start of the first and end of the last adjustment period only when the source establishes the boundaries. Leave each unsupported endpoint null. An earlier-of event can make the actual cutoff unknown even with a stated outer limit. Retain both conditions in `escalation_description` and flag the unresolved date in issues. These dates do not establish levy expiration.

The review unit is one completed RMA. The exporter records an `escalation_profile` in the manifest. Each Schedule needs one or more verbatim governing clauses in `review_context.evidence` keyed to `cfd_schedules`, its Schedule key and `escalation_type_id`. The web and batch runners pass prepared page text to the exporter. Standalone exports can supply `--source-text source.txt`. Validation without page text cannot establish source support.

A known nonstandard formula uses a null ID with `complex_escalation` in Schedule facts. An uncertain rule uses null without that flag. The linker downgrades uncited proposals for types 0 and 1 to unknown and records the proposal in an issue. Type 0 covers both explicit and inferred no escalation. Record `no_escalation_basis` (`explicit` or `inferred`) and a short `no_escalation_reason` in `review_context.schedule_facts`. Leave rates, adjustment dates and index fields null. Inference requires complete governing maximum provisions, a check of all referenced tables, exceptions and adjustments, and no periodic change to the ceiling. Quote each applicable assignment clause on its page. Silence, a static table alone or a temporary freeze is insufficient. Missing or conflicting provisions remain unresolved. Changes in actual levy, delinquency caps and parcel reallocation alone do not escalate the maximum.

Both bases share the same method and accuracy group. The evidence detail retains the distinction. Only explicit no-escalation and unconditional fixed annual percentage rules are candidates for batch approval. Schedules must agree on the method, rate and escalation dates. The check looks for a matching clause on the cited page and compares a printed percentage with the decimal rate. It can miss unusual wording, OCR errors, omitted Schedules and exceptions outside the quote. Page matching does not establish whether a start date or a calculated amount is correct.

Use the filters to choose a population, then **Review a random unchecked RMA**. Check every Schedule against the PDF and mark **Correct**, **Incorrect** with a correction, or **Unsure**. The latest manual verdict replaces the earlier verdict in the score. **Reset** returns a review to unchecked. Filters and decisions refer to the original extraction or, for older saves, the first available saved version. Edits preserve that baseline and remove batch approval.

The dashboard groups filtered results by predicted method, page check and model. Accuracy is the fraction correct among definitive manual checks. It estimates precision within that group and cannot measure missed instances of a method elsewhere. The two-sided 95% Wilson interval assumes representative independent checks. Selective review or repeated similar templates can overstate confidence. Duplicate PDF hashes are excluded. Earlier saves lack hashes and page checks and stay manual only.

### Optional escalation review

Fixed percentage starts with an **Always** rule, including cases without a verified page match. Open **Optional escalation review rules** in Results or Accuracy to remove it or replace it by saving the same filters with a minimum. Select one or more original prediction filters to save additional rules. Multiple values in one filter match any of those values. Different filters must all match. The review queue selector only changes which results are displayed and sampled on Results.

Each rule pools definitive manual checks across its own saved filters, including all models unless filtered. Duplicate and unidentified PDFs are excluded. A threshold rule activates when the 95% Wilson lower bound reaches the selected minimum and pauses when it falls below. Any active matching rule makes review optional. The default fixed-percentage rule remains active regardless of accuracy until removed or replaced. Rules are stored per account in this browser. They apply to existing and future unchecked results, and removing them leaves verdict history intact.

**Needs review** includes unchecked results without an applicable rule, edited unchecked results, duplicates, unidentified PDFs, unresolved methods, and Incorrect or Unsure decisions. Drafts and failures stay visible. **Review optional** still allows manual checks. **Reviewed** shows Correct and Batch approved decisions. Optional status never adds a decision, changes SQL verification or approves tax amounts.

### Batch approval

A lower bound of at least 90% enables explicit escalation-only approval of the remaining unchecked, unedited, page-matched results in that group. For example, 35 correct checks out of 35 suffice. Batch decisions never count as manual checks. Later score changes do not revoke previous decisions. Download the review log before clearing browser storage. It includes predictions, review notes, timestamps, decision history and the sample used for each batch. This workflow is browser-local and leaves SQL verification flags unchanged.

## Review workspace

Extraction results and Accuracy share a multi-select toolbar. A review can match any checked value within each category and must match every active category. The counts beside choices incorporate all other active categories. Selections last until the page reloads. The toolbar scopes the results, score groups, random sample and batch actions. Download review log still exports the complete browser history.

Orchestration selects the model and optional key for the next run. The threshold slider recomputes the number of eligible unchecked RMAs from the filtered groups in memory. Moving it never changes the live 90% rule or writes approvals.
