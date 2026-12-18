class CfdScheduleRow {
    rate_type_id: int,
    cfd_area: string?,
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
    facts: CfdScheduleFact,
    evidence: CfdSourceEvidence[],
    rates: CfdRateRow[],
}

class CfdRateRow {
    class_land_use: string?,
    class_name: string?,
    class_description: string?,
    land_use: string?,
    initial_roll_year: int?,
    min_sqft: string?,
    max_sqft: string?,
    max_tax_rate: string?,
    max_tax_unit: string?,
    max_tax_qty: string?,
    max_tax_qty_source: string?,
    max_tax_text: string?,
    backup_tax_flag: bool,
    backup_tax_text: string?,
    nost_type_id: int?,
    facts: CfdRateFact,
    pattern: CfdRatePatternFact,
    evidence: CfdSourceEvidence[],
}

class CfdSourceEvidence {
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
    stated_rate_role: string?,
    source_rate_text: string?,
    maximum_rule_text: string?,
}

class CfdScheduleFact {
    first_levy_year: int?,
    base_year_evidence: string?,
    area_scope: string?,
    complex_escalation: bool,
}

class CfdRatePatternFact {
    selectors: string[],
    charge_basis: "unit" | "acre" | "parcel" | "square_foot" | "other" | "unknown",
    page: int?,
    quote: string?,
}

class CfdRateTableReview {
    schedules: CfdScheduleRow[],
    issues: CfdReviewIssue[],
}

function ExtractCfdRateReview(
    rma_text: string,
    model: string = "gpt-6-luna",
) -> CfdRateTableReview {
    client: openai.ResponsesClient.new(model = model)
    prompt: `
        Levy purpose and rate_type_id mean the same thing: what the tax funds.
        Extract one Schedule per separately governed tax and applicable geographic
        Area. Nest its Rates in source order. Identify purpose, geographic scope,
        escalation and rate selection independently from the governing provisions.
        Read definitions, tables, footnotes, exceptions and amendments together.
        Attach evidence to the relevant Schedule or Rate using field_name, physical
        <<<PAGE n>>> and a verbatim quote. Record uncertainties in issues with the
        source label and field in path. Never invent a row or quote.

        ${ctx.output_format()}

        Levy purpose
        - 1 Facilities (capital construction, acquisition or related debt),
          2 Services (ongoing services), 3 Maintenance (express maintenance levy),
          4 Environment (express environmental levy), 0 Unknown or outside these.
          Trace each tax through its definition and permitted expenditures.
          A facility name alone does not prove capital funding. Maintenance as
          one expense of a Services tax does not create another levy. Separate
          independently levied taxes even if they share a table. For a single
          inseparable mixed levy without a clear governing purpose use 0,
          preserve the purposes in description and explain the uncertainty.
          E.g. separately imposed Maintenance Services, Public Services and
          Facilities taxes are three levies (3, 2, 1). A Services tax funding
          park upkeep and public safety is one levy (2). Quote the operative
          funding language under rate_type_id.

        Escalation of the governing Maximum
        - Follow cross-references, defined terms, base-year provisions and later
          adjustments for every class and Area. Distinguish actual levies, backup
          rules, cost projections and bond limits from changes to the tax ceiling.
          Cite the complete operative sentence including qualifications under
          escalation_type_id. Use escalation_description for exceptions.
        - 0 requires affirmative language fixing the tax throughout its term.
          Silence, a static table, a base-year amount or a temporary freeze
          is insufficient.
        - 1 requires one mandatory, unconditional annual percentage. Store 2%
          as escalation_rate "0.02". Check for caps, floors, discretion, alternate
          periods and exceptions before selecting 1.
        - Index rules: 10 index, 11 floor, 12 cap, 13 both, 14 index plus
          percentage, 19 custom index, 30–33 ENRCCI (plain, floor, cap, both),
          40 average of two indices. Greater of CPI and 2% is 11, lesser is 12.
          A fixed currency increase is 5.
        - For a known rule without a matching ID (staged percentages, optional
          increases up to a limit, conflicting class formulas within a Schedule),
          use null and facts.complex_escalation=true. Otherwise set it false.
          If still uncertain after tracing the governing clause, use null and
          report the missing or contradictory evidence in an escalation issue.
          Populate only supported parameters.

        Geographic scope and classes
        - Preserve exact Zone, Planning Area, or Improvement Area labels in cfd_area.
          Use the exact classifier "districtwide" in cfd_area when the tax
          applies across the district without a narrower Area. Use null only
          when geographic scope is unresolved, and add a soft issue. Set
          facts.area_scope to "districtwide" when
          confirmed. Do not invent Areas from phases, classes, or county funds.
        - Inventory ALL classes, numbered or unnumbered. Reconcile definitions,
          tables, column headings and footnotes. Compare the full eligibility
          criteria, including building size, lot size, density and unit type.
          For example, four "Single Family" rows in four square-footage bands
          are four classes even when their amounts match. Emit each band with
          its exact min_sqft and max_sqft. Never collapse rows by name or price.
        - Keep class_name and class_land_use consistent for repeated references.
          Use class_description for other distinguishing eligibility conditions
          (e.g. lot size ranges). Exclude amounts, citations and conditions already
          captured by square-footage bounds. Keep class_land_use separate from
          general land_use. Preserve every applicable Rate and Area assignment.
          Repeating a class in another table does not itself define a new class.
        - Never supply class IDs. Put an explicit source designation such as
          "Class B" in class_name and its property use in class_land_use.
          Distinct designated classes remain separate even if the use repeats.
          Section numbers, footnotes and Zones are not class names. For an
          unnumbered class capture its label and distinguishing criteria just
          as carefully. Cite the defining row or band under class_name,
          class_land_use or class_description. Flag ambiguous boundaries.
          Check that every class and band is represented before returning.
        - initial_roll_year is the starting calendar year of the ORIGINAL BASE
          RATE fiscal period. It is not automatically the first levy year. Prefer
          an explicit base year, original rate-table fiscal label, or stated
          escalation base period. Use first levy year only when the RMA connects
          it to those original rates. Make a best effort; if unsupported, use
          null and a soft issue. Do not infer from publication or bond date.
          The same base year often applies across schedules, but do not force
          equality against source evidence. Rate year normally equals Schedule year.
        - For whole building square footage bands, report the source thresholds
          as comparisons with the building size on the left. The backend makes
          bounds inclusive. Do not adjust the source numbers yourself.
          "Over 1500" or "1500 < BSF" gives min_sqft ">1500".
          "At least 1500" or "1500 ≤ BSF" gives min_sqft ">=1500".
          "Under 2000" or "2000 > BSF" gives max_sqft "<2000".
          "At most 2000" or "2000 ≥ BSF" gives max_sqft "<=2000".
          Treat ≥ and => as >=, and ≤ and =< as <=. Include both endpoints
          of a stated inclusive range. For an open lower end use "0".
          For an open upper end always use "unlimited". Leave both null only
          when building size does not select the Rate. Quote the source band.
        - max_tax_qty is normally "1" unless the source defines another quantity.
          Always set nost_type_id to 1 by default.
          max_tax_text contains only a short formula or unusual unit that cannot
          fit structured fields. No explanation or review prose there. Distinguish
          source Assigned, Maximum, and Applied amounts in Rate facts.
          Preserve first levy year and base-year evidence in Schedule facts.
          Never present an Applied amount as the original Maximum. If a scalar amount
          cannot represent the source formula, leave max_tax_rate null and put
          only the compact formula in max_tax_text, with a soft issue.
        - backup_tax_flag marks applicability. backup_tax_type_text and
          backup_tax_text contain only short formulas, with no explanations.
          Do not emit separate numeric backup tax fields.
          A Schedule flag covers a shared provision; each applicable Rate is flagged.
        - Use exact decimal strings for numerical values. No calculated current
          rates. Evidence quotes must be short and from physical <<<PAGE n>>>
          markers. Do not invent evidence or rows to fill a field.

        Rate selection
        - Supply a pattern for every Rate regardless of purpose or escalation.
          Selectors are the dimensions that select that Rate or determine its applicability,
          using only: building_square_footage, zone, planning_area, lot_size,
          land_density, residential_unit_type, land_use, property_status,
          tax_class, bond_phase, annexation_area, improvement_area, other.
          Use [] for a flat rate. A BSF band that selects a per-unit
          amount has selector building_square_footage and charge_basis unit.
          An undeveloped per-acre row can have selector property_status and
          charge_basis acre. Do not treat a charge basis as a selector by itself.
          Preserve mixed developed and undeveloped patterns as separate Rate
          facts even when they belong to one Schedule. Supply a physical page
          and short quote supporting the pattern; use unknown charge_basis
          and a soft issue if the source does not establish it.

        RMA text: ${rma_text}
    `
}
