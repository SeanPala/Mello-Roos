// Table-shaped review contract. Keys are temporary links, not SQL identity values.
// Decimal source values are strings to retain their exact digits until SQL projection.
type CfdRateType = "Facilities" | "Services" | "Maintenance" | "Environment" | "Other";

type CfdAreaScope = "districtwide" | "area";

type CfdStatedRateRole = "assigned" | "maximum";

type CfdTermOperation = "add" | "subtract";

type CfdEscalationKind = "none" | "fixed_percentage" | "index" | "other";

type CfdTerminationKind = "year" | "date" | "event" | "perpetual" | "other";

type CfdMaximumRuleKind = "direct" | "greater_of_backup" | "other";

type CfdComparisonKind = "greater_of" | "other";

type CfdCalculationStatus = "structured" | "manual_review" | "out_of_scope";

type CfdProvisionKind = "exemption"
    | "reduction"
    | "phase_floor"
    | "annexation"
    | "one_time_levy"
    | "other";

type CfdTableName = "cfd_rate_schedules"
    | "cfd_rates"
    | "cfd_rate_terms"
    | "cfd_backup_rules"
    | "cfd_backup_rule_terms"
    | "cfd_governing_provisions";

/// Review row for proposed dbo.cfd_rate_schedules. schedule_key replaces schedule_id.
class CfdRateScheduleRow {
    schedule_key: string,
    /// Reviewer-confirmed tax-side binding; null until confirmed.
    debt_id: int?,
    /// 1 Facilities, 2 Services, 3 Maintenance, 4 Environment, 5 Other; null if unresolved.
    cfd_rate_type_id: int?,
    /// Exact RMA purpose wording when cfd_rate_type_id is 5; otherwise null.
    other_purpose_text: string?,
    area_scope: CfdAreaScope?,
    cfd_area: string?,
    source_tax_label: string?,
    description: string?,
    /// Approved catalog classification of the overall RMA pattern; not executable.
    calculation_type_code: string?,
    /// Approved Maximum calculation procedure; do not infer it from a Calculation Type alone.
    computation_method_code: string?,
    /// Starting year of the fiscal period for the original base rate, including an
    /// explicitly stated escalation base period; not necessarily the first levy year.
    initial_roll_year: int?,
    /// Year-to-year rule supported by the RMA, independent of catalog codes.
    escalation_kind: CfdEscalationKind?,
    /// Exact annual fraction, for example "0.02" for two percent.
    escalation_rate: string?,
    escalation_index_name: string?,
    escalation_index_observation: string?,
    escalation_rate_min: string?,
    escalation_rate_max: string?,
    escalation_start_date: string?,
    escalation_end_date: string?,
    escalation_text: string?,
    /// Null with a review issue when the RMA states no ending condition.
    termination_kind: CfdTerminationKind?,
    final_roll_year: int?,
    expiration_date: string?,
    termination_text: string?,
}

/// Review row for proposed dbo.cfd_rates. rate_key and schedule_key replace IDs.
class CfdRateRow {
    rate_key: string,
    schedule_key: string,
    display_order: int,
    class_designation: string?,
    class_name: string?,
    class_description: string?,
    land_use: string?,
    selector_text: string?,
    min_bsf: string?,
    max_bsf: string?,
    /// Assigned is an RMA source role; Maximum is an RMA authorized ceiling.
    /// The agency's Applied levy is neither role.
    stated_rate_role: CfdStatedRateRole?,
    /// Complete RMA-stated original amount or formula, not a historical annual result.
    stated_rate_text: string,
    maximum_rule_kind: CfdMaximumRuleKind?,
    maximum_rule_text: string?,
}

/// Review row for proposed dbo.cfd_rate_terms. rate_key replaces rate_id.
class CfdRateTermRow {
    rate_key: string,
    term_order: int,
    operation: CfdTermOperation,
    /// Exact original decimal without currency symbols or thousands separators.
    amount: string,
    charge_basis: string,
    quantity_definition: string?,
}

/// Review row for proposed dbo.cfd_backup_rules. Keys replace SQL IDs.
class CfdBackupRuleRow {
    backup_rule_key: string,
    schedule_key: string,
    /// Null means Schedule default; otherwise a rate_key in the same Schedule.
    rate_key: string?,
    applicability_text: string?,
    comparison_kind: CfdComparisonKind?,
    backup_rule_text: string,
    escalation_kind: CfdEscalationKind?,
    escalation_rate: string?,
    escalation_index_name: string?,
    escalation_index_observation: string?,
    escalation_rate_min: string?,
    escalation_rate_max: string?,
    escalation_start_date: string?,
    escalation_end_date: string?,
    escalation_text: string?,
}

/// Review row for proposed dbo.cfd_backup_rule_terms.
class CfdBackupRuleTermRow {
    backup_rule_key: string,
    term_order: int,
    operation: CfdTermOperation,
    amount: string,
    charge_basis: string,
    quantity_definition: string?,
}

/// Review row for proposed dbo.cfd_governing_provisions.
class CfdGoverningProvisionRow {
    provision_key: string,
    schedule_key: string,
    rate_key: string?,
    provision_kind: CfdProvisionKind,
    applicability_text: string?,
    source_text: string,
    calculation_status: CfdCalculationStatus,
}

/// Review-only purpose classification and its supporting source wording.
class CfdPurposeReview {
    schedule_key: string,
    cfd_rate_type: CfdRateType?,
    source_text: string?,
}

/// Review-only source anchor; never projected as a rate-table column.
class CfdSourceEvidence {
    table_name: CfdTableName,
    /// Temporary key of the row above; for a term use its parent key plus order.
    record_key: string,
    field_name: string?,
    page: int?,
    quote: string?,
}

class CfdReviewIssue {
    /// Table name and temporary key, plus field when relevant.
    path: string,
    kind: "missing" | "ambiguous" | "unsupported" | "scope" | "applicability" | "conflict",
    detail: string,
    page: int?,
    quote: string?,
}

/// Check only a worked example actually supplied with complete calculation inputs.
class CfdWorkedExampleCheck {
    schedule_key: string,
    source_page: int?,
    source_text: string,
    result: "matched" | "mismatch",
    calculation: string,
    detail: string,
}

class CfdCalculationTypeMatch {
    schedule_key: string,
    /// The same code as the Schedule's calculation_type_code, or null.
    code: string?,
    reason: string,
    page: int?,
    quote: string?,
}

/// All review/provenance content lives here, outside the SQL-bound table collections.
class CfdReviewContext {
    source_ref: string,
    review_status: "needs_review",
    purposes: CfdPurposeReview[],
    evidence: CfdSourceEvidence[],
    issues: CfdReviewIssue[],
    /// Empty when there is no source worked example with all inputs available.
    example_checks: CfdWorkedExampleCheck[],
    /// One classification verdict per Schedule, including unmatched Schedules.
    calculation_type_matches: CfdCalculationTypeMatch[],
}

class CfdRateTableReview {
    cfd_rate_schedules: CfdRateScheduleRow[],
    cfd_rates: CfdRateRow[],
    cfd_rate_terms: CfdRateTermRow[],
    cfd_backup_rules: CfdBackupRuleRow[],
    cfd_backup_rule_terms: CfdBackupRuleTermRow[],
    cfd_governing_provisions: CfdGoverningProvisionRow[],
    review_context: CfdReviewContext,
}

function ExtractCfdRateReview(
    source_ref: string,
    rma_text: string,
    method_catalog: string? = null,
    model: string = "gpt-6-luna",
) -> CfdRateTableReview {
    client: openai.ResponsesClient.new(model = model)
    prompt: `
        Extract the RMA's authorized tax Schedules, original Rate rows and terms,
        backup rules, and governing provisions into the six table-named arrays.
        Current scope is original Maximum rate facts and rules needed to determine
        Maximum Special Tax; do not calculate or validate the annual Applied levy.
        The arrays mirror the proposed SQL tables. Use temporary keys to connect
        rows; SQL identity values will be assigned only after review. Put provenance,
        interpretation issues, and optional worked-example checks only in review_context.

        ${ctx.output_format()}

        Source and scope rules:
        - Read the governing RMA definitions, tables, footnotes, and narrative. Capture
          every separately governed tax purpose and Area as a Schedule. Tables, phases,
          classes, charge units, and county Funds do not by themselves create Schedules.
        - Use cfd_rate_type_id 1 for Facilities, 2 Services, 3 Maintenance, 4
          Environment, or 5 for Other, only when supported by the source. Add one
          purposes entry per Schedule with the corresponding named value. Other is
          a real lookup category for a stated levy purpose outside the four named
          categories; set other_purpose_text to the RMA's purpose wording and
          include that wording in purposes.source_text. For types 1-4, set
          other_purpose_text null. If the purpose is unknown or ambiguous, leave
          both the ID and purpose classification null and add an issue. Never use
          Other merely because the purpose is unknown. Tax A/B is a source label,
          not a purpose. Set debt_id null until a reviewer confirms the tax-side
          Debt record.
        - Use unique schedule_key, rate_key, backup_rule_key, and provision_key values.
          Child keys must reference a row in the same Schedule. Do not emit SQL IDs.
        - Use area_scope districtwide only when verified. An Area Schedule must carry
          the RMA's exact Area designation. Unresolved scope remains null with an issue.

        Original rate and calculation rules:
        - Capture RMA-authorized original/base amounts and formulas, every Rate class,
          its source description, Charge basis, and selection condition. Every complete original scalar amount
          with a Charge basis has one cfd_rate_terms row, even when the separate annual
          levy calculation is complex. Use multiple terms only for independently
          supported additive components. Preserve non-additive source formulas in
          stated_rate_text or a governing provision and flag unsupported calculation.
        - A separately stated Building or Land rate component may be a Rate row even
          when the RMA defines no parcel classes. If both components can apply to
          the same parcel, do not invent separate class designations or selectors.
          Keep class_designation and selector_text null unless the RMA actually
          defines a class or selection condition. A source component name can go
          in class_name. Do not put annual levy/apportionment formulas in selector_text
          or flag a missing class selector when no class system exists.
        - Set initial_roll_year to the starting year of the RMA's stated base fiscal
          period for the original rate, including a base period given for escalation.
          For FY 1995-96, use 1995. This field does not claim the first year of levy.
          If no base period is established, leave null and add an issue.
        - Distinguish Assigned Special Tax, Maximum Special Tax, and Applied Special Tax.
          Applied is what the agency actually chose to levy for a particular year.
          It may equal Maximum in that year, but equality does not make the two roles
          interchangeable. Never use an Applied amount as a Maximum or original term.
        - A historical report's annual Maximum is also not the original base rate.
          Do not create a Rate row or term from an old year's Maximum merely because
          it appears in the supplied text. Use the RMA's original/base rate and
          escalation rule. Do not call any historical value the current Maximum
          without an explicitly confirmed target fiscal year and calculation.
          This extraction has no target year and must emit no current-year amount.
        - Set maximum_rule_kind direct when the original RMA Maximum Rate is stated
          directly, including a stated escalation. Keep maximum_rule_text about how
          Maximum is determined, not how a lower annual Applied levy is selected.
          Use other only when Maximum itself follows a non-additive or budget-driven
          rule. Put lesser-of and budget-driven annual levy/apportionment language
          in cfd_governing_provisions when it determines Applied rather than Maximum.
          Do not pretend an unsupported calculation is calculation-ready.
        - calculation_type_code classifies the overall RMA pattern; it does not make
          a calculation executable. Assign it only from a matching Calculation Type
          entry in the catalog below. computation_method_code selects an approved
          Maximum calculation procedure. The catalog below does not approve any
          computation methods, so leave computation_method_code null. Do not infer
          one code from the other. Preserve unsupported calculation language in a
          governing provision and add an issue when a method is needed for Maximum.
          Report a missing catalog code at the Schedule field; do not repeat the
          same catalog gap as separate governing-provision issues.
          Escalation is different: set escalation_kind and its parameters from the
          RMA's stated year-to-year rule even when both catalog codes are null.
          Use escalation_kind none only when the source supports no increase;
          unknown escalation stays null with an issue. If Rate rows within one
          Schedule need different catalog codes, leave the Schedule-level code
          null and flag the scope mismatch rather than force one code onto all.
        - Match each Schedule against the supplied numbered Calculation Type catalog.
          Use the catalog's code, not original_expert_number. Compare CFD purpose,
          rate selector dimensions (BSF, Zone, Planning Area, Lot Size, land density,
          residential unit type, maintenance category), and Charge basis separately.
          A BSF band selecting a per-unit amount is not a per-square-foot charge.
          Per-acre alone differs from Zone plus Acreage and Planning Area plus Acreage.
          Use escalation as a consistency check, never as sole proof of a type.
          Missing extraction fields are unknown, not evidence that a dimension is absent.
          If several catalog entries fit, a Schedule mixes incompatible patterns,
          or source evidence is insufficient, leave calculation_type_code null.
          Catalog type 29 (original expert number 32) describes a two-Schedule
          Facilities/Services pairing; do not assign it to either single Schedule.
          Record one calculation_type_matches entry per Schedule with its code or
          null, concise reasoning, and a supporting page and quote when available.
          A match is a reviewer-correctable suggestion, not an approved computation.
          Never infer computation_method_code from a Calculation Type match.
        - An unstated termination remains null, including termination_kind and
          final_roll_year. Add one review issue for the missing end condition.
          Null means no known cutoff for calculation, not proof of a perpetual tax.
          Preserve any parcel-specific prepayment or lien-release rule separately.
        - Put shared escalation on the Schedule and backup-specific escalation on the
          backup rule. Preserve rate-specific exceptions in governing provisions and
          flag them because the proposed table columns lack a rate exception model.
        - A backup rule with rate_key null is a Schedule default; a nonnull rate_key
          identifies an exception. Preserve map, parcel, and extinguishment conditions.
        - Keep exemptions, reductions, phase floors, annexation, one-time levies, and
          other significant rules in cfd_governing_provisions. A prepayment that
          releases a lien is not a one-time levy; use other for that provision.
          Preserve significant annual Applied levy formulas as concise source
          context. If the RMA states Maximum rates independently, mark those
          Applied-only provisions out_of_scope for the current Maximum calculation
          scope. Do not request annual budget inputs, assign an Applied-levy method,
          or create issues just because the annual levy cannot be calculated.
          If the RMA explicitly makes an annual procedure necessary to determine
          Maximum, keep that provision in scope and flag an unsupported Maximum
          method or required input. Do not treat an Applied-only calculation gap
          as a defect in original Maximum Rate terms.

        Evidence and checks:
        - Give review_context.evidence a physical page and short verbatim quote for
          each material row or field when available. Missing evidence stays null and
          is flagged when material. Keep review_context out of SQL projection.
        - If and only if the supplied source contains a worked example with all
          quantities, dates, method steps, and rounding rules needed to reproduce it,
          check it against the extracted method and record matched or mismatch in
          example_checks. If no complete worked example exists, example_checks is [].
          Do not invent an example or use an Applied rate table as one by itself.
        - Unknown or ambiguous values stay null, never zero, an empty string, or a
          guessed date. Use exact decimal strings for source amounts and percentages.
          Include specific review_context.issues for unresolved interpretations.
          Set review_context.source_ref exactly to the supplied reference.

        Method catalog (may be absent): ${method_catalog}

        Source reference: ${source_ref}

        RMA text:
        ${rma_text}
    `
}
