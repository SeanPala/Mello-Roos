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
    escalation_index_period: "M01" | "M02" | "M03" | "M04" | "M05" | "M06" |
        "M07" | "M08" | "M09" | "M10" | "M11" | "M12" | "M13" |
        "Q01" | "Q02" | "Q03" | "Q04" | "Q05" | "S01" | "S02" | "S03" | null,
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
    /// Printed class designation (100 characters maximum).
    /// Use null when the label only repeats land_use and the source gives no distinct designation.
    class_name: string?,
    /// Other distinguishing eligibility criteria (500 characters maximum).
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
    allocation_required: bool?,
    backup_basis: "named" | "inferred" | null,
    stated_rate_role: string?,
    source_rate_text: string?,
    maximum_rule_text: string?,
}

class CfdScheduleFact {
    first_levy_year: int?,
    base_year_evidence: string?,
    area_scope: string?,
    complex_escalation: bool,
    escalation_exception: "discretionary" | "staged" | null,
    no_escalation_basis: "explicit" | "inferred" | null,
    no_escalation_reason: string?,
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
        Start with one Schedule per separately governed tax and applicable
        geographic Area. Nest its Rates in source order. Identify purpose,
        geographic scope, escalation and rate selection independently.
        Read definitions, tables, footnotes, exceptions and amendments together.
        Attach evidence to the relevant Schedule or Rate using field_name, physical
        <<<PAGE n>>> and a verbatim quote. Record uncertainties in issues with the
        source label and field in path. Never invent a row or quote.

        ${ctx.output_format()}

        Schedule boundaries
        - Within the same tax and Area, keep all Rates sharing the governing
          provisions together by default. Different classes, prices, charge
          bases, tables, development status and levy priorities alone do not
          create Schedules. Apply shared clauses across the rows they cover.
        - Split only when the source establishes distinct Schedule provisions.
          For escalation, group Rates by the rule governing their maximum,
          including its parameters and adjustment period. Cite the provisions
          establishing each group's scope. Keep the original purpose and Area.
          Successive stages for the same Rates stay together. If coverage is
          unclear, flag it without inventing a split. Check that each Rate
          appears once for each applicable tax and Area.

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
        - Use 0 (No escalation) for BOTH cases below. Set complex_escalation=false
          and leave rate, min, max, series, index fields and adjustment dates null.
          Record facts.no_escalation_basis and a short facts.no_escalation_reason.
          Leave both facts null for all other methods, including unknown.
          * "explicit": the governing language expressly rules out escalation
            throughout the term. Quote that provision under escalation_type_id.
          * "inferred": the complete rules establish how the maximum applies over
            the term and no periodic adjustment applies. Trace all referenced
            tables, attachments, backup formulas, exceptions and amendments.
            Cite the governing assignment rule and any needed supporting clauses
            separately under escalation_type_id, each verbatim on its own page.
            Explain what sets the ceiling and why it does not escalate. Do not
            raise an issue merely because the conclusion is inferred.
          Examples: the same table and backup formula apply each fiscal year,
          or original parcel maximums come from an attachment and are allocated
          by land area on subdivision. Changes in actual levy, delinquency caps,
          prepayments, parcel transfers and reclassification alone do not escalate
          the ceiling. Check whether any underlying rate itself increases.
          Silence, a static table alone, a base year or a temporary freeze cannot
          establish 0. Missing governing exhibits, illegible terms or unresolved
          conflicts require null and a specific issue. Never infer 0 from a
          missing percentage. Check for delayed or conditional increases first.
        - Classify the formula WHILE increases apply, then determine timing.
          1 requires a single mandatory annual percentage during that period.
          Store 2% as escalation_rate "0.02". Check caps, floors, discretion
          and alternate formulas. A delayed start, early stop or subsequent
          freeze alone does not change the method or make it complex, even
          when the trigger is an event. A switch to another active formula
          is a staged rule.
        - Index rules: 10 index, 11 floor, 12 cap, 13 both, 14 index plus
          percentage, 19 custom index, 30–33 ENRCCI (plain, floor, cap, both),
          40 average of two indices. Greater of CPI and 2% is 11, lesser is 12.
          Keep the precise ID even when an observation is missing. Use 19
          for a known custom index formula only. An automatic index with
          a cap/floor or lesser/greater test is still an index.
        - Set facts.escalation_exception to null unless one of these applies:
          * "discretionary" only if the periodic increase itself is optional
            or conditional, even during only one stage. Examples: administrator
            sets a factor up to 4% for service needs, or mandatory 2% then
            up to 2% only if needed to meet the special tax requirement.
            Trace the defined factor even if applying it is mandatory.
            Cite the actual authority or condition under escalation_type_id.
            State the affected stage, decision maker, basis and limit in
            escalation_description. Put a percentage ceiling in
            escalation_rate_max, never treat it as a fixed escalation_rate.
            Preserve a known index ID for a discretionary index rule.
            NEVER count activation, substitution, recalculation or collection
            of a backup, alternate or fallback tax, a greater-of assigned
            and backup test, parcel reclassification, levy shortfall waterfall
            or delinquency limit. Look separately for periodic changes to
            the governing maximum. A timing trigger alone is not discretion.
            A land-use change, subdivision or missed prepayment can reset
            a parcel's tax base to restore revenue or debt coverage. Keep
            the recurring escalation of the rates in its own fields even
            when a reset can raise the maximum. Preserve the reset separately
            in affected Rate facts.maximum_rule_text with its own evidence.
            Exclude adjustments of prepayment inputs and facilities costs.
            Resolve permissive table notes against mandatory operative text.
          * "staged" for successive different mandatory active formulas.
        - For a known rule without a matching ID use null and
          facts.complex_escalation=true. Otherwise set it false.
          If still uncertain after tracing the governing clause, use null and
          report the missing or contradictory evidence in an escalation issue.
          Populate only supported parameters.

        Index observation period (check every Schedule)
        - For 10–14, 19, 30–33 and 40, locate the exact observation used
          to calculate the governing increase. Follow defined terms, amendments,
          base-index clauses and cross-references even for capped/floored rules.
          For 0, 1 and 5 leave escalation_index_period null. An annual adjustment
          or a July 1 effective date alone never identifies an index observation.
        - Encode escalation_index_period using BLS codes even when the RMA uses
          words. January through December = M01 through M12 respectively.
          Calendar quarters = Q01–Q04, first/second calendar halves = S01/S02.
          For an explicit calendar-year average use M13 for monthly observations,
          Q05 for quarterly or S03 for semiannual, only when the series supports
          that annual observation. Never use an annual code for a year-over-year
          change, rolling average or a publication frequency alone.
        - Example: each July 1 use the percentage change in December CPI from
          the preceding December. Use M12, not M07 or M13. Use the observation
          month, not the publication month. A recurring month needs no year.
          Set escalation_index_year only for an established reference year of
          that same observation. Never copy a levy, base-rate or adjustment year.
        - Cite a short verbatim phrase identifying the observation under
          escalation_index_period with page, separate from the whole method
          clause. Preserve comparison dates, lags and definitions in
          escalation_description. For differing periods across indices or stages,
          latest available readings, unsupported periods or an unclear observation,
          leave the code null, cite the rule and explain the uncertainty. For two
          indices use one code only when it applies to both. Do not invent series IDs.

        Escalation dates (check BOTH fields for every Schedule and method)
        - Trace the first adjustment and any stopping rule through definitions,
          tables, footnotes and amendments. Check "commencing", "through",
          "until", "cease", "thereafter" and duration limits. Cite each
          populated date under its own field_name as well as citing the method.
        - Use YYYY-MM-DD. escalation_start_date is the first effective increase.
          escalation_end_date is the inclusive cutoff for increases. Resolve
          fiscal periods using the RMA's calendar and adjustment cadence.
          Use the first day of a stated first adjustment FY and the last day
          of a stated final adjustment FY when only whole periods are given
          and their boundaries are established. Never assume July 1 from a
          fiscal year label alone. Leave unsupported dates null independently.
        - Example: increases 2% each July 1 beginning July 1, 2025 through
          July 1, 2030, then fixed: type 1, rate "0.02", start "2025-07-01",
          end "2030-07-01", complex_escalation=false. For CPI with the
          same dates retain the applicable index type.
        - Never substitute a base date, index observation, first levy or tax
          expiration for an adjustment date. A freeze does not end the levy:
          do not set expiration_date, term or final_roll_year from it.
        - If an event controls timing, preserve the condition and any outside
          limit in escalation_description. If unresolved, leave the affected
          date null and add an issue on that escalation field with page and
          quote. Example: mandatory 2% annually through a specified FY or
          until first bond issuance, whichever is earlier: type 1, rate "0.02",
          complex_escalation=false, end null unless the actual cutoff is
          established. The latest possible date alone is insufficient.

        Allocation required (decide separately for EACH Rate in every Schedule)
        - Set Rate facts.allocation_required true when an individual parcel or
          unit maximum requires a share of a previously assigned parent parcel,
          tract or class total. Examples include division by total eligible units,
          multiplication by a share of total taxable land area and successor
          allocations requiring subdivision records. Preserve the original
          maximum as a Rate. Do not invent a universal per-unit or per-acre price.
          Cite the operative division under allocation_required on each affected
          Rate, with physical page and a short verbatim quote.
        - Set false for independently applicable amounts, including a price
          times the subject property's acres, square feet or units. A flat
          parcel tax, an APN list, districtwide annual levy apportionment and
          pro rata levy reductions alone do not imply shared maximums.
        - Keep independently priced classes and exceptions as separate Rates.
          Example: an original maximum shared by successor land area is true,
          while a separate flat per-acre rule for converted or annexed land is
          false, even in the same Schedule. Follow cross-references and exhibits.
          Use null with an issue only when applicability cannot be established.
          This flag never changes the escalation method or original charge basis.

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
        - Keep class_name and land_use consistent for repeated references.
          Use the most specific property-use label stated for the Rate in
          land_use (100 characters maximum). Keep full source wording in
          the evidence quote.
          Use class_name (100 characters maximum) for a distinct printed
          designation such as "Class B". If a heading only repeats land_use
          and has no distinct designation, set class_name to null. This
          includes grouped property uses even when punctuation differs.
          Use class_description (500 characters maximum) for other distinguishing
          eligibility conditions such as lot size ranges. Exclude amounts,
          citations and conditions already captured by square-footage bounds.
          Preserve every applicable Rate and Area assignment.
          Repeating a class in another table does not itself define a new class.
        - Never supply class IDs. Keep each printed designation with its use.
          Distinct designated classes remain separate even if the use repeats.
          Section numbers, footnotes and Zones are not class names. For an
          unnumbered class preserve its property use and distinguishing criteria.
          Cite the defining row or band under class_name, land_use or
          class_description. Flag ambiguous boundaries.
          For each class-based table, check every Rate against its row and
          column headings. Include the defining class label, eligibility
          description or size band on EACH applicable Rate, including rows
          under a shared heading. Mark tax_class when a class selects the
          Rate. Mark land_use when property use selects the Rate. Different
          amounts alone do not establish different classes.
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
        - max_tax_qty is the numeric denominator of the published rate, never
          the parcel's acreage, a variable, a formula or a unit label. For
          $1,015.86 per acre use max_tax_rate "1015.86", max_tax_unit "acre",
          max_tax_qty "1". Likewise per unit, lot or parcel means "1".
          Only use another number for an expressly stated quantity such as
          per 100 square feet. Put quantity wording in max_tax_qty_source.
          Always set nost_type_id to 1 by default.
        - Extract the primary published price before applying any backup.
          When the parcel maximum compares an Assigned or Base tax with a
          backup, store the Assigned or Base price in max_tax_rate, max_tax_unit
          and max_tax_qty. Leave max_tax_text null for a scalar price, even
          when both prices use the same unit. Do not choose the larger number.
          Record facts.stated_rate_role ("assigned", "base" or "maximum"),
          copy the primary price including its unit into facts.source_rate_text
          and cite that price under max_tax_rate. Keep the comparison in
          facts.maximum_rule_text and the alternate alone in backup_tax_text.
          The same price may be a standalone maximum for another class.
        - When a table gives category factors as percentages of a shared
          Base Tax, extract one Rate per category, including 100% and rows
          with identical factors. Keep the original published base price,
          unit and quantity on EACH Rate. For a $0.234 per square foot base
          and Duplex 90%, set max_tax_rate="0.234", max_tax_unit="square foot",
          max_tax_qty="1", max_tax_text="90% of Base Tax". Keep the exact
          percentage (including 16.67%) in that format. Do not multiply,
          round, or use the factor as an escalation or as the dollar amount.
          Set facts.stated_rate_role="base" and preserve facts.source_rate_text.
          Cite the full base clause from "The base tax" through its unit under
          max_tax_rate and the exact category label and percentage under
          max_tax_text, even on separate pages. Keep the category label in
          land_use. Use the base fiscal year. A percentage inherits the
          Base Tax denominator. Under a "% of Base Tax" heading, "Apartment,
          per unit" and "Retirement facility unit" identify categories.
          If the base is per square foot, keep max_tax_unit="square foot"
          and pattern.charge_basis="square_foot" on both. Preserve the full
          label without adding "per unit" to the formula or description.
          Use a different basis only when a separate pricing provision
          establishes it. Flag unclear conversions or permit escalation.
        - Otherwise use max_tax_text only for a primary formula or unusual unit that
          cannot fit structured fields. Keep it compact, with a separate soft
          issue. Leave max_tax_rate null if the primary itself has no scalar
          price. Never substitute an Applied levy for the published price.
          Preserve first levy year and base-year evidence in Schedule facts.
        - Use exact decimal strings for numerical values. No calculated current
          rates. Evidence quotes must be short and from physical <<<PAGE n>>>
          markers. Do not invent evidence or rows to fill a field.

        Backup tax (decide separately for each Rate)
        - Set backup_tax_flag true only for Rates covered by an operative
          backup. For an expressly named Backup Special Tax, set Rate
          facts.backup_basis="named" and cite the clause applying it to
          that class under backup_tax_flag on the Rate.
        - Without that label, use "inferred" only when all three facts are
          established for the same Rate. Cite each on the Rate with these
          field names, following cross-references to the actual formula:
          * backup_tax_flag: the parcel maximum compares the ordinary tax
            with an alternate amount or allows a higher replacement.
          * backup_trigger: the contingency activating that alternative.
          * backup_tax_text: the operative calculation capable of raising
            that parcel's ceiling above its normal amount. A recalculation
            to restore a specified revenue threshold can qualify.
        - A comparison alone is insufficient. Exclude ordinary price floors,
          index limits, changes of class, divisions of a parent maximum,
          adjustments of expected revenues or prepayment costs alone,
          allocating the levy up to existing limits and separate contingent
          taxes. If uncertain leave false with null basis and flag for review.
        - Keep the original base rate and its role. Preserve scope, conditions
          and exclusions in facts.maximum_rule_text. Put a concise formula in
          backup_tax_text for each applicable Rate. Set the Schedule flag true
          if any Rate has a backup. Reserve backup_tax_type_text and
          backup_tax_type_id for a provision shared by all Rates. Leave
          unsupported IDs null. Do not split on backup coverage alone or
          change the periodic escalation.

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
