# Current CFD extraction contract

The active webapp BAML function is `ExtractCfdRateReview`. It emits two SQL-bound arrays, `cfd_schedules` and `cfd_rates`, plus `review_context` for evidence, soft issues, source rate roles, and first levy year. The source for table columns is the supplied SQL Server screenshots. The prior six-table BAML function, test, and exporter are preserved in `docs/reference/six-table-baml/`; they are historical and are not executed by the webapp.

The exporter assigns negative, review-only `cfd_schedule_id` and `cfd_rate_id` values in `sql_rows.json`. Insert SQL omits both IDs, inserts the Schedule first, and uses its SQL Server generated identity for each linked Rate. The target `cfd_schedule_id` and `cfd_rate_id` columns must be configured to generate identities; the screenshots show primary keys but do not establish the identity property. Rate `debt_id` and `initial_roll_year` inherit from the linked Schedule and are checked for consistency.

`rate_type_id` uses 0 Unknown, 1 Facilities, 2 Services, 3 Maintenance, and 4 Environment. The model should identify the best supported type, with 0 available for genuinely unresolved or other purposes. `initial_roll_year` is the year starting the **original base rate fiscal period**, not automatically the first levy year. It may be null with a soft issue. First levy year remains in `review_context.schedule_facts` when stated.

`escalation_type_id` uses `type.escalation`: 0 None, 1 Percentage, 5 Amount, 10 Index, 11 Index (Min %), 12 Index (Max %), 13 Index (Min %, Max %), 14 Index Plus %, 19 Index (Custom), 30 ENRCCI, 31 ENRCCI (Min %), 32 ENRCCI (Max %), 33 ENRCCI (Min %, Max %), and 40 Index (Average of 2). Unknown stays null with a soft issue. Type 0 requires source support for no escalation.

`class_id` is a nullable source designation, never a generated identity. `cfd_area` stores actual geographic designations at Schedule scope. Extract every source class and Area assignment, even when amounts match. `min_sqft` defaults to 0 for the smallest open lower band. For an open upper band, the integer `max_sqft` column uses `2147483647` as a documented sentinel; when square footage is not a selector, both bounds are null. A finite “less than N” bound uses N-1 because the SQL fields contain whole square feet.

`max_tax_qty` defaults to 1 unless the source defines another quantity. `max_tax_text`, `backup_tax_type_text`, and `backup_tax_text` hold only brief formulas or units, without explanatory prose. Backup tax has a flag and short formula text, without separate numeric rate, unit, quantity, or amount fields. The Schedule backup flag marks a shared provision; the Rate flag marks its applicability. Full source wording and whether the original amount is Assigned or Maximum stay in `review_context` rather than being mistaken for a numeric maximum.

`nost_type_id` defaults to 1 for each Rate when the extracted value is null. An explicit value is preserved.

The webapp currently exports a reviewable SQL preview. It does not execute the inserts. SQL Server identity generation and live table compatibility require a database check before running the preview.
The repository has no CREATE TABLE DDL for the live SQL Server database. Apply [the backup-column removal migration](../db/migrations/20261216_remove_numeric_backup_tax_columns.sql) to remove the four columns from an existing `dbo.cfd_rates` table.

## Calculation Types

The 29 numbered variants are **Calculation Types** in `catalog/calculation_types.json`. They classify a Schedule's rate pattern for review; they are not a tax amount, escalation type, executable computation method, or column in either SQL table. BAML emits one review-only suggestion per Schedule in `review_context.calculation_type_matches`, with a code or null, source reason, and page/quote when available. Type 29 is a document-level Facilities plus Services pairing and can refer to two Schedules. The exporter adds the catalog description and checks purpose, Area, BSF, and applicable charge-basis evidence. It rejects direct conflicts, but keeps a suggestion marked `needs_review` when an extracted field is missing. Neither case blocks the two-table export. The webapp shows the result in a dedicated Calculation Types panel.
