// Active two-table contract. The former six-table contract is archived in
// docs/reference/six-table-baml/. Keys here are review links, never SQL identities.
class CfdScheduleRow {
    schedule_key: string,
    rate_type_id: int,
    cfd_area: string?,
    display_order: int,
    description: string?,
    description_short: string?,
    initial_roll_year: int?,
    final_roll_year: int?,
    final_roll_year_text: string?,
    term: int?,
    expiration_date: string?,
    escalation_type_id: int?,
    escalation_series_id: string?,
    escalation_index_year: int?,
    escalation_index_period: string?,
    escalation_rate: string?,
    escalation_rate_min: string?,
    escalation_rate_max: string?,
    escalation_start_date: string?,
    escalation_end_date: string?,
    escalation_description: string?,
    backup_tax_flag: bool,
    backup_tax_type_id: int?,
    backup_tax_type_text: string?,
}

class CfdRateRow {
    rate_key: string,
    schedule_key: string,
    display_order: int,
    class_id: string?,
    class_land_use: string?,
    class_name: string?,
    class_description: string?,
    land_use: string?,
    initial_roll_year: int?,
    min_sqft: int?,
    max_sqft: int?,
    max_tax_rate: string?,
    max_tax_unit: string?,
    max_tax_qty: string?,
    max_tax_qty_source: string?,
    max_tax_text: string?,
    backup_tax_flag: bool,
    backup_tax_text: string?,
    nost_type_id: int?,
}

class CfdSourceEvidence {
    table_name: string?,
    record_key: string,
    field_name: string?,
    page: int?,
    quote: string?,
}

class CfdReviewIssue {
    path: string,
    kind: string?,
    detail: string,
    page: int?,
}

// Interpretation retained for review, outside the two SQL table rows.
class CfdRateFact {
    rate_key: string,
    stated_rate_role: string?,
    source_rate_text: string?,
    maximum_rule_text: string?,
}

class CfdScheduleFact {
    schedule_key: string,
    first_levy_year: int?,
    base_year_evidence: string?,
    area_scope: string?,
}

// A catalog suggestion for review. Never written to cfd_schedules/cfd_rates.
class CfdCalculationTypeMatch {
    scope: "schedule" | "document",
    schedule_keys: string[],
    code: string?,
    reason: string,
    page: int?,
    quote: string?,
}

class CfdReviewContext {
    source_ref: string,
    evidence: CfdSourceEvidence[],
    issues: CfdReviewIssue[],
    rate_facts: CfdRateFact[],
    schedule_facts: CfdScheduleFact[],
    calculation_type_matches: CfdCalculationTypeMatch[],
}

class CfdRateTableReview {
    cfd_schedules: CfdScheduleRow[],
    cfd_rates: CfdRateRow[],
    review_context: CfdReviewContext,
}

function ExtractCfdRateReview(
    source_ref: string,
    rma_text: string,
    calculation_type_catalog: string? = null,
    model: string = "gpt-6-luna",
) -> CfdRateTableReview {
    client: openai.ResponsesClient.new(model = model)
    prompt: `
        Extract the RMA into cfd_schedules and cfd_rates. These are the two active
        SQL table shapes. SQL will supply debt_id, cfd_schedule_id, cfd_rate_id,
        audit fields, and verification fields. Give each row a unique temporary key;
        every rate's schedule_key must name an emitted schedule. Never fabricate a
        database ID or use class_id as a rate identity. Put source evidence and soft
        issues only in review_context, outside the two SQL-bound collections.

        ${ctx.output_format()}

        - Read definitions, tables, footnotes, and governing narrative. Create one
          Schedule per levy purpose and applicable geographic Area. Preserve exact
          Zone, Planning Area, or Improvement Area labels in cfd_area, not class_id.
          Use the exact classifier "districtwide" in cfd_area when the tax
          applies across the district without a narrower Area. Use null only
          when geographic scope is unresolved, and add a soft issue. Set
          review_context.schedule_facts.area_scope to "districtwide" when
          confirmed. Do not invent Areas from phases, classes, or county funds.
        - rate_type_id: 1 Facilities, 2 Services, 3 Maintenance, 4 Environment,
          0 Unknown. Diagnose carefully; do not default to Unknown. Unknown can
          also hold a stated purpose outside the named four; keep its wording in
          description. Do not make rate type uncertainty a hard blocker.
        - Before emitting Rate rows, inventory any numbered class definitions and
          match them to the rate tables. In a class list such as "1. Single Family
          Residential Property" and "2. Single Family Residential Property",
          preserve "1" and "2" as distinct class_id values when the RMA uses
          those numbers as class designations, even though class_land_use repeats.
          A numbered list under a Classes of Property or tax-class definition
          heading can define class IDs even when individual lines omit "Class".
          Check the heading or rate-table references to establish that link.
          Do not deduplicate classes by description or use display_order as class_id.
          A section number, footnote, Zone, Area, or ordinary numbered list is
          not a class designation. If the source does not establish the number
          as a class identifier, leave class_id null and add a soft issue.
          For every populated class_id, add review_context.evidence with
          table_name="cfd_rates", record_key equal to that rate_key,
          field_name="class_id", and a short physical-page quote showing the
          printed designation. If a numbered candidate remains unresolved,
          quote it as class_land_use evidence for that Rate. Keep each source
          class and Area assignment even if amounts match. Keep class_land_use
          separate from overall land_use.
        - initial_roll_year is the starting calendar year of the ORIGINAL BASE
          RATE fiscal period. It is not automatically the first levy year. Prefer
          an explicit base year, original rate-table fiscal label, or stated
          escalation base period. Use first levy year only when the RMA connects
          it to those original rates. Make a best effort; if unsupported, use
          null and a soft issue. Do not infer from publication or bond date.
          The same base year often applies across schedules, but do not force
          equality against source evidence. Rate year normally equals Schedule year.
        - min_sqft and max_sqft describe whole building square feet only. For
          a smallest band stated as less than N, use min_sqft 0 and max_sqft N-1.
          For N or greater, use min_sqft N and max_sqft 2147483647, the explicit
          open-upper-bound sentinel for this int schema. If sqft does not select
          a rate, leave both null. Preserve exact source wording in evidence.
        - max_tax_qty is normally "1" unless the source defines another quantity.
          Set nost_type_id to 1 by default. Preserve a different value only
          when the source explicitly supports it.
          max_tax_text contains only a short formula or unusual unit that cannot
          fit structured fields. No explanation or review prose there. Distinguish
          source Assigned, Maximum, and Applied amounts in review_context.rate_facts,
          one entry per Rate. Preserve first levy year and base-year evidence in
          review_context.schedule_facts, one entry per Schedule. Never
          present an Applied amount as the original Maximum. If a scalar amount
          cannot represent the source formula, leave max_tax_rate null and put
          only the compact formula in max_tax_text, with a soft issue.
        - Use escalation_type_id 0 None, 1 Percentage, 5 Amount, 10 Index,
          11 Index (Min %), 12 Index (Max %), 13 Index (Min %, Max %),
          14 Index Plus %, 19 Index (Custom), 30 ENRCCI, 31 ENRCCI (Min %),
          32 ENRCCI (Max %), 33 ENRCCI (Min %, Max %), 40 Index (Average of 2).
          Use 0 only with source support for no escalation. For a truly unknown
          rule use null and a soft issue. Populate only supported parameters.
        - backup_tax_flag marks applicability. backup_tax_type_text and
          backup_tax_text contain only short formulas, with no explanations.
          Do not emit separate numeric backup tax fields.
          A Schedule flag covers a shared provision; each applicable Rate is flagged.
        - Use exact decimal strings for numerical values. No calculated current
          rates. Evidence quotes must be short and from physical <<<PAGE n>>>
          markers. Do not invent evidence or rows to fill a field.

        Calculation Type identification (review only):
        - When a numbered catalog is supplied, add one schedule-scope
          calculation_type_matches entry for every Schedule. Match purpose,
          selector dimensions, and charge basis separately. BSF selecting a
          per-unit amount is not a per-square-foot charge. A plain per-acre
          rate differs from Zone plus Acreage and Planning Area plus Acreage.
          Use escalation as a consistency check, never as sole proof.
        - Use the catalog's code string (for example "8"), not
          original_expert_number, only if one entry clearly fits the source. Give
          schedule_keys with exactly that Schedule's key, a concise reason,
          and a supporting physical page and short quote. When several entries
          fit or source facts are missing, code is null and reason explains why.
          Missing fields do not prove a dimension absent. Never choose a code
          merely to complete the catalog classification.
        - Catalog Type 29 describes a Facilities plus Services pairing across
          two Schedules. Do not assign 29 to one Schedule. When the full pair
          is supported, add one document-scope match with both schedule keys.
          A Calculation Type is descriptive, not an executable calculation
          method and not a SQL table field.

        Calculation Type catalog, if supplied: ${calculation_type_catalog}
        Source reference: ${source_ref}
        RMA text: ${rma_text}
    `
}
