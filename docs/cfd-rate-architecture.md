# CALIFORNIA TAX DATA

# Maximum Tax Calculation Engine
#> Historical six-table design reference. The active webapp contract is [Current CFD extraction contract](current-cfd-extraction-contract.md).

# CFD Rate Types, Schedules, CFD Areas, and Rate Rows

Revised architecture for design review | December 14, 2026

This document replaces the initial December 11, 2026 design overview. It describes the target domain model, proposed SQL Server schema, and extractor output. The tables and columns below are proposed; matching database DDL has not been deployed. Definitions and the changes from the initial overview are in Appendix A.

## 1. Objective and boundaries

The Rate and Method of Apportionment (RMA) governs a CFD's special tax. The extractor must preserve its stated rates, formulas, applicability, escalation, termination, backup tax, and other conditions for review. SQL Server stores approved source facts and structured rules. The Maximum Tax Calculation Engine applies those rules for a requested fiscal year and parcel; it must not treat an unstructured passage as executable logic.

The key distinction is between a CFD Rate Type (levy purpose), a Schedule (one separately governed tax schedule), a CFD Area (the Schedule's geographic scope), and a Rate row (one original rate classification or separately stated component). Per-acre and per-unit are Charge bases, not CFD Rate Types. See Appendix A.1.

## 2. Domain and database relationships

The `cfd_rate_types` table is a controlled lookup of levy purposes. A Schedule references one type; many Schedules may share the same type. A Schedule binds to a Debt tax-side record and contains its own Rate rows. Debt is not assumed to be identical to a CFD or Fund. A CFD Area is an attribute of the Schedule, using the RMA's designation; it is not a table in this design. See Appendix A.1 and A.2.

```mermaid
erDiagram
    DEBT ||--o{ CFD_RATE_SCHEDULES : binds
    CFD_RATE_TYPES ||--o{ CFD_RATE_SCHEDULES : classifies
    CFD_RATE_SCHEDULES ||--o{ CFD_RATES : contains
    CFD_RATES ||--o{ CFD_RATE_TERMS : has
    CFD_RATE_SCHEDULES ||--o{ CFD_BACKUP_RULES : governs
    CFD_RATES o|--o{ CFD_BACKUP_RULES : optionally_scopes
    CFD_BACKUP_RULES ||--o{ CFD_BACKUP_RULE_TERMS : has
    CFD_RATE_SCHEDULES ||--o{ CFD_GOVERNING_PROVISIONS : governs
    CFD_RATES o|--o{ CFD_GOVERNING_PROVISIONS : optionally_scopes

    CFD_RATE_TYPES {
        smallint cfd_rate_type_id PK
        nvarchar name
    }
    CFD_RATE_SCHEDULES {
        bigint schedule_id PK
        int debt_id FK
        smallint cfd_rate_type_id FK
    }
    CFD_RATES {
        bigint rate_id PK
        bigint schedule_id FK
        varchar stated_rate_role
        varchar maximum_rule_kind
    }
    CFD_RATE_TERMS {
        bigint rate_term_id PK
        bigint rate_id FK
        decimal amount
        nvarchar charge_basis
    }
    CFD_BACKUP_RULES {
        bigint backup_rule_id PK
        bigint schedule_id FK
        bigint rate_id FK
    }
    CFD_BACKUP_RULE_TERMS {
        bigint backup_rule_term_id PK
        bigint backup_rule_id FK
    }
    CFD_GOVERNING_PROVISIONS {
        bigint provision_id PK
        bigint schedule_id FK
        bigint rate_id FK
        varchar provision_kind
        varchar calculation_status
    }
```

`cfd_backup_rules.rate_id` and `cfd_governing_provisions.rate_id` are nullable: a null value applies at Schedule scope; a set value narrows the rule to one Rate row. Each child still requires `schedule_id`. The diagram shows the proposed tables, not deployed database objects.

`cfd_rate_schedules.schedule_id` is the parent identity for `cfd_rates.schedule_id`. `cfd_rate_types.cfd_rate_type_id` classifies a Schedule; it is not the Schedule identity. The RMA's Class designation is a label on a Rate row and can repeat in another Schedule. See Appendix A.2.

## 3. CFD Rate Types and CFD Areas

The CFD Rate Type lookup has five values: Facilities (1), Services (2), Maintenance (3), Environment (4), and Other (5). Other is a real category for a stated levy purpose that does not fit the four named categories; retain that purpose's exact source wording on the Schedule. An unknown or ambiguous purpose remains null during review and must not be silently classified as Other. The extractor identifies only the taxes the RMA actually authorizes. See Appendix A.1.

An RMA may establish different Zones, Planning Areas, or Improvement Areas for one tax purpose while another tax purpose applies districtwide. Preserve the exact source designation in `cfd_area`. For an approved districtwide Schedule, `area_scope = 'districtwide'` and `cfd_area IS NULL`; during extraction, unresolved scope stays unresolved and is flagged. Do not manufacture an Area from a phase, land-use class, physical table, or county Fund. An Improvement Area may already have a separate Debt record. See Appendix A.1 and A.3.

The Schedule count follows separately governed taxes and their applicable areas, not the number of physical tables. The combination of Debt, type, and area is a useful review grouping, but `schedule_id` is the identity. Do not enforce uniqueness on `(debt_id, cfd_rate_type_id, cfd_area)` until source examples establish that one purpose and area can never contain two independent schedules. See Appendix A.3.

## 4. Illustrative Schedule counts

| RMA arrangement | Schedules | Rate rows if three classes per Schedule |
| --- | ---: | ---: |
| Facilities, districtwide | 1 | 3 |
| Facilities and Services, both districtwide | 2 | 6 |
| Facilities in three Tax Zones | 3 | 9 |
| Facilities and Services in the same three Tax Zones | 6 | 18 |
| Facilities in three Tax Zones; Services districtwide | 4 | 12 |
| Open Space Special Tax, districtwide, classified as Other | 1 | 3 |

These counts are unchanged in substance from the initial examples: the records formerly called `cfd_rate_types` are now `cfd_rate_schedules`. The `cfd_rate_types` lookup still contains one Facilities value, one Services value, and so on. A single RMA table may yield several Schedules; several source tables may describe one Schedule. See Appendix A.2.

For example, Facilities Zone 1 and Facilities Zone 2 have separate `schedule_id` values. Each may have a Rate row labeled Class 1, with a different amount or backup rule. `class_designation` is not a database key. See Appendix A.2.

## 5. Proposed SQL Server schema

This is a column-level design contract, not an executed migration. `Debt` and the existing document and audit tables are outside this proposal. Use exact decimal storage for source amounts; validate the chosen precision against the RMA corpus before deployment. All FKs below should be enforced when the corresponding tables are created. See Appendix A.4.

### 5.1 `dbo.cfd_rate_types` - levy-purpose lookup

| Column | SQL type | Constraint | Meaning |
| --- | --- | --- | --- |
| `cfd_rate_type_id` | `smallint` | PK | Stable lookup identity; 1-5 |
| `name` | `nvarchar(40)` | NOT NULL, UNIQUE | Facilities, Services, Maintenance, Environment, Other |

This table contains no Area, rate amount, escalation, or Schedule-specific rule. Per-acre and per-unit do not belong here. See Appendix A.1.

### 5.2 `dbo.cfd_rate_schedules` - one separately governed Schedule

| Column | SQL type | Constraint | Meaning |
| --- | --- | --- | --- |
| `schedule_id` | `bigint IDENTITY` | PK | Schedule identity |
| `debt_id` | `int` | NOT NULL, FK to Debt | Confirmed tax-side binding |
| `cfd_rate_type_id` | `smallint` | NOT NULL, FK to `cfd_rate_types` | Levy purpose |
| `other_purpose_text` | `nvarchar(200)` | NULL; required when `cfd_rate_type_id = 5` | RMA wording for an Other levy purpose |
| `area_scope` | `varchar(12)` | NOT NULL; districtwide/area | Explicit geographic scope |
| `cfd_area` | `nvarchar(100)` | NULL; required for area scope | Exact RMA Area designation |
| `source_tax_label` | `nvarchar(100)` | NULL | Source label such as Tax A; not product identity |
| `description` | `nvarchar(2000)` | NULL | Source description of authorized tax |
| `calculation_type_code` | `nvarchar(50)` | NULL | Approved catalog classification of the overall RMA pattern; descriptive, not executable |
| `computation_method_code` | `nvarchar(100)` | NULL | Approved engine procedure for determining Maximum; not inferred from the pattern alone |
| `initial_roll_year` | `smallint` | NULL until verified | Starting year of the original rate's stated base fiscal period, including the escalation base period; not necessarily the first levy year |
| `escalation_kind` | `varchar(24)` | NULL | Source-stated year-to-year rule: none, fixed percentage, index, or other |
| `escalation_rate` | `decimal(12,8)` | NULL | Annual fixed percentage as fraction |
| `escalation_index_name` | `nvarchar(100)` | NULL | Applicable CPI or other series |
| `escalation_index_observation` | `nvarchar(100)` | NULL | Index observation month or period stated by RMA |
| `escalation_rate_min` | `decimal(12,8)` | NULL | Annual floor, if stated |
| `escalation_rate_max` | `decimal(12,8)` | NULL | Annual cap, if stated |
| `escalation_start_date` | `date` | NULL | First applicable increase date |
| `escalation_end_date` | `date` | NULL | Last applicable increase date |
| `escalation_text` | `nvarchar(max)` | NULL | Exact governing language or faithful source passage |
| `termination_kind` | `varchar(24)` | NULL | Year, date, event, perpetual, other |
| `final_roll_year` | `smallint` | NULL | Final fiscal year's starting year, if stated |
| `expiration_date` | `date` | NULL | Fixed expiration date, if stated |
| `termination_text` | `nvarchar(max)` | NULL | Event or other termination language |

The three fields answer different questions: `calculation_type_code` classifies the Schedule's overall RMA pattern; `computation_method_code` identifies an approved engine procedure; `escalation_kind` records one year-to-year rule stated by the RMA. A Calculation Type does not prove that an engine method exists. The extractor may set `escalation_kind` from source evidence even when both catalog codes are null; `none` means the RMA supports no increase, while an unstated rule remains null. For Fillmore CFD 2, `fixed_percentage` and `0.02` are supported by the RMA, while neither catalog code is established without an approved catalog. If one Schedule needs different catalog classifications or methods for its Rate rows, leave the Schedule-level code null and flag that scope mismatch for review; do not force one code onto all rows. The December 11 initial overview described escalation methodology as a Schedule provision, but did not define these three columns or a Calculation Type and Computation method catalog. The supplied `dbo.Rate` DDL also has none of these fields.

The Schedule stores provisions shared by its Rate rows. A stated FY 1995-96 base period supports `initial_roll_year = 1995` even when the first year of levy is unknown. An unstated end stays NULL with a review issue; for calculation, NULL means no known cutoff, not proof of perpetuity. A rate-specific escalation or termination exception must be captured in the extraction and represented explicitly before the Schedule is marked calculation-ready; it must not be silently folded into the default. See Appendix A.3.

### 5.3 `dbo.cfd_rates` - one Rate row within a Schedule

| Column | SQL type | Constraint | Meaning |
| --- | --- | --- | --- |
| `rate_id` | `bigint IDENTITY` | PK | Rate row identity |
| `schedule_id` | `bigint` | NOT NULL, FK to `cfd_rate_schedules` | Owning Schedule |
| `display_order` | `int` | NOT NULL | Source or reviewer order |
| `class_designation` | `nvarchar(50)` | NULL | RMA label, possibly repeated |
| `class_name` | `nvarchar(100)` | NULL | Source name for a class or distinct rate component when stated |
| `class_description` | `nvarchar(500)` | NULL | RMA description of the class, distinct from selection conditions |
| `land_use` | `nvarchar(100)` | NULL | Source land-use classification |
| `selector_text` | `nvarchar(1000)` | NULL | Source conditions that select a class; null when the RMA defines no class selection |
| `min_bsf` | `decimal(14,2)` | NULL | Lower Building Square Footage bound |
| `max_bsf` | `decimal(14,2)` | NULL | Upper Building Square Footage bound |
| `stated_rate_role` | `varchar(12)` | NOT NULL | RMA-stated Assigned or Maximum; reviewer resolves unknown; never Applied |
| `stated_rate_text` | `nvarchar(max)` | NOT NULL | Complete original RMA amount or formula, never a historical annual result |
| `maximum_rule_kind` | `varchar(32)` | NOT NULL | Direct when the original Maximum rate is stated; greater-of-backup or other when Maximum itself needs another rule |
| `maximum_rule_text` | `nvarchar(max)` | NULL | Conditional language for determining Maximum, not the agency's annual Applied levy |

Building Square Footage may select a per-unit amount; it does not automatically become the Charge basis. A Schedule may also have separately stated Building and Land rate components that both apply to a parcel without any parcel class selector. In that case, `class_designation` and `selector_text` are null; the component's source name may be kept in `class_name`, and its amount and Charge basis go in Rate terms. Do not treat annual apportionment as a class selector. Applied Special Tax is the amount the agency chose to levy in a year. It can equal Maximum Special Tax for that year without becoming the RMA's original Maximum rate or an Assigned rate. A later annual report's calculated Maximum is also not the original base rate. A directly stated Maximum component may have `maximum_rule_kind = 'direct'` even when a separate lesser-of formula determines the Applied levy; retain that annual formula as a governing provision. No unique constraint belongs on `class_designation` alone. `debt_id` and `initial_roll_year` are inherited through `schedule_id` and are not repeated here. See Appendix A.1 and A.4.

### 5.4 `dbo.cfd_rate_terms` - components of a stated Rate formula

| Column | SQL type | Constraint | Meaning |
| --- | --- | --- | --- |
| `rate_term_id` | `bigint IDENTITY` | PK | Term identity |
| `rate_id` | `bigint` | NOT NULL, FK to `cfd_rates` | Source Rate row |
| `term_order` | `smallint` | NOT NULL | Order in the stated expression |
| `operation` | `varchar(8)` | NOT NULL | Add or subtract; other formulas require review |
| `amount` | `decimal(28,10)` | NOT NULL | Exact original stated amount |
| `charge_basis` | `nvarchar(60)` | NOT NULL | Per acre, per unit, per square foot, etc. |
| `quantity_definition` | `nvarchar(200)` | NULL | RMA-specific definition of the charged quantity |

A simple original scalar rate has one term even if the annual Applied levy is determined by a separate complex formula. A stated amount of `$792.63 per unit + $1.2385 per square foot of Floor Area` has two terms. Keep `stated_rate_text` on the Rate row as source fidelity; do not export only one component as the whole rate. See Appendix A.1 and A.4.

### 5.5 `dbo.cfd_backup_rules` and `dbo.cfd_backup_rule_terms`

| Column | SQL type | Constraint | Meaning |
| --- | --- | --- | --- |
| `backup_rule_id` | `bigint IDENTITY` | PK | Backup provision identity |
| `schedule_id` | `bigint` | NOT NULL, FK to Schedule | Schedule to which rule belongs |
| `rate_id` | `bigint` | NULL, FK to Rate | NULL = Schedule default; set = rate-specific exception |
| `applicability_text` | `nvarchar(1000)` | NULL | Map, parcel, class, or event condition |
| `comparison_kind` | `varchar(32)` | NULL | Greater-of or other stated comparison |
| `backup_rule_text` | `nvarchar(max)` | NOT NULL | Complete source provision |
| `escalation_kind` | `varchar(24)` | NULL | Backup-specific method, when different |
| `escalation_rate` | `decimal(12,8)` | NULL | Backup-specific fixed annual percentage |
| `escalation_index_name` | `nvarchar(100)` | NULL | Backup-specific index series |
| `escalation_index_observation` | `nvarchar(100)` | NULL | Backup index observation period |
| `escalation_rate_min` | `decimal(12,8)` | NULL | Backup-specific floor |
| `escalation_rate_max` | `decimal(12,8)` | NULL | Backup-specific cap |
| `escalation_start_date` | `date` | NULL | First backup increase date |
| `escalation_end_date` | `date` | NULL | Last backup increase date |
| `escalation_text` | `nvarchar(max)` | NULL | Backup-specific escalation language |

| Term column | SQL type | Constraint | Meaning |
| --- | --- | --- | --- |
| `backup_rule_term_id` | `bigint IDENTITY` | PK | Backup term identity |
| `backup_rule_id` | `bigint` | NOT NULL, FK to Backup rule | Owning provision |
| `term_order` | `smallint` | NOT NULL | Order in expression |
| `operation` | `varchar(8)` | NOT NULL | Add or subtract |
| `amount` | `decimal(28,10)` | NOT NULL | Exact original amount |
| `charge_basis` | `nvarchar(60)` | NOT NULL | Charged quantity |
| `quantity_definition` | `nvarchar(200)` | NULL | RMA-specific quantity definition |

One Schedule default represents a shared rule without copying it onto every Rate row. A rate-specific rule overrides only its stated scope. A rule whose applicability is map- or parcel-dependent remains unresolved for parcel calculation until the necessary inputs and interpretation are available. If future RMAs share one exception across only a subset of rates, add an explicit applicability relation then; do not invent it now. See Appendix A.3.

### 5.6 `dbo.cfd_governing_provisions` - preserved non-rate conditions

| Column | SQL type | Constraint | Meaning |
| --- | --- | --- | --- |
| `provision_id` | `bigint IDENTITY` | PK | Provision identity |
| `schedule_id` | `bigint` | NOT NULL, FK to Schedule | Governing Schedule |
| `rate_id` | `bigint` | NULL, FK to Rate | Optional rate-specific scope |
| `provision_kind` | `varchar(40)` | NOT NULL | Exemption, reduction, phase floor, annexation, one-time levy, other |
| `applicability_text` | `nvarchar(1000)` | NULL | Conditions determining when it applies |
| `source_text` | `nvarchar(max)` | NOT NULL | Governing RMA language |
| `calculation_status` | `varchar(24)` | NOT NULL | Structured, manual-review, or out-of-scope for current Maximum calculation |

This table preserves significant provisions that do not fit a Rate row. Text alone is not executable; a provision marked manual-review cannot be used as an automated Maximum calculation. A provision marked out-of-scope is retained as context but is outside the current Maximum calculation scope, not declared irrelevant forever. For Fillmore CFD 2, the Annual Special Tax and annual apportionment choose the Applied levy, while the original Building and Land Maximum rate components are stated directly. Retain those annual procedures as context with `calculation_status = 'out_of_scope'`; do not require annual budget inputs or an Applied-levy method to approve the Maximum terms, and do not create review issues merely because that annual calculation is unimplemented. If a different RMA makes an annual procedure necessary to determine Maximum, keep it in scope and flag any missing executable method or inputs. See Appendix A.3 and A.4.

## 6. Extractor output contract

The extractor emits six top-level collections named after the proposed SQL tables: `cfd_rate_schedules`, `cfd_rates`, `cfd_rate_terms`, `cfd_backup_rules`, `cfd_backup_rule_terms`, and `cfd_governing_provisions`. Each row uses the proposed table's column names, except that temporary `schedule_key`, `rate_key`, `backup_rule_key`, and `provision_key` values stand in for database identity and foreign-key values until approval and projection. Exact decimal values travel as strings in review JSON and are converted to SQL decimal types only after validation. Nullable review values remain null until supported or resolved. The extractor does not emit a row for the seeded `cfd_rate_types` lookup. A supported purpose maps to its lookup ID (1–5). Other uses ID 5 and requires `other_purpose_text`; an unknown purpose stays null with an issue until review resolves it. The reviewer confirms Debt binding. See Appendix A.5.

`review_context` is the sole non-SQL collection. It contains the document reference, purpose labels, evidence, issues, and optional worked-example checks. It must never be projected into the six rate tables. For an Other Schedule, the review purpose label is `Other`, `cfd_rate_type_id` is 5, and `other_purpose_text` retains the source wording in the SQL-bound row. Evidence references table names and temporary keys. An issue can block approval for calculation when a required rule is absent or unsupported.

The table-row export is a separate artifact from the model's full review response. Run `python3 scripts/export_cfd_rate_review.py INPUT.json OUTPUT_DIR` to create `sql_rows.json` with exactly the six table collections, one CSV per table (including headers for empty tables), `inserts.sql`, `review_context.json`, and `manifest.json`. CSV and `sql_rows.json` use only insert columns from Sections 5.2–5.6; the CSV adds `source_file_path` for traceability. SQL identity columns are generated by `inserts.sql`, and child foreign keys use its identity variables. The same command also writes `legacy/cfd_rate_types.csv` and `legacy/cfd_rates.csv`, a lossy projection into the December 11 two-table shape (parent identity and rate FK are `cfd_rate_type_id`). Structured backup columns are omitted from that projection; richer revision-only structure stays in the six-table files. Omitted nullable values become explicit JSON `null` and blank CSV cells. Empty strings, unexpected columns, invalid field types, duplicate temporary keys, and broken child links fail validation. A regression test compares the review field lists with the BAML classes and this schema. The manifest lists unresolved SQL-required fields such as `debt_id`; those values appear as `[field_missing]` in CSV and SQL and must be resolved before execution. The live DDL remains future work.

### Example review JSON

```json
{
  "cfd_rate_schedules": [{
    "schedule_key": "facilities-districtwide",
    "debt_id": null,
    "cfd_rate_type_id": 1,
    "area_scope": "districtwide",
    "cfd_area": null,
    "source_tax_label": "Special Tax",
    "description": null,
    "calculation_type_code": null,
    "computation_method_code": null,
    "initial_roll_year": 1995,
    "escalation_kind": "fixed_percentage",
    "escalation_rate": "0.02",
    "escalation_text": "Maximum Building Tax Per Square Foot ... through Fiscal Year 1995-1996; and for each Fiscal Year thereafter ... 102% ...",
    "termination_kind": null,
    "final_roll_year": null
  }],
  "cfd_rates": [{
    "rate_key": "building-maximum",
    "schedule_key": "facilities-districtwide",
    "display_order": 1,
    "class_designation": null,
    "stated_rate_role": "maximum",
    "stated_rate_text": "$0.60 per building square foot per year through Fiscal Year 1995-1996",
    "maximum_rule_kind": "direct",
    "maximum_rule_text": null
  }],
  "cfd_rate_terms": [{
    "rate_key": "building-maximum",
    "term_order": 1,
    "operation": "add",
    "amount": "0.60",
    "charge_basis": "per_building_square_foot",
    "quantity_definition": "Floor Area of Building"
  }],
  "cfd_backup_rules": [],
  "cfd_backup_rule_terms": [],
  "cfd_governing_provisions": [{
    "provision_key": "annual-apportionment",
    "schedule_key": "facilities-districtwide",
    "rate_key": null,
    "provision_kind": "other",
    "applicability_text": "Annual Applied levy",
    "source_text": "Annual Tax on Buildings is the lesser of 87% of Annual Special Tax or Maximum Building Tax Per Square Foot times Total Building Floor Area",
    "calculation_status": "out_of_scope"
  }, {
    "provision_key": "unocal-exemption",
    "schedule_key": "facilities-districtwide",
    "rate_key": null,
    "provision_kind": "exemption",
    "applicability_text": "UNOCAL Parcel identified by the RMA legal description",
    "source_text": "The UNOCAL Parcel ... shall be wholly exempt from the levy of special taxes",
    "calculation_status": "manual_review"
  }],
  "review_context": {
    "source_ref": "RMA document/version",
    "review_status": "needs_review",
    "purposes": [{"schedule_key": "facilities-districtwide", "cfd_rate_type": "Facilities"}],
    "evidence": [{"table_name": "cfd_rate_terms", "record_key": "building-maximum:1", "field_name": "amount", "page": 2, "quote": "$0.60 per building square foot per year"}],
    "issues": [
      {"path": "cfd_rate_schedules[facilities-districtwide].termination_kind", "kind": "missing", "detail": "No ending condition is stated; leave the cutoff null.", "page": null, "quote": null},
      {"path": "cfd_rate_schedules[facilities-districtwide].computation_method_code", "kind": "unsupported", "detail": "No approved Maximum computation method code was supplied; keep the code null pending catalog review.", "page": null, "quote": null}
    ],
    "example_checks": []
  }
}
```

The example shows the table layout and may omit nullable columns. `initial_roll_year = 1995` comes from the original rate's FY 1995-96 escalation base period; it does not assert that the first levy was in 1995. If no termination is stated, leave `termination_kind`, `final_roll_year`, and `expiration_date` null and add an issue. Calculation treats null as no known cutoff, not as a source claim of perpetuity. Preserve parcel-specific lien release and prepayment provisions separately.

The extractor captures RMA-authorized original Maximum or Assigned amounts. **Applied Special Tax** is the amount an agency actually elects to levy for a year, and can equal that year's Maximum without becoming the original Maximum or an Assigned amount. A historical annual report's Maximum is likewise a calculated year-specific value, not the RMA's original base amount. Neither annual value becomes a Rate row or term merely because it appears in a source document. No current-year Maximum is emitted without a requested and verified fiscal year and the calculation inputs; this review output has no such target year. For example, the FY 2004/05 applied rates in the Fillmore CFD 2 annual report are comparison context, not original Rate terms.

`calculation_type_code` and `computation_method_code` use only a supplied, approved catalog. When no entry fits a Maximum rule, leave the code null, retain the relevant RMA language in a governing provision, and flag the missing method. A directly stated original Maximum contributes a scalar `cfd_rate_terms` row even when the separate annual Applied levy formula is non-additive or budget-driven. Retain that annual formula as context with `calculation_status = 'out_of_scope'` for the current Maximum calculation scope; its unimplemented Applied calculation is not a review issue. If a source contains a worked example with all required quantities, dates, calculation steps, and rounding instructions, the extractor may check the Maximum method against it and record a result in `review_context.example_checks`. Otherwise that array is empty. An applied-rate table alone is not a complete worked example.

## 7. Facts to capture whenever present

| Category | Source facts that must be preserved |
| --- | --- |
| Tax structure | Each authorized levy purpose; source Tax A/B label; exact CFD Area designation or verified districtwide scope; which Debt record applies |
| Rate classes | Every class designation; land use, development state, BSF band, lot size, density, map, or other selection conditions |
| Original amount | Exact RMA base amount or full formula; every Rate term and Charge basis; whether source calls it Assigned or Maximum; base fiscal period used by escalation |
| Escalation | Method, rate, index series and observation period, floor/cap, start/end dates, and all scope-specific exceptions |
| Maximum and backup | Greater-of or other comparison, backup formula and applicability, map/parcel conditions, exceptions, extinguishment, and separate backup escalation |
| Term and other rules | Final roll year, expiration date or event, exemptions, reductions, phase floors, annexation effects, and one-time levies |
| Evidence and checks | Source document/version, physical page, supporting passage, unresolved interpretations, and checks against complete source worked examples when present |

This is a capture obligation, not a database NOT NULL rule. Unstated or ambiguous facts stay null or unresolved. An RMA table may show Assigned Special Tax while the parcel's Maximum is the greater of Assigned and Backup Special Tax; do not label Assigned as a final Maximum. Applied Special Tax is an agency's actual levy for a year and does not substitute for either role, even when it numerically equals Maximum. See Appendix A.1 and A.5.

## 8. Multiple layouts and scope

A separate table by Zone, several Zones as columns in one table, Facilities and Services as columns in one table, and a mixture of both all map to the same Schedule and Rate structure. The extractor reads definitions, footnotes, schedules, and narrative provisions, not only the rate table. Shared escalation may be copied into each relevant Schedule's structured default with source evidence; an area-specific or class-specific exception must remain distinct. County Fund numbers do not dictate Schedule count. See Appendix A.2 and A.3.

## 9. Calculation Engine responsibilities

The engine starts from exact original stated terms and applies the approved escalation, maximum comparison, backup applicability, and other executable rules for an explicitly requested fiscal year. It does not use a prior rounded annual result as the next year's base or assume that an annual maximum printed in an old report is current. Calculations should retain decimal precision and round only as the RMA requires; floating-point conversion is not part of the source-data contract. See Appendix A.4.

The engine may compare actual levy with an applicable calculated maximum to help classify parcels, subject to the RMA's definitions and available parcel characteristics. Ambiguous classification, missing map input, and unsupported rules produce an exception for review rather than a fabricated parcel maximum. The engine maps results to county Fund and NOST reporting after interpreting the RMA; Fund structure does not change the RMA model. See Appendix A.3.

## 10. Normalization and deployment guidance

Keep a Schedule's shared fields on the Schedule. Keep class selectors and stated-rate role on Rate rows, and Rate terms as children so compound formulas remain whole. Keep shared backup rules once at Schedule scope and specific exceptions at Rate scope. Do not duplicate `debt_id` or `initial_roll_year` on `cfd_rates`; do not store annual calculated maxima as original RMA facts. A separate Area table is unnecessary until Areas need stable identities or shared metadata. Do not create a lookup for every narrative field or use one generic key/value table for executable tax rules. See Appendix A.4.

Enforce that any rate-specific backup rule or governing provision points to a Rate in the same Schedule. Enforce unique term order within each Rate or backup rule, and the `area_scope`/`cfd_area` agreement. Use controlled codes for common Charge bases while preserving the RMA's quantity definitions. Keep source evidence and database audit history tied to the approved extraction version. See Appendix A.4.

Before approving SQL projection, check every `cfd_rate_terms.amount` against an original RMA rate passage and its Base fiscal period, verify `stated_rate_role` against the RMA's wording, and reject a term supported only by an annual Applied or year-specific Maximum table. Check that method codes exist in the approved catalog, every temporary key resolves within its Schedule, and every non-additive rule is either supported by the engine or remains flagged for manual review. Prompt instructions alone do not establish these facts.

The current prototype export already uses `cfd_rate_schedules.schedule_id`, `cfd_rates.rate_id`, `cfd_rates.class_designation`, and `cfd_rate_schedules.cfd_rate_type_id`, but it still carries inherited and derived columns, uses `max_tax_rate` for some Assigned amounts, and cannot export compound rates. The prototype can classify Other as ID 5 and preserve its wording in `description`; the target schema gives that wording its own `other_purpose_text` column. The schema in this document is the next design target; implementing it requires a database migration and projection changes, including seeding lookup ID 5 before inserting Other Schedules. No live database change is implied by this document. See Appendix A.6.

## Appendix A. Definitions and change reference

### A.1 Domain meanings

| Term | Meaning in this architecture |
| --- | --- |
| CFD Rate Type | Levy purpose: Facilities, Services, Maintenance, Environment, or Other for a stated purpose outside the four named categories. Not a charge unit or calculation algorithm. |
| Schedule | One separately governed special tax schedule with a CFD Rate Type and an applicable CFD Area or verified districtwide scope. Its `schedule_id` is its identity. |
| CFD Area | RMA geographic designation, such as Tax Zone, Planning Area, or Improvement Area. It is a Schedule attribute here. |
| Rate row | One RMA-stated amount or formula for a class or separately stated component within a Schedule. Its identity is `rate_id`. |
| Rate term | One exact source amount and Charge basis within a Rate formula; a Rate may have several terms. |
| Class designation | The RMA's label, such as Class 1. It can recur in different Schedules and is not a key. |
| Charge basis | The quantity charged by a Rate term, such as per acre, per dwelling unit, or per square foot. |
| Backup rule | The RMA provision specifying the applicability, amount or formula, and comparison for Backup Special Tax. |
| Governing provision | Another condition affecting the Schedule or Rate, such as an exemption, reduction, or phase floor. |
| Calculation Type | A recognized RMA pattern that includes purpose, rate selection, Charge basis, and escalation expectations. |
| Computation method | The approved way to derive an amount using source terms, quantities, escalation, and other rules. |
| Assigned Special Tax | Source amount assigned to a class before any Backup comparison or other maximum adjustment. |
| Backup Special Tax | Alternate amount or formula that may affect the Maximum under stated conditions. |
| Maximum Special Tax | Legal parcel ceiling after applying the RMA's governing rules for a fiscal year. |
| Applied Special Tax | The amount an agency actually chose to levy for a fiscal year; it can equal Maximum but is not the source base Maximum or Assigned amount. |
| Base fiscal period | The fiscal year or period to which an original source rate belongs before later escalation. Its starting year populates `initial_roll_year`; it is not necessarily the first year of levy. |

### A.2 Table and identifier names

| Initial overview | Revised name or meaning |
| --- | --- |
| `cfd_rate_types` as area-scoped parent | `cfd_rate_schedules`; `cfd_rate_types` now means the purpose lookup |
| `cfd_type_id` on parent and child | `schedule_id` on Schedule and Rate FK |
| `rate_type_id` for purpose | `cfd_rate_type_id` as lookup PK and Schedule FK |
| Class identification / `class_id` | `class_designation` for the source label; `rate_id` remains Rate identity |
| “CFD Rate Type record” in examples | “Schedule record” when the row includes Debt, Area, and governing provisions |

### A.3 Scope rules

`cfd_area` is the source label, not a class or Fund. A districtwide Schedule has an explicit districtwide scope; extraction uncertainty is separate from SQL NULL. A Schedule default can govern all its Rate rows, while a rate-specific exception preserves class specificity. Backup provisions may also depend on map, parcel, or fiscal-year facts. The source text and unresolved applicability are retained until calculation is justified.

### A.4 Source facts versus computed results

The initial overview described every Rate row as an original Maximum; that is too broad for RMAs that state an Assigned amount and determine Maximum through Backup or another rule. Store the source role and exact original terms, then calculate annual and parcel Maximums separately. An Applied levy is an agency decision for one year, not a maximum source term. An old report's annual Maximum is a result for that year, not a substitute for the original RMA rate or a current-year amount. The initial overview's instruction to convert decimal source rates to floating point is removed; the calculation implementation should preserve precision and follow RMA-specific rounding. The proposed child term and backup tables support compound and scoped rules without repeating them across every row.

### A.5 Extractor and review boundary

The extractor emits table-shaped source facts and a separate `review_context` for evidence, issues, and optional checks against complete worked examples. It does not compute a current-year parcel Maximum or assert that unknown source facts are zero. Reviewer approval resolves Debt binding, method-code selection where no approved catalog match exists, and ambiguous provisions. SQL projection consumes only the six approved table collections, replaces temporary keys with generated IDs, and refuses to present an unsupported formula as a complete executable rate.

### A.6 Migration from the existing `dbo.Rate`

The supplied [`dbo.Rate` DDL](../.scratch/tax-rate-extraction/assets/dbo.Rate.ddl.sql) is the existing-table baseline. The proposed tables are a new representation, not a column-for-column rename. Preserve the existing table and its values through migration; compare each approved new row with its source row before retiring a legacy read path. The repository's current exporters use many of these columns, but DDL and code alone do not establish which values or consumers are active in production.

| Existing `dbo.Rate` fields | Proposed destination or migration treatment |
| --- | --- |
| `ID` | Retain as migration provenance while assigning a new `cfd_rates.rate_id`; do not assume every old row maps one-to-one. |
| `debt_id` | `cfd_rate_schedules.debt_id`; verify all Rate rows grouped into one Schedule agree. |
| `rate_type` | Keep the original value for reconciliation until its lookup meaning is verified. It is not automatically `cfd_rate_type_id`. |
| `display_order` | `cfd_rates.display_order`. |
| `class_id`, `class_name`, `class_description`, `class_other` | Map the RMA's actual label to `class_designation`, keep `class_name` and `class_description`, and move genuine secondary selection conditions to `selector_text` or Schedule Area. Retain synthetic or unmapped legacy values in the migration record. |
| `land_use`, `land_use_type` | Keep `land_use` on the Rate row. Preserve `land_use_type` for reconciliation until its lookup and consumers are verified. |
| `initial_roll_year` | Schedule base fiscal year when shared; investigate disagreements before grouping rows. |
| `max_tax_rate`, `max_tax_unit`, `max_tax_qty_source` | Candidate `cfd_rate_terms.amount`, `charge_basis`, and `quantity_definition` after verifying whether the old amount is Assigned or Maximum and whether it is original or calculated. |
| `max_tax_qty` | Preserve source-defined quantity rules; regenerate a default quantity of 1 rather than storing it as an independent rate fact. Audit non-default populated values before migration. |
| `backup_tax_rate`, `backup_tax_text` | `cfd_backup_rule_terms` and `cfd_backup_rules`, retaining scope and source wording. |
| `backup_tax_flag` | Derive from an applicable approved Backup rule; compare with the old flag. |
| `current_roll_year`, `current_max_tax_rate`, `current_backup_tax_rate` | Year-specific results, outside the original source Rate tables. Preserve historical values in the legacy table or an explicit results/history store if consumers need them; calculate new values for a requested fiscal year. |
| `max_tax_text` | Preserve the existing disclosure string for reconciliation and consumer continuity; do not substitute it for the complete RMA `stated_rate_text`. A disclosure projection may regenerate it after its consumers are known. |
| `nost_type_id` | Preserve for reconciliation until its lookup and purpose are verified. |
| `RecordCreated*`, `RecordModified*`, `RecordLocked*` | Carry the existing audit and lock behavior into the migration plan after checking database conventions and consumers; these are operational metadata, not RMA source facts. |

One `cfd_rate_terms` row is expected for an approved Rate with one verified original amount and Charge basis; independently stated additive components yield multiple rows. A formula-only Rate may have no numeric term until its components can be justified. Do not invent a zero amount to fill the table. Approval validation must reject a missing term when the RMA clearly states a numeric component, and must keep a formula-only Rate in manual review rather than presenting it as calculation-ready. Consistent population is a validation rule tied to source evidence, not a promise made by the prompt.

Before a live migration, inspect populated values and application queries for `rate_type`, `land_use_type`, `nost_type_id`, `max_tax_qty`, current-year columns, disclosure text, and audit/lock fields. Reconcile representative simple, compound, Backup, and conditional Maximum cases against the source RMAs. This is required to decide whether a compatibility view or separate results store is needed.

### A.7 Status of this revision

This document revises the architecture and naming for discussion with its original creator. It does not assert that the proposed tables exist. The current prototype export and its older legacy path are not the target schema described here; DDL, migration, extractor mapping, and engine support must be implemented and verified separately.
