"""Validate a BAML review and export dbo.cfd_schedules / dbo.cfd_rates previews."""
from __future__ import annotations

import argparse
import csv
import json
import re
from copy import deepcopy
from datetime import date
from decimal import Decimal, InvalidOperation
from pathlib import Path

CATALOG_PATH = Path(__file__).resolve().parent.parent / "catalog" / "calculation_types.json"

SCHEDULE = (
    "cfd_schedule_id", "debt_id", "rate_type_id", "cfd_area", "display_order",
    "description", "description_short", "initial_roll_year", "final_roll_year",
    "final_roll_year_text", "term", "expiration_date", "escalation_type_id",
    "escalation_series_id", "escalation_index_year", "escalation_index_period",
    "escalation_rate", "escalation_rate_min", "escalation_rate_max",
    "escalation_start_date", "escalation_end_date", "escalation_description",
    "backup_tax_flag", "backup_tax_type_id", "backup_tax_type_text",
    "created_by", "created_date", "modified_by", "modified_date",
    "verified_by", "verified_date", "is_verified", "row_version",
)
RATE = (
    "cfd_rate_id", "debt_id", "cfd_schedule_id", "display_order", "class_id",
    "class_name", "class_description", "land_use",
    "initial_roll_year", "min_sqft", "max_sqft", "max_tax_rate",
    "max_tax_unit", "max_tax_qty", "max_tax_qty_source", "max_tax_text",
    "backup_tax_flag", "backup_tax_text", "nost_type_id", "created_by",
    "created_date", "modified_by", "modified_date", "verified_by",
    "verified_date", "is_verified", "row_version",
)
FIELDS = {"cfd_schedules": SCHEDULE, "cfd_rates": RATE}
SERVER = {"cfd_schedule_id", "cfd_rate_id", "row_version", "created_by", "created_date",
          "modified_by", "modified_date", "verified_by", "verified_date"}
INTEGER = {"debt_id", "rate_type_id", "display_order", "initial_roll_year",
           "final_roll_year", "term", "escalation_type_id", "escalation_index_year",
           "backup_tax_type_id", "min_sqft", "max_sqft", "nost_type_id"}
DECIMAL = {"escalation_rate", "escalation_rate_min", "escalation_rate_max",
           "max_tax_rate", "max_tax_qty"}
ESCALATION_TYPES = {0, 1, 5, 10, 11, 12, 13, 14, 19, 30, 31, 32, 33, 40}
MAX_SQFT = 2147483647
SCALES = {"max_tax_rate": 5, "max_tax_qty": 5}
LENGTHS = {"cfd_area": 100, "description": 2000, "description_short": 200,
           "final_roll_year_text": 2000, "escalation_series_id": 50,
           "escalation_index_period": 3, "backup_tax_type_text": 2000,
           "class_id": 50, "class_name": 100,
           "class_description": 500, "land_use": 100, "max_tax_unit": 100,
           "max_tax_qty_source": 50, "max_tax_text": 500,
           "backup_tax_text": 1000}
DATES = {"expiration_date", "escalation_start_date", "escalation_end_date"}
DISTRICTWIDE_LABELS = {"districtwide", "district-wide", "district wide"}
EXPECTED_BASIS = {
    **{str(code): "unit" for code in (2, 3, 4, 24, 25, 26, 28)},
    **{str(code): "acre" for code in (15, 16, 17, 21, 22, 23, 27)},
    **{str(code): "parcel" for code in (18, 19, 20)},
}
PATTERN_SELECTORS = {
    "building_square_footage", "zone", "planning_area", "lot_size",
    "land_density", "residential_unit_type", "land_use", "property_status",
    "tax_class", "bond_phase", "annexation_area", "improvement_area", "other",
}
PATTERN_BASES = {"unit", "acre", "parcel", "square_foot", "other", "unknown"}
CONTEXT_SELECTORS = {"tax_class", "land_use", "property_status"}


def component_calculation_type(catalog: dict[str, object], purpose: str,
                               selectors: tuple[str, ...], basis: str) -> str | None:
    """Match a unique catalog pattern; leave unmodeled combinations unnumbered."""
    dimensions = set(selectors) - CONTEXT_SELECTORS
    candidates = [entry["code"] for entry in catalog["types"]
                  if entry["cfd_type"] == purpose
                  for pattern in entry.get("component_patterns", [])
                  if set(pattern["selectors"]) == dimensions
                  and pattern["charge_basis"] == basis]
    return candidates[0] if len(candidates) == 1 else None

def rate_charge_basis(unit: object) -> str:
    """Read the charge unit independently of the selectors that choose a row."""
    text = str(unit or "").casefold().replace("_", " ")
    acre = "acre" in text
    parcel = "parcel" in text
    square_foot = any(term in text for term in ("square foot", "square feet", "sq ft", "sqft", "bsf"))
    unit_based = "unit" in text or "dwelling" in text
    if (acre and (parcel or square_foot or unit_based)) or (parcel and (square_foot or unit_based)):
        return "unknown"
    if acre:
        return "acre"
    if parcel:
        return "parcel"
    if square_foot:
        return "square_foot"
    if unit_based:
        return "unit"
    return "unknown"


def rate_quantity(value, unit):
    """Accept a redundant unit only when it repeats the declared rate unit."""
    if value is None:
        return "1"
    if isinstance(value, str) and isinstance(unit, str):
        match = re.fullmatch(r"(\d+(?:\.\d+)?)\s+(acre|unit|lot|parcel)s?", value.strip(), re.I)
        if match and re.fullmatch(r"(?:per\s+)?" + match[2] + "s?", unit.strip(), re.I):
            return match[1]
    return value


def inferred_maximum_supported(clauses: list[str], reason: object) -> bool:
    """Require an operative assignment, not just a price or a temporary freeze."""
    if not isinstance(reason, str) or not reason.strip():
        return False
    text = " ".join(" ".join(clauses).lower().split())
    if re.search(r"\b(?:cpi|index(?:ed)?|escalat\w*|temporar\w*|until|through fiscal year|"
                 r"for (?:the )?(?:first|base|initial) (?:fiscal )?year|for fiscal year \d{4}|"
                 r"(?:shall|will|may|must) (?:not )?(?:be )?increase[ds]?|"
                 r"(?:annual|annually) adjust\w*|adjusted annually)\b", text):
        return False
    return (bool(re.search(r"\b(?:maximum|assigned|backup) (?:annual )?(?:special )?tax(?:es)?\b", text))
            and bool(re.search(r"\b(?:shall|will|each fiscal year|every fiscal year|"
                               r"is (?:set|assigned|determined|calculated)|are (?:set|assigned|determined|calculated))\b", text)))


ESCALATION_EXCEPTIONS = {
    "discretionary": "Review the choice or condition governing increases to the maximum.",
    "staged": "Review the successive escalation formulas.",
}


def adjustment_sentences(clauses):
    for clause in clauses:
        yield from re.split(r"(?<=[.;])\s+", " ".join(clause.lower().split()))


def parcel_reset_or_cost(text):
    """Changes to the tax base or prepayment inputs are separate from recurring escalation."""
    return re.search(r"\b(?:land[\s-]+use changes?|changes? in land use|subdivision|"
                     r"prepayments?|(?:public )?facilities (?:requirements?|costs?)|"
                     r"(?:increase[ds]?|adjusted) proportionately until)\b", text)


def independent_adjustment(clauses):
    """A backup trigger or parcel recalculation alone cannot establish discretion."""
    for sentence in adjustment_sentences(clauses):
        if parcel_reset_or_cost(sentence) or re.search(
                r"\b(?:back[\s-]*up|fall[\s-]*back|(?:alternate|alternative|substitute) (?:special )?tax|"
                r"delinquenc\w*|reclassif\w*|cannot be increased)\b", sentence):
            continue
        if re.search(r"\b(?:levy|levied|collect\w*)\b.{0,80}\b(?:up to|until|to reach|proportion\w*)\b|"
                     r"\b(?:actual (?:special )?tax|increase (?:the )?(?:special tax )?levy)\b", sentence):
            continue
        if (re.search(r"\b(?:increas\w*|escalat\w*|adjust\w*|factor)\b", sentence)
                and re.search(r"\b(?:may|discretion\w*|option\w*|if|unless|provided|necessary|"
                              r"up to|not[\s-]+to[\s-]+exceed|determin\w*|subject to|as needed)\b", sentence)):
            return True
    return False


def backup_supported(rate, pages):
    """Check an extraction proposal against this Rate's cited provisions only."""
    quotes = {}
    for anchor in rate["evidence"]:
        field = anchor.get("field_name")
        if field not in ("backup_tax_flag", "backup_trigger", "backup_tax_text"):
            continue
        page = anchor.get("page")
        quote = " ".join(str(anchor.get("quote") or "").lower().split())
        if type(page) is not int or page < 1 or not quote or quote not in pages.get(page, ""):
            return False
        quotes[field] = (quotes.get(field, "") + " " + quote).strip()

    comparison = quotes.get("backup_tax_flag", "")
    if not comparison or re.search(r"\b(?:no back[\s-]*up|not applicable|not apply|not subject to|"
                                   r"not (?:be )?(?:levied|applied|used|assigned)|exempt from)\b", comparison):
        return False
    basis = rate["facts"].get("backup_basis")
    if basis == "named":
        return bool(re.search(r"\bback[\s-]*up\s+(?:annual\s+)?(?:special\s+)?tax(?:es)?\b", comparison)
                    and re.search(r"\b(?:appl\w*|greater|higher|maximum|shall|parcel\w*|property|class\w*)\b", comparison))

    trigger = quotes.get("backup_trigger", "")
    formula = quotes.get("backup_tax_text", "")
    if basis != "inferred" or not trigger or not formula or not str(rate.get("backup_tax_text") or "").strip():
        return False
    # A cap on growth, a levy step, or a change to an aggregate target is
    # insufficient even when the clause says "greater of" or "if".
    if not re.search(r"\b(?:maximum|ceiling)\b", comparison) or not re.search(
            r"\b(?:greater|higher|larger|exceeds?|in lieu of|replac\w*|instead of)\b", comparison):
        return False
    if not re.search(r"\b(?:if|when|upon|unless|event|shortfall|insufficient|falls? below|"
                     r"reduction|failure|change[sd]?|deficien\w*)\b", trigger):
        return False
    if re.search(r"\b(?:consumer price|cpi|escalation factor|prepayment amount|"
                 r"amount of (?:the )?prepayment|up to (?:100\s*%\s*of )?(?:the )?(?:existing )?maximum|"
                 r"shall not exceed|cannot be increased|separate (?:contingent )?(?:special )?tax)\b",
                 formula):
        return False
    # Require the action on the parcel tax itself, not just a reference to
    # special tax revenues somewhere in a debt or prepayment calculation.
    if not re.search(r"\b(?:special tax|base tax|assigned tax|tax rate|parcel maximum|maximum tax)\b"
                     r"(?!\s+(?:revenues?|requirement))", formula):
        return False
    restoration = (re.search(r"\b(?:increas\w*|rais\w*|adjust\w*|recalculat\w*)\b", formula)
                   and re.search(r"\b(?:until|restore\w*|maintain\w*|sufficient|make up|offset\w*)\b", formula)
                   and re.search(r"\b(?:coverage|revenues?|shortfall|deficit|debt service|tax capacity)\b", formula))
    replacement = (re.search(r"\b(?:substitute|replacement|alternate|alternative|in lieu of|instead of)\b",
                             comparison + " " + formula)
                   and re.search(r"\b(?:multipl\w*|product|per (?:acre|parcel|unit|square foot))\b|\$\s*\d", formula))
    return bool(restoration or replacement)


def cited_base_tax(rate, pages):
    """Verify the shared price and the category percentage on their respective pages."""
    prices, factors = set(), set()
    labels = {" ".join((rate.get(field) or "").lower().split()) for field in ("land_use", "class_name")}
    for anchor in rate["evidence"]:
        page = anchor.get("page")
        quote = " ".join((anchor.get("quote") or "").lower().split())
        if type(page) is not int or page < 1 or not quote or quote not in pages.get(page, ""):
            continue
        if anchor.get("field_name") == "max_tax_rate":
            price = re.fullmatch(r"(?:the )?base (?:special )?tax(?: for (?:fiscal year |fy )?\d{4}[-/]\d{2,4})?"
                                 r" (?:is |shall be )?\$\s*([0-9]+(?:\.[0-9]+)?),? per (square foot|acre|parcel|unit|lot)\.?",
                                 quote)
            if price:
                prices.add(price.groups())
        if anchor.get("field_name") == "max_tax_text" and re.search(
                r"\bfactors?\s*\(% of base (?:special )?tax\)", pages[page]):
            factor = re.fullmatch(r"(.+?) (\d+(?:\.\d+)?)\s*%", quote)
            if factor and factor[1] in labels and re.search(r"(?<!\S)" + re.escape(quote), pages[page]):
                factors.add(factor[2])
    if len(prices) == len(factors) == 1:
        return (*prices.pop(), factors.pop())


def apply_base_tax_factor(rate, pages):
    """A percentage of a shared price inherits its denominator, even for unit-labelled classes."""
    formula = re.fullmatch(r"(\d+(?:\.\d+)?)% of (?:annual )?base (?:special )?tax"
                           r"(?: per (square[ _]foot|unit|acre|parcel|lot))?",
                           (rate.get("max_tax_text") or "").strip(), re.I)
    if not formula:
        return True
    base = cited_base_tax(rate, pages)
    if not base:
        return False
    price, unit, percent = base
    if (formula[1] != percent or rate["facts"].get("stated_rate_role") not in (None, "base")
            or rate.get("max_tax_qty") not in (None, "1") or rate.get("max_tax_rate") not in (None, "", price)):
        return False

    allowed = {"", unit}
    if unit == "square foot" and any(re.search(r"\bunit$", (rate.get(key) or "").strip(), re.I)
                                     for key in ("class_name", "land_use")):
        allowed.add("unit")
    declared = (rate.get("max_tax_unit") or "").lower().replace("_", " ").removeprefix("per ")
    if declared not in allowed or (formula[2] or "").lower().replace("_", " ") not in allowed:
        return False

    rate.update(max_tax_rate=price, max_tax_unit=unit, max_tax_qty="1", max_tax_text=f"{percent}% of Base Tax")
    rate["facts"] = dict(rate["facts"], stated_rate_role="base")
    if unit == "square foot":
        rate["pattern"] = dict(rate["pattern"], charge_basis="square_foot")
        if (rate.get("class_description") or "").strip().lower() == "per unit":
            rate["class_description"] = None
    return True


def recover_primary_price(rate, pages):
    """Restore only an independently cited scalar price from a two-term comparison."""
    facts = rate["facts"]
    if (facts.get("stated_rate_role") not in ("assigned", "base")
            or rate.get("max_tax_unit") or rate.get("max_tax_qty_source")
            or rate.get("max_tax_qty") not in (None, "1")):
        return False
    price = " ".join((facts.get("source_rate_text") or "").split())
    backup = " ".join((rate.get("backup_tax_text") or "").split())
    rule = " ".join((rate.get("max_tax_text") or "").split())
    terms = re.fullmatch(r"(?:greater|higher|larger) of (.+?) (?:or|and) (.+)", rule.lower())
    if (not terms or not backup or price.lower() == backup.lower()
            or set(terms.groups()) != {price.lower(), backup.lower()}):
        return False
    scalar = re.fullmatch(r"\$\s*(\d{1,3}(?:,\d{3})+|\d+)(\.\d+)? per "
                          r"(acre|parcel|lot|(?:dwelling |residential )?unit|(?:hotel |motel )?room|"
                          r"(?:sq\.? ft\.?|square foot)(?: of (?:commercial |residential )?floor area)?)",
                          price, re.I)
    if not scalar:
        return False
    for anchor in rate["evidence"]:
        quote = " ".join((anchor.get("quote") or "").lower().split())
        page = anchor.get("page")
        if (anchor.get("field_name") == "max_tax_rate" and type(page) is int and page > 0
                and quote == price.lower() and quote in pages.get(page, "")):
            amount, fraction, unit = scalar.groups()
            unit = re.sub(r"^sq\.? ft\.?", "square foot", unit, flags=re.I)
            rate.update(max_tax_rate=amount.replace(",", "") + (fraction or ""),
                        max_tax_unit=unit, max_tax_qty="1", max_tax_text=None)
            if not facts.get("maximum_rule_text"):
                rate["facts"] = dict(facts, maximum_rule_text=rule)
            return True
    return False


def link_schedules(model: dict, source_ref: str, source_text: str | None = None) -> dict:
    """Flatten containment once. Links are local to this review, never SQL identities."""
    schedules, rates = [], []
    context = dict(source_ref=source_ref, issues=list(model["issues"]), evidence=[],
                   schedule_facts=[], rate_facts=[], rate_pattern_facts=[])
    parts = re.split(r"(?m)^<<<PAGE (\d+)>>>", source_text or "")
    pages = {int(n): " ".join(page.lower().split()) for n, page in zip(parts[1::2], parts[2::2])}

    def evidence(row, table, key):
        for anchor in row.pop("evidence"):
            context["evidence"].append(dict(anchor, table_name=table, record_key=key))

    for index, item in enumerate(model["schedules"], 1):
        key = f"S{index}"
        schedule = dict(item, schedule_key=key, display_order=index)
        children = schedule.pop("rates")
        if not children:
            context["issues"].append(dict(path=f"Schedule {index}", detail="No Rates extracted."))
        anchors = schedule["evidence"]
        clauses = [a["quote"] for a in anchors if a.get("field_name") == "escalation_type_id"
                   and type(a.get("page")) is int and a["page"] > 0
                   and isinstance(a.get("quote"), str) and a["quote"].strip()]
        evidence(schedule, "cfd_schedules", key)
        facts = dict(schedule.pop("facts"))
        exception = facts.get("escalation_exception")
        if exception:
            if not clauses or (exception == "discretionary" and not independent_adjustment(clauses)):
                facts.update(escalation_exception=None, complex_escalation=False)
                # Retain a separately cited fixed rule, but never infer one from a reset.
                rate = str(schedule.get("escalation_rate") or "")
                retain_fixed = (schedule.get("escalation_type_id") == 1
                                and re.fullmatch(r"0?\.\d+", rate)
                                and any(not parcel_reset_or_cost(q) and simple_clause_matches(1, rate, q)
                                        for q in adjustment_sentences(clauses)))
                if not retain_fixed:
                    schedule["escalation_type_id"] = None
                context["issues"].append(dict(path=f"Schedule {index}.escalation_type_id",
                    kind="missing_clause", detail="Check the periodic increase separately from parcel resets, prepayment, backup and levy rules."))
            elif exception == "discretionary" and schedule.get("escalation_type_id") in INDEX_METHODS:
                facts["complex_escalation"] = False
            else:
                facts["complex_escalation"] = True
        context["schedule_facts"].append(dict(facts, schedule_key=key))
        if facts.get("complex_escalation"):
            schedule["escalation_type_id"] = None
        elif schedule.get("escalation_type_id") in (0, 1) and not clauses:
            proposed = schedule["escalation_type_id"]
            schedule["escalation_type_id"] = None
            context["issues"].append(dict(path=f"Schedule {index}.escalation_type_id",
                                          kind="missing_clause",
                                          detail=f"Proposed type {proposed} lacks a cited clause. Check the PDF."))
        elif schedule.get("escalation_type_id") == 0 and facts.get("no_escalation_basis") == "inferred":
            if not inferred_maximum_supported(clauses, facts.get("no_escalation_reason")):
                schedule["escalation_type_id"] = None
                context["issues"].append(dict(path=f"Schedule {index}.escalation_type_id",
                                              kind="missing_rule",
                                              detail="Check the governing maximum and its adjustment provisions."))
        schedules.append(schedule)
        first_rate = len(rates)
        for order, child in enumerate(children, 1):
            rate_key = f"R{len(rates)+1}"
            rate = dict(child, rate_key=rate_key, schedule_key=key, display_order=order)
            if rate.get("backup_tax_flag") is True and not backup_supported(rate, pages):
                rate.update(backup_tax_flag=False, backup_tax_text=None)
                rate["facts"] = dict(rate["facts"], backup_basis=None)
                context["issues"].append(dict(path=f"Rate {rate_key}.backup_tax_flag", kind="backup_review",
                    detail="Backup withheld. Check this rate's applicability, trigger and alternate maximum against the PDF."))
            if rate.get("backup_tax_flag") is False:
                rate["backup_tax_text"] = None
                if rate["facts"].get("backup_basis"):
                    rate["facts"] = dict(rate["facts"], backup_basis=None)
            if (rate.get("backup_tax_flag") and rate.get("max_tax_rate") in (None, "")
                    and not recover_primary_price(rate, pages)):
                context["issues"].append(dict(path=f"Rate {rate_key}.max_tax_rate", kind="primary_rate_review",
                    detail="Check for a separately stated assigned or base price before applying the backup."))
            if not apply_base_tax_factor(rate, pages):
                context["issues"].append(dict(path=f"Rate {rate_key}.max_tax_rate", kind="base_tax_review",
                    detail="Verify the original base price, charge unit and category factor against the PDF."))
            evidence(rate, "cfd_rates", rate_key)
            context["rate_facts"].append(dict(rate.pop("facts"), rate_key=rate_key))
            context["rate_pattern_facts"].append(dict(rate.pop("pattern"), rate_key=rate_key))
            rates.append(rate)
        linked = rates[first_rate:]
        schedule["backup_tax_flag"] = any(r.get("backup_tax_flag") is True for r in linked)
        if not linked or not all(r.get("backup_tax_flag") is True for r in linked):
            schedule.update(backup_tax_type_id=None, backup_tax_type_text=None)
        elif schedule.get("backup_tax_type_text"):
            for rate in linked:
                if not rate.get("backup_tax_text"):
                    rate["backup_tax_text"] = schedule["backup_tax_type_text"]
    return dict(cfd_schedules=schedules, cfd_rates=rates, review_context=context)


PURPOSES = {0: "Unknown", 1: "Facilities", 2: "Services", 3: "Maintenance", 4: "Environment"}


def identify_patterns(review: dict, context: dict, catalog: dict) -> dict:
    """Group by Schedule and source pattern independently of escalation."""
    rates = review["cfd_rates"]
    purposes = {s["schedule_key"]: PURPOSES.get(s.get("rate_type_id"), "Unknown")
                for s in review["cfd_schedules"]}
    offered = context.get("rate_pattern_facts")
    offered = offered if isinstance(offered, list) else []
    by_rate: dict[str, list[dict[str, object]]] = {}
    for fact in offered:
        if isinstance(fact, dict) and isinstance(fact.get("rate_key"), str):
            by_rate.setdefault(fact["rate_key"], []).append(fact)
    groups = {}
    problems: list[str] = []
    for number, rate in enumerate(rates, 1):
        key = rate["rate_key"]
        start = len(problems)
        facts = by_rate.get(key, [])
        if len(facts) != 1:
            problems.append(f"Rate {number} needs exactly one pattern fact.")
        fact = facts[0] if len(facts) == 1 else {}
        raw_selectors = fact.get("selectors")
        if not isinstance(raw_selectors, list) or any(
                not isinstance(value, str) or value not in PATTERN_SELECTORS
                for value in raw_selectors):
            problems.append(f"Rate {number} has missing or invalid selectors.")
            selectors = ()
        else:
            selectors = tuple(sorted(set(raw_selectors)))
        if "other" in selectors:
            problems.append(f"Rate {number} has a selector outside the current vocabulary.")
        if (rate.get("min_sqft") is not None or rate.get("max_sqft") is not None) and \
                "building_square_footage" not in selectors:
            problems.append(f"Rate {number} has a BSF band missing from its selectors.")
        basis = fact.get("charge_basis")
        if not isinstance(basis, str) or basis not in PATTERN_BASES:
            basis = "unknown"
        extracted_basis = rate_charge_basis(rate.get("max_tax_unit"))
        if basis in {"unknown", "other"} or extracted_basis == "unknown":
            problems.append(f"Rate {number} has an unresolved charge basis.")
        elif basis != extracted_basis:
            problems.append(f"Rate {number} pattern charge basis conflicts with max_tax_unit.")
        if not isinstance(fact.get("page"), int) or not isinstance(fact.get("quote"), str) \
                or not fact["quote"].strip():
            problems.append(f"Rate {number} needs a source page and pattern quote.")
        groups.setdefault((rate["schedule_key"], selectors, basis), []).append((key, len(problems) == start))
    extra = set(by_rate) - {rate["rate_key"] for rate in rates}
    if extra:
        problems.append("Pattern facts refer to unknown Rates: " + ", ".join(sorted(extra)) + ".")
    components = []
    lookup = {entry["code"]: entry for entry in catalog["types"]}
    for (schedule, selectors, basis), members in sorted(groups.items()):
        valid = all(ok for _, ok in members)
        code = component_calculation_type(catalog, purposes[schedule], selectors, basis) if valid else None
        if valid and not code:
            problems.append("A Rate pattern has no matching Calculation Type.")
        components.append(dict(schedule_key=schedule, selectors=list(selectors), charge_basis=basis,
                               rate_keys=[key for key, _ in members], valid=valid,
                               calculation_type_code=code,
                               calculation_type_description=lookup[code]["description"] if code else None))
    return dict(status="needs_review" if problems else "identified", components=components,
                reason=" ".join(problems) or "All Rate patterns have catalog candidates.")


def integer(value: object, where: str) -> int | None:
    if value is None:
        return None
    if type(value) is not int:
        raise ValueError(f"{where} must be an integer or null")
    return value


def decimal(value: object, where: str, scale: int = 8) -> str | None:
    if value is None:
        return None
    try:
        result = Decimal(str(value))
    except InvalidOperation as exc:
        raise ValueError(f"{where} must be decimal or null") from exc
    if not result.is_finite():
        raise ValueError(f"{where} exceeds decimal precision")
    # A model may write 11830.00000000 for an exact integer amount. SQL scale
    # limits meaningful digits, not harmless trailing zeroes in source text.
    exact = result.normalize()
    if -exact.as_tuple().exponent > scale:
        raise ValueError(f"{where} exceeds decimal precision")
    integer_digits = max(len(exact.as_tuple().digits) + exact.as_tuple().exponent, 0)
    if integer_digits > 19 - scale:
        raise ValueError(f"{where} exceeds decimal(19,{scale})")
    return format(exact, "f")


def boolean(value: object, where: str) -> bool:
    if type(value) is not bool:
        raise ValueError(f"{where} must be true or false")
    return value


INDEX_METHODS = ESCALATION_TYPES - {0, 1, 5}
MONTHS = "January February March April May June July August September October November December".split()
PERIOD_NAMES = {name.lower(): f"M{i:02}" for i, name in enumerate(MONTHS, 1)}
PERIOD_NAMES.update({name[:3].lower(): f"M{i:02}" for i, name in enumerate(MONTHS, 1)})
PERIOD_NAMES["sept"] = "M09"
for number, ordinal in enumerate(("first", "second", "third", "fourth"), 1):
    for word in (ordinal, ("1st", "2nd", "3rd", "4th")[number - 1]):
        PERIOD_NAMES[f"{word} quarter"] = f"Q{number:02}"
        if number <= 2:
            PERIOD_NAMES[f"{word} half"] = f"S{number:02}"
ANNUAL_CODES = {"M13", "Q05", "S03"}
PERIOD_CODES = set(PERIOD_NAMES.values()) | ANNUAL_CODES
PERIOD_TOKEN = re.compile(r"\b(?:" + "|".join([*PERIOD_NAMES, *sorted(PERIOD_CODES)]) + r"|Q[1-4])\b", re.I)


def bls_period(value):
    """Canonicalize a complete observation label, never a substring of a formula."""
    if not isinstance(value, str):
        return None
    label = " ".join(value.split()).lower().removesuffix(".")
    if re.fullmatch(r"[mqs][1-9]", label):
        label = label[0] + "0" + label[1]
    return label.upper() if label.upper() in PERIOD_CODES else PERIOD_NAMES.get(label)


def period_evidence(context, key, pages):
    quotes = []
    for anchor in context["evidence"]:
        if not isinstance(anchor, dict) or anchor.get("table_name") != "cfd_schedules":
            continue
        if anchor.get("record_key") != key or anchor.get("field_name") != "escalation_index_period":
            continue
        page = anchor.get("page")
        quote = " ".join(str(anchor.get("quote") or "").split())
        if type(page) is not int or page <= 0 or not quote:
            return ""
        if pages is not None and quote not in pages.get(str(page), ""):
            return ""
        quotes.append(quote)
    return " ".join(quotes)


def observation_codes(evidence):
    # Remove effective dates before comparing periods. A July 1 adjustment can use December CPI.
    text = re.sub(r"\b(?:" + "|".join(MONTHS) + r")\s+\d{1,2}(?:st|nd|rd|th)?\b",
                  "", evidence, flags=re.I)
    text = re.sub(r"\b(?:published|released|issued) (?:in|on|during) (?:the month of )?\w+",
                  "", text, flags=re.I)
    text = re.sub(r"\bmay (?=be|increase|not|decrease|apply|adjust|change)\b", "", text, flags=re.I)
    text = re.sub(r"\b(calendar|cal\.)\s+(quarter|half)\b", r"\2", text, flags=re.I)
    return {bls_period(token) for token in PERIOD_TOKEN.findall(text)}


def check_index_periods(review, rows, source_text, *, model_output):
    """Validate model observations against their own Schedule, allowing explicit reviewer edits."""
    context = review["review_context"]
    pages = None
    if source_text is not None:
        parts = re.split(r"(?m)^<<<PAGE (\d+)>>>", source_text)
        pages = {key: " ".join(text.split()) for key, text in zip(parts[1::2], parts[2::2])}
    issues = []
    field = "escalation_index_period"
    for i, (source, row) in enumerate(zip(review["cfd_schedules"], rows["cfd_schedules"]), 1):
        value = row[field]
        code = bls_period(value)
        kind = row["escalation_type_id"]
        series = str(row["escalation_series_id"] or "").strip().upper()
        reason = None
        evidence = ""
        if kind in INDEX_METHODS and (model_output or source_text is not None):
            evidence = period_evidence(context, source["schedule_key"], pages)
            # Recover only a directly cited observation, never a month elsewhere in the RMA.
            if value is None and kind != 40:
                direct = re.fullmatch(
                    r"(?:the )?(?:(\w+) (?:CPI|consumer price index|construction cost index)|"
                    r"(?:CPI|consumer price index|construction cost index) for (?:the month of )?(\w+))",
                    evidence.rstrip("."), re.I)
                if direct:
                    code = bls_period(direct[1] or direct[2])
        if kind not in INDEX_METHODS:
            if value is None and not (kind is None and series):
                continue
            reason = "No single index-based escalation method was established."
        elif value is None and not code:
            reason = "The index rule has no confirmed observation period. Check the definition and any timing conditions."
        elif not code:
            reason = "The value is not a supported BLS period."
        elif re.match(r"^(CU|CW|SU)[US]S", series) and not code.startswith("S"):
            reason = "The CPI series uses semiannual observations."
        elif re.match(r"^(CU|CW|SU)[US]R", series) and not code.startswith("M"):
            reason = "The regular CPI series requires a monthly or annual M code."
        elif model_output or source_text is not None:
            observed = observation_codes(evidence)
            if not evidence:
                reason = "Missing or unmatched page citation for the index observation."
            elif re.search(r"\b(latest available|most recent(?:ly published)?|rolling average|"
                           r"(?:12|twelve)[ -]month average|average (?:of|for) (?:the )?(?:preceding |last )?"
                           r"(?:12|twelve) months)\b", evidence, re.I):
                reason = "The cited observation depends on availability or a rolling window."
            elif code in ANNUAL_CODES:
                annual = re.search(
                    r"\b(annual average|calendar[ -]year average|average (?:for|over) the calendar year)\b",
                    evidence, re.I)
                if observed - {code} or (code not in observed and not annual):
                    reason = "The citation does not establish a single annual average."
                elif code not in observed and not re.match(r"^(CU|CW|SU)[US][RS]", series):
                    frequency = {"M13": "monthly", "S03": "semiannual", "Q05": "quarterly"}[code]
                    if not re.search(rf"\b{frequency}\b", evidence.replace("semi-annual", "semiannual"), re.I):
                        reason = "The series frequency for the annual average is unclear."
            elif observed != {code} or re.search(r"\b(?:fiscal quarter|annual average)\b", evidence, re.I):
                reason = "The citation does not identify a single matching observation period."
        if reason:
            code = None
            detail = f"{reason} Proposed value: {value!s}." if value is not None else reason
            issues.append(dict(kind="index_period_review", path=f"Schedule {i}.{field}", detail=detail))
        # Never let a rejected proposal become an accepted code on revalidation.
        source[field] = row[field] = code
    return issues


# Only recover explicit instructions to divide a previously established parcel
# maximum. A district levy, a list of APNs or an ordinary unit price is insufficient.
PARCEL_SHARE = re.compile(
    r"calculate the percentage of the taxable successor parcel['’]s "
    r"(?:square footage|acreage) to the total (?:square footage|acreage) "
    r"for all taxable successor parcels.{0,120}?multiply this percentage by the "
    r"maximum (?:annual )?special tax assigned to the previous (?:original|parent) parcel", re.I)
PARCEL_DIVISION = re.compile(
    r"maximum (?:annual )?special tax (?:assigned to|of|for) the (?:original|parent) parcel "
    r"(?:shall be|will be|is) divided (?:equally )?(?:by|among) (?:the )?(?:total )?(?:number of )?"
    r"(?:taxable |residential |dwelling )*(?P<basis>units|acres)\b", re.I)


def allocation_scope(review, source_text):
    """Classify the whole RMA by its individual Rates, including mixed Schedules."""
    context = review["review_context"]
    rates = review["cfd_rates"]
    facts = {f["rate_key"]: f for f in context.get("rate_facts") or []
             if isinstance(f, dict) and isinstance(f.get("rate_key"), str)}
    parts = re.split(r"(?m)^<<<PAGE (\d+)>>>", source_text or "")
    pages = {int(n): " ".join(page.split()) for n, page in zip(parts[1::2], parts[2::2])}
    supported = set()
    for anchor in context["evidence"]:
        if not isinstance(anchor, dict) or anchor.get("table_name") != "cfd_rates" or (
                anchor.get("field_name") != "allocation_required" or not isinstance(anchor.get("record_key"), str)):
            continue
        quote = " ".join(str(anchor.get("quote") or "").split())
        page = anchor.get("page")
        if type(page) is int and page > 0 and quote and (source_text is None or quote in pages.get(page, "")):
            supported.add(anchor["record_key"])

    # A document-wide clause cannot establish which of several Rates it governs.
    if len(rates) == 1 and len(review["cfd_schedules"]) == 1 and rate_charge_basis(rates[0].get("max_tax_unit")) == "parcel":
        key = rates[0]["rate_key"]
        if key in facts and key not in supported:
            for page, text in pages.items():
                match = PARCEL_SHARE.search(text) or PARCEL_DIVISION.search(text)
                if match:
                    facts[key]["allocation_required"] = True
                    supported.add(key)
                    context["evidence"].append(dict(table_name="cfd_rates", record_key=key,
                        field_name="allocation_required", page=page, quote=match[0]))
                    break

    decisions = set()
    for rate in rates:
        key = rate["rate_key"]
        fact = facts.get(key, {})
        value = fact.get("allocation_required")
        if value is True and key not in supported:
            value = fact["allocation_required"] = None
        decisions.add(value if type(value) is bool else None)
    if True in decisions and False in decisions:
        return "some"
    if None in decisions:
        return None
    return "all" if True in decisions else "none"


def sql_land_use(use: str) -> str | None:
    """Keep complete words where possible, including room for the ellipsis."""
    label = " ".join(use.split())
    limit = LENGTHS["land_use"]
    if len(label) <= limit:
        return label or None
    prefix = label[:limit - 3]
    if label[len(prefix)] != " " and " " in prefix:
        prefix = prefix.rsplit(" ", 1)[0]
    return prefix.rstrip() + "..."


def validate_text(row: dict[str, object], where: str) -> None:
    for field, length in LENGTHS.items():
        value = row.get(field)
        # Index periods receive separate code and evidence checks. Long labels fit only at INSERT time.
        if field == "escalation_index_period" and type(value) in (str, int, float, bool):
            continue
        if value is not None and (not isinstance(value, str) or
                                  (field != "land_use" and len(value) > length)):
            raise ValueError(f"{where}.{field} must be text of at most {length} characters")
    for field in DATES:
        value = row.get(field)
        if value is not None:
            if not isinstance(value, str):
                raise ValueError(f"{where}.{field} must be an ISO date")
            try:
                date.fromisoformat(value)
            except ValueError as exc:
                raise ValueError(f"{where}.{field} must be an ISO date") from exc


def sql(value: object) -> str:
    if value is None:
        return "NULL"
    if isinstance(value, bool):
        return "1" if value else "0"
    if isinstance(value, (int, Decimal)):
        return str(value)
    if isinstance(value, str):
        return "N'" + value.replace("'", "''") + "'"
    raise ValueError(f"Unsupported SQL value {type(value).__name__}")


def insert(table: str, row: dict[str, object], schedule_var: str | None = None) -> str:
    columns = [name for name in FIELDS[table] if name not in SERVER and (name != "cfd_schedule_id" or schedule_var)]
    columns += ["created_by", "created_date", "modified_by", "modified_date"]
    values = [schedule_var if name == "cfd_schedule_id" else "@actor_party_id"
              if name in {"created_by", "modified_by"} else sql(row[name]) for name in columns]
    values = ["SYSDATETIME()" if name in {"created_date", "modified_date"} else value
              for name, value in zip(columns, values)]
    return (f"INSERT INTO [dbo].[{table}] (" + ", ".join(f"[{name}]" for name in columns)
            + ") VALUES (" + ", ".join(values) + ");")


def sqft_bound(value, *, lower: bool):
    """Convert one comparison to an inclusive whole-square-foot endpoint."""
    if value is None or type(value) is int:
        return value
    if not isinstance(value, str):
        raise ValueError("Square-footage bounds must be whole numbers or comparisons.")
    value = value.strip().replace("≤", "<=").replace("≥", ">=").replace("=<", "<=").replace("=>", ">=")
    if not lower and value.casefold() == "unlimited":
        return MAX_SQFT
    match = re.fullmatch(r"(>=?|<=?)?\s*(\d+|\d{1,3}(?:,\d{3})+)\s*(>=?|<=?)?", value)
    if not match or (match[1] and match[3]):
        raise ValueError(f"Invalid square-footage bound: {value}")
    number = int(match[2].replace(",", ""))
    # A trailing comparison places the number on the left, e.g. 1500 < area.
    operator = match[1] or {"<": ">", ">": "<", "<=": ">=", ">=": "<=", None: None}[match[3]]
    if operator and operator[0] != (">" if lower else "<"):
        raise ValueError(f"Wrong comparison direction for square-footage bound: {value}")
    return number + {">": 1, "<": -1}.get(operator, 0)


def merge_saved_land_use(rates, context):
    """Accept older two-column reviews without exporting the retired column."""
    facts = {f.get("rate_key"): f for f in context.get("rate_facts") or []
             if isinstance(f, dict) and isinstance(f.get("rate_key"), str)}
    for rate in rates:
        if not isinstance(rate, dict) or "class_land_use" not in rate:
            continue
        label = rate.pop("class_land_use")
        if label is None:
            continue
        key = rate.get("rate_key")
        if not isinstance(label, str):
            raise ValueError(f"{key}.class_land_use must be text")
        if not label.strip() or not isinstance(key, str):
            continue
        fact = facts.get(key)
        if fact is None:
            fact = dict(rate_key=key)
            context.setdefault("rate_facts", []).append(fact)
        # The old field alone was sufficient to establish an unnumbered class.
        fact["land_use_defines_class"] = True
        if rate.get("land_use") and rate["land_use"] != label:
            fact["previous_land_use"] = rate["land_use"]
        rate["land_use"] = label
    for anchor in context["evidence"]:
        if isinstance(anchor, dict) and anchor.get("field_name") == "class_land_use":
            anchor["field_name"] = "land_use"


def normalize_review(review: object) -> tuple[dict[str, list[dict[str, object]]], dict[str, object]]:
    if not isinstance(review, dict):
        raise ValueError("Review must be an object")
    if set(review) != {"cfd_schedules", "cfd_rates", "review_context"}:
        raise ValueError("Review must contain only cfd_schedules, cfd_rates, and review_context")
    context = review["review_context"]
    if not isinstance(context, dict) or not isinstance(context.get("source_ref"), str):
        raise ValueError("review_context.source_ref is required")
    if not isinstance(context.get("evidence"), list) or not isinstance(context.get("issues"), list):
        raise ValueError("review_context.evidence and issues must be arrays")
    schedules = review["cfd_schedules"]
    rates = review["cfd_rates"]
    if not isinstance(schedules, list) or not isinstance(rates, list) or not schedules or not rates:
        raise ValueError("At least one schedule and one rate are required")
    merge_saved_land_use(rates, context)
    rows: dict[str, list[dict[str, object]]] = {"cfd_schedules": [], "cfd_rates": []}
    schedule_facts = context.get("schedule_facts") or []
    exceptions = {f["schedule_key"]: f["escalation_exception"] for f in schedule_facts
                  if isinstance(f, dict) and isinstance(f.get("schedule_key"), str)
                  and f.get("escalation_exception") is not None}
    districtwide_keys = {fact.get("schedule_key") for fact in schedule_facts
                         if isinstance(fact, dict) and isinstance(fact.get("schedule_key"), str)
                         and isinstance(fact.get("area_scope"), str)
                         and fact["area_scope"].strip().casefold() in DISTRICTWIDE_LABELS}
    keys: dict[str, tuple[int, dict[str, object]]] = {}
    for index, source in enumerate(schedules):
        if not isinstance(source, dict):
            raise ValueError(f"Schedule {index + 1} must be an object")
        key = source.get("schedule_key")
        if not isinstance(key, str) or not key or key in keys:
            raise ValueError(f"Schedule {index + 1} has a missing or duplicate schedule_key")
        if set(source) - (set(SCHEDULE) - SERVER) - {"schedule_key"}:
            raise ValueError(f"Schedule {key} has unsupported fields")
        row = {field: source.get(field) for field in SCHEDULE}
        row["cfd_schedule_id"] = -index - 1
        area = row["cfd_area"]
        if isinstance(area, str) and area.strip().casefold() in DISTRICTWIDE_LABELS:
            row["cfd_area"] = "districtwide"
        elif area is None and key in districtwide_keys:
            row["cfd_area"] = "districtwide"
        row["display_order"] = integer(row["display_order"], f"{key}.display_order") or index + 1
        row["rate_type_id"] = integer(row["rate_type_id"], f"{key}.rate_type_id")
        if row["rate_type_id"] is None:
            row["rate_type_id"] = 0
        if row["rate_type_id"] not in range(5):
            raise ValueError(f"{key}.rate_type_id must be 0–4")
        kind = integer(row["escalation_type_id"], f"{key}.escalation_type_id")
        if kind is not None and kind not in ESCALATION_TYPES:
            raise ValueError(f"{key}.escalation_type_id is not in type.escalation")
        if key in exceptions:
            exception = exceptions[key]
            if exception == "class_specific":
                raise ValueError(f"{key} must be split into separate Schedules by governing escalation rule")
            if not isinstance(exception, str) or exception not in ESCALATION_EXCEPTIONS:
                raise ValueError(f"{key} has an unknown escalation_exception")
            if kind is not None and not (exception == "discretionary" and kind in INDEX_METHODS):
                raise ValueError(f"{key} has conflicting escalation_type_id and escalation_exception")
        row["backup_tax_flag"] = False
        row["is_verified"] = False
        for field in INTEGER - {"rate_type_id", "display_order"}:
            if field in row:
                row[field] = integer(row[field], f"{key}.{field}")
        for field in DECIMAL:
            if field in row:
                row[field] = decimal(row[field], f"{key}.{field}", SCALES.get(field, 8))
        validate_text(row, key)
        keys[key] = (index, row)
        rows["cfd_schedules"].append(row)
    seen_rates: set[str] = set()
    for index, source in enumerate(rates):
        if not isinstance(source, dict):
            raise ValueError(f"Rate {index + 1} must be an object")
        key = source.get("rate_key")
        parent_key = source.get("schedule_key")
        if not isinstance(key, str) or not key or key in seen_rates:
            raise ValueError(f"Rate {index + 1} has a missing or duplicate rate_key")
        seen_rates.add(key)
        if parent_key not in keys:
            raise ValueError(f"Rate {key} references an unknown schedule")
        if set(source) - (set(RATE) - SERVER) - {"rate_key", "schedule_key"}:
            raise ValueError(f"Rate {key} has unsupported fields")
        _, parent = keys[parent_key]
        # Ignore incoming IDs, including those in older saved reviews.
        source.pop("class_id", None)
        row = {field: source.get(field) for field in RATE}
        row["cfd_rate_id"] = -index - 1
        row["cfd_schedule_id"] = parent["cfd_schedule_id"]
        row["debt_id"] = parent["debt_id"]
        row["display_order"] = integer(row["display_order"], f"{key}.display_order") or index + 1
        if source.get("initial_roll_year") not in (None, parent["initial_roll_year"]):
            raise ValueError(f"Rate {key} base year differs from its Schedule")
        row["initial_roll_year"] = parent["initial_roll_year"]
        for field in ("min_sqft", "max_sqft"):
            try:
                row[field] = sqft_bound(row[field], lower=field == "min_sqft")
            except ValueError as exc:
                raise ValueError(f"{key}.{field} — {exc}") from exc
        if row["max_sqft"] is not None and row["min_sqft"] is None:
            row["min_sqft"] = 0
        if row["min_sqft"] is not None and row["max_sqft"] is None:
            row["max_sqft"] = MAX_SQFT
        row["max_tax_qty"] = rate_quantity(row["max_tax_qty"], row["max_tax_unit"])
        row["nost_type_id"] = row["nost_type_id"] if row["nost_type_id"] is not None else 1
        row["backup_tax_flag"] = boolean(row["backup_tax_flag"], f"{key}.backup_tax_flag")
        parent["backup_tax_flag"] |= row["backup_tax_flag"]
        row["is_verified"] = False
        for field in INTEGER - {"display_order"}:
            if field in row:
                row[field] = integer(row[field], f"{key}.{field}")
        for field in ("min_sqft", "max_sqft"):
            if row[field] is not None and not 0 <= row[field] <= MAX_SQFT:
                raise ValueError(f"Rate {key}.{field} must fit a nonnegative SQL int")
        for field in DECIMAL:
            if field in row:
                row[field] = decimal(row[field], f"{key}.{field}", SCALES.get(field, 8))
        validate_text(row, key)
        if row["min_sqft"] is not None and row["max_sqft"] < row["min_sqft"]:
            raise ValueError(f"Rate {key} has an inverted square-foot band")
        # The editable review holds inclusive endpoints. Keep the SQL sentinel out of the UI.
        source["min_sqft"] = row["min_sqft"]
        source["max_sqft"] = "unlimited" if row["max_sqft"] == MAX_SQFT else row["max_sqft"]
        rows["cfd_rates"].append(row)
    manual_flags = {f.get("schedule_key") for f in schedule_facts
                    if isinstance(f, dict) and f.get("manual_backup_tax_flag") is True
                    and isinstance(f.get("schedule_key"), str)}
    for schedule, row in zip(schedules, rows["cfd_schedules"]):
        key = schedule["schedule_key"]
        if key in manual_flags:
            row["backup_tax_flag"] = boolean(schedule.get("backup_tax_flag"), f"{key}.backup_tax_flag")
        else:
            schedule["backup_tax_flag"] = row["backup_tax_flag"]
    assign_class_ids(rates, rows["cfd_rates"], context)
    return rows, context


def assign_class_ids(sources: list[dict], rates: list[dict], context: dict) -> None:
    """Number distinct class definitions in first-appearance order within each Schedule."""
    def text(value):
        return " ".join((value or "").casefold().split())

    selected_by_use = {
        fact["rate_key"] for fact in context.get("rate_pattern_facts") or []
        if isinstance(fact, dict) and isinstance(fact.get("rate_key"), str)
        and isinstance(fact.get("selectors"), list)
        and any(selector in ("land_use", "tax_class") for selector in fact["selectors"])
    }
    selected_by_use.update(
        f["rate_key"] for f in context.get("rate_facts") or []
        if isinstance(f, dict) and isinstance(f.get("rate_key"), str) and f.get("land_use_defines_class") is True)
    by_schedule = {}
    for source, rate in zip(sources, rates):
        name = text(rate["class_name"])
        use = text(rate["land_use"])
        criteria = text(rate["class_description"])
        low, high = rate["min_sqft"], rate["max_sqft"]
        class_id = None
        if name or criteria or low is not None or (use and source["rate_key"] in selected_by_use):
            labels = tuple(sorted({name, use} - {""}))
            definition = (labels, criteria, low, high)
            classes = by_schedule.setdefault(rate["cfd_schedule_id"], {})
            class_id = classes.setdefault(definition, str(len(classes) + 1))
        source["class_id"] = rate["class_id"] = class_id


def classify_review(review: dict[str, object], context: dict[str, object],
                    variant: dict[str, object], catalog: dict[str, object]
                    ) -> tuple[dict[str, object], list[dict[str, object]]]:
    """Check catalog suggestions without changing SQL rows or blocking extraction."""
    lookup = {entry["code"]: entry for entry in catalog["types"]}
    if set(lookup) != {str(code) for code in range(1, 30)}:
        raise ValueError("Calculation Type catalog must contain codes 1–29")
    schedules = {str(row["schedule_key"]): row for row in review["cfd_schedules"]}
    rates = review["cfd_rates"]
    rate_schedule = {rate["rate_key"]: rate["schedule_key"] for rate in rates}

    def has_bsf(key: str) -> bool:
        return any(rate.get("schedule_key") == key and (
            rate.get("min_sqft") is not None or rate.get("max_sqft") is not None or
            any(term in str(rate.get("max_tax_unit") or "").lower()
                for term in ("square foot", "square feet", "sq ft", "sqft", "bsf")))
            for rate in rates)

    def charge_bases(key: str) -> set[str]:
        units = (str(rate.get("max_tax_unit") or "").lower() for rate in rates
                 if rate.get("schedule_key") == key)
        bases = set()
        for unit in units:
            if "acre" in unit:
                bases.add("acre")
            elif "parcel" in unit:
                bases.add("parcel")
            elif "unit" in unit or "dwelling" in unit:
                bases.add("unit")
            elif any(term in unit for term in ("square foot", "square feet", "sq ft", "sqft", "bsf")):
                bases.add("square foot")
        return bases
    offered = context.get("calculation_type_matches", [])
    if not isinstance(offered, list):
        offered = []
    by_schedule: dict[str, list[dict[str, object]]] = {key: [] for key in schedules}
    document_matches: list[dict[str, object]] = []
    for match in offered:
        if not isinstance(match, dict):
            continue
        keys = match.get("schedule_keys")
        if not isinstance(keys, list) or not all(isinstance(key, str) for key in keys):
            continue
        if match.get("scope") == "schedule" and len(keys) == 1 and keys[0] in by_schedule:
            by_schedule[keys[0]].append(match)
        elif match.get("scope") == "document":
            document_matches.append(match)
    summaries: list[dict[str, object]] = []
    purposes = {1: "Facilities", 2: "Services", 3: "Maintenance"}
    for key, schedule in schedules.items():
        offered_for_schedule = by_schedule[key]
        match = offered_for_schedule[0] if len(offered_for_schedule) == 1 else {}
        if not offered_for_schedule:
            parts = [c for c in variant["components"] if c["schedule_key"] == key]
            if len(parts) == 1 and parts[0]["calculation_type_code"]:
                match = dict(code=parts[0]["calculation_type_code"],
                             reason="Unique catalog match from the extracted selectors and charge basis.")
            elif parts:
                match = dict(reason="Review the individual Rate patterns for this Schedule.")
        code_value = match.get("code")
        code = str(code_value) if code_value is not None else None
        reason = match.get("reason") if isinstance(match.get("reason"), str) else "No clear catalog match returned."
        page = match.get("page") if type(match.get("page")) is int else None
        quote = match.get("quote") if isinstance(match.get("quote"), str) else None
        problem = None
        needs_review = None
        if len(offered_for_schedule) > 1:
            problem = "Multiple conflicting suggestions were returned for this Schedule."
        elif code is not None and (code not in lookup or code == "29"):
            problem = "This code is not a single-Schedule Calculation Type."
        elif code is not None and purposes.get(schedule.get("rate_type_id")) != lookup[code]["cfd_type"]:
            problem = "The catalog purpose conflicts with the Schedule purpose."
        elif code is not None:
            description = lookup[code]["description"]
            area = str(schedule.get("cfd_area") or "").lower()
            bases = charge_bases(key)
            if ("BSF" in description or "Floor Area" in description) and \
                    bases - {"unit", "square foot"}:
                problem = "A BSF Calculation Type does not describe this Schedule's other charge bases."
            elif ("BSF" in description or "Floor Area" in description) and not has_bsf(key):
                needs_review = "No building-square-foot selector or charge basis was extracted for this Schedule."
            elif "Planning Area" in description and not ("planning area" in area or "p.a." in area):
                needs_review = "No Planning Area designation was extracted for this Schedule."
            elif "Zone" in description and "zone" not in area:
                needs_review = "No Zone designation was extracted for this Schedule."
            if code in EXPECTED_BASIS:
                expected = EXPECTED_BASIS[code]
                if bases and bases != {expected}:
                    problem = f"Extracted charge basis conflicts with per-{expected} Calculation Type."
                elif not bases:
                    needs_review = f"No per-{expected} charge basis was extracted for this Schedule."
            component_codes = [component["calculation_type_code"]
                               for component in variant["components"]
                               if any(rate_schedule[rate_key] == key
                                      for rate_key in component["rate_keys"])]
            if component_codes and all(component_codes) and set(component_codes) != {code}:
                problem = "The suggested code conflicts with this Schedule's rate patterns."
            elif component_codes and not all(component_codes) and context.get("rate_pattern_facts") and not problem:
                needs_review = "One or more Rate patterns have no catalog match."
        if problem:
            reason = f"{problem} {reason}"
            code = None
            page = None
            quote = None
        elif needs_review:
            reason = f"{needs_review} {reason}"
        summaries.append({"scope": "schedule", "schedule_keys": [key], "code": code,
                          "description": lookup[code]["description"] if code else None,
                          "status": "conflict" if problem else "needs_review" if needs_review
                                    else "supported" if code else "unclassified",
                          "reason": reason, "page": page, "quote": quote})
    for match in document_matches:
        keys = match.get("schedule_keys", [])
        code = "29" if str(match.get("code")) == "29" else None
        problem = None
        needs_review = None
        if code is None or len(keys) != 2 or len(set(keys)) != 2 or any(key not in schedules for key in keys):
            problem = "Type 29 requires two known, distinct Schedules."
        elif {schedules[key].get("rate_type_id") for key in keys} != {1, 2}:
            problem = "Type 29 requires one Facilities and one Services Schedule."
        else:
            facilities_key = next(key for key in keys if schedules[key].get("rate_type_id") == 1)
            services_key = next(key for key in keys if schedules[key].get("rate_type_id") == 2)
            if not has_bsf(facilities_key):
                needs_review = "No Facilities building-square-foot basis was extracted."
            bases = charge_bases(services_key)
            if bases and bases != {"unit"}:
                problem = "Services charge basis conflicts with Type 29's per-unit pattern."
            elif not bases:
                needs_review = "No Services per-unit charge basis was extracted."
        reason = match.get("reason") if isinstance(match.get("reason"), str) else ""
        if problem:
            reason = f"{problem} {reason}"
            code = None
        elif needs_review:
            reason = f"{needs_review} {reason}"
        summaries.append({"scope": "document", "schedule_keys": keys, "code": code,
                          "description": lookup["29"]["description"] if code else None,
                          "status": "conflict" if problem else "needs_review" if needs_review else "supported",
                          "reason": reason,
                          "page": match.get("page") if type(match.get("page")) is int else None,
                          "quote": match.get("quote") if isinstance(match.get("quote"), str) else None})
    context["calculation_type_matches"] = summaries
    return catalog, summaries


def simple_clause_matches(kind: int, rate: str | None, clause: str) -> bool:
    text = " ".join(clause.lower().split())
    if not re.search(r"\b(?:maximum (?:special )?tax|assigned special tax|special tax)\b", text):
        return False
    if re.search(r"\b(?:index|cpi|enr|cci|greater|lesser|minimum|cap|floor|may|unless|"
                 r"except|up to|not exceed|at least|more than|backup|alternate|plus|or|if|capped|(?<!not )subject to|"
                 r"until|provided that|actual|levied|debt service|bond|only|however)\b", text):
        return False
    numbers = re.findall(r"(?<![\d.])(\d+(?:\.\d+)?)\s*(?:%|percent\b)", text)
    if kind == 0:
        if re.search(r"\b(?:first|during|through|before|after|temporarily|fiscal year \d{4})\b", text):
            return False
        return not numbers and "%" not in text and bool(re.search(
            r"\b(?:shall|will|does) not (?:be )?(?:increased?|escalated?|adjusted|change)\b|"
            r"\b(?:shall|will) remain (?:fixed|constant|unchanged)\b|"
            r"\b(?:is|shall be) (?:not subject to escalation|fixed for the (?:entire )?term)\b", text))
    return (len(numbers) == 1 and Decimal(numbers[0]) == Decimal(rate) * 100
            and bool(re.search(r"\b(?:annually|annual|each (?:fiscal )?year|every (?:fiscal )?year|each july)\b", text))
            and bool(re.search(r"\b(?:(?:shall|will|must) increase|(?:be|is|are) increased)\b", text))
            and not re.search(r"\b(?:no|not|maximum of|limited to)\b", text))


def escalation_profile(review, rows, source_text):
    """Check the proposed method and its cited pages for every Schedule."""
    schedules = rows["cfd_schedules"]
    kinds = {s["escalation_type_id"] for s in schedules}
    profile = {"status": "unresolved", "type_id": None, "supported": False}

    def hold(reason):
        return {**profile, "reason": reason}

    facts = {f["schedule_key"]: f for f in review["review_context"].get("schedule_facts") or []
             if isinstance(f, dict) and isinstance(f.get("schedule_key"), str)}
    exceptions = [facts.get(s["schedule_key"], {}).get("escalation_exception")
                  for s in review["cfd_schedules"]]
    if any(exceptions):
        if any(s["escalation_type_id"] is None and not ex and
               not facts.get(raw["schedule_key"], {}).get("complex_escalation")
               for raw, s, ex in zip(review["cfd_schedules"], schedules, exceptions)):
            return hold("A Schedule has no identified escalation method.")
        if len(set(exceptions)) > 1:
            profile["status"] = "mixed"
            return hold("Different escalation rules across Schedules.")
        exception = exceptions[0]
        profile.update(status=exception, type_id=next(iter(kinds)) if len(kinds) == 1 else None)
        return hold(ESCALATION_EXCEPTIONS[exception])
    complex_keys = {k for k, f in facts.items() if f.get("complex_escalation") is True}
    if None in kinds and complex_keys and all(
            s.get("escalation_type_id") is not None or s["schedule_key"] in complex_keys
            for s in review["cfd_schedules"]):
        profile["status"] = "complex" if len(kinds) == 1 else "mixed"
        return hold("Known nonstandard rule. Review the governing formula individually.")
    if None in kinds:
        return hold("A Schedule has no identified escalation method.")
    if len(kinds) > 1:
        profile["status"] = "mixed"
        return hold("Different escalation methods across Schedules.")
    kind = kinds.pop()
    profile.update(status="single", type_id=kind)
    if kind not in (0, 1):
        keys = [k for k in schedules[0] if k.startswith("escalation_") and k != "escalation_description"]
        if len({tuple(s[k] for k in keys) for s in schedules}) > 1:
            profile["status"] = "mixed"
            return hold("Different escalation parameters across Schedules.")
        return hold("Amount and index rules require individual checks.")
    for s in schedules:
        if any(s[f"escalation_{key}"] is not None for key in
               ("series_id", "index_year", "index_period", "rate_min", "rate_max")) or (
                kind == 0 and any(s[f"escalation_{key}"] is not None for key in
                                  ("rate", "start_date", "end_date"))) or (
                kind == 1 and not 0 < Decimal(s["escalation_rate"] or "0") < 1):
            profile["status"] = "unresolved"
            return hold("Missing or conflicting escalation parameters.")
    if len({(Decimal(s["escalation_rate"] or "0"), s["escalation_start_date"],
             s["escalation_end_date"]) for s in schedules}) > 1:
        profile["status"] = "mixed"
        return hold("Different rates or escalation periods across Schedules.")
    context = review["review_context"]
    if any("escalat" in str(issue).lower() for issue in context["issues"]):
        return hold("Review the reported escalation issue.")
    parts = re.split(r"(?m)^<<<PAGE (\d+)>>>", source_text or "")
    pages = dict(zip(parts[1::2], parts[2::2]))
    for raw, s in zip(review["cfd_schedules"], schedules):
        anchors = [a for a in context["evidence"] if isinstance(a, dict)
                   and a.get("record_key") == raw["schedule_key"]
                   and a.get("table_name") == "cfd_schedules"
                   and a.get("field_name") == "escalation_type_id"]
        fact = facts.get(raw["schedule_key"], {})
        if kind == 0 and fact.get("no_escalation_basis") == "inferred":
            quotes = [a.get("quote") for a in anchors]
            if not anchors or any(not isinstance(q, str) or not q.strip() or
                                  " ".join(q.split()) not in " ".join(pages.get(str(a.get("page")), "").split())
                                  for a, q in zip(anchors, quotes)):
                return hold("The governing maximum could not be verified on its cited pages.")
            if not inferred_maximum_supported(quotes, fact.get("no_escalation_reason")):
                return hold("Check the governing maximum and its adjustment provisions.")
            continue
        if len(anchors) != 1:
            return hold("Expected one escalation clause per Schedule.")
        anchor = anchors[0]
        quote = anchor.get("quote")
        if not isinstance(quote, str) or not quote or quote not in pages.get(str(anchor.get("page")), ""):
            return hold("Escalation quote could not be verified on its cited page.")
        page = pages[str(anchor["page"])]
        before, _, after = page.partition(quote)
        if (not quote.rstrip().endswith(".") and after.strip() and
                not after.lstrip().startswith(".")) or re.search(
                r"\b(?:unless|except|if|provided that|subject to)\b[^.]*$", before[-160:], re.I):
            return hold("Check the surrounding conditions in the PDF.")
        if re.search(r"\b(?:cpi|index|cap|floor|staged|variable|except|unless|greater|lesser|conditional)\b",
                     str(s["escalation_description"] or ""), re.I):
            return hold("Check qualifications in the escalation description.")
        if not simple_clause_matches(kind, s["escalation_rate"], quote):
            return hold("Clause does not clearly support the extracted simple rule.")
    return {**profile, "supported": True, "reason": "Source evidence matched the cited pages for every Schedule."}


def export(input_path: Path, output_dir: Path, source_text: str | None = None, source_ref: str | None = None,
           *, draft_on_error: bool = False) -> dict[str, object]:
    review = json.loads(input_path.read_text())
    model_output = isinstance(review, dict) and "schedules" in review
    if model_output:
        review = link_schedules(review, source_ref or input_path.name, source_text)
    # Normalization edits rows in place. Keep the original links and rejected
    # values for browser repair, without emitting SQL or relaxing validation.
    original = deepcopy(review) if draft_on_error else None
    try:
        rows, context = normalize_review(review)
    except ValueError as error:
        if original is None:
            raise
        draft = {"validation_error": str(error), "review": original}
        output_dir.mkdir(parents=True, exist_ok=True)
        (output_dir / "draft.json").write_text(json.dumps(draft, ensure_ascii=False))
        return {"review_status": "needs_correction"}
    output_dir.mkdir(parents=True, exist_ok=True)
    allocation = allocation_scope(review, source_text)
    period_issues = check_index_periods(review, rows, source_text, model_output=model_output)
    (output_dir / "linked_review.json").write_text(json.dumps(review, ensure_ascii=False))
    context["issues"].extend(period_issues)
    for i, schedule in enumerate(review["cfd_schedules"], 1):
        if not schedule.get("rate_type_id") or not any(
                isinstance(a, dict) and a.get("table_name") == "cfd_schedules"
                and a.get("record_key") == schedule["schedule_key"] and a.get("field_name") == "rate_type_id"
                and type(a.get("page")) is int and a["page"] > 0 and str(a.get("quote") or "").strip()
                for a in context["evidence"]):
            context["issues"].append(dict(path=f"Schedule {i}.rate_type_id", kind="purpose_review",
                                          detail="Check levy purpose against the tax definition and authorized uses."))
    catalog = json.loads(CATALOG_PATH.read_text())
    profile = escalation_profile(review, rows, source_text)
    variant = identify_patterns(review, context, catalog)
    catalog, matches = classify_review(review, context, variant, catalog)
    context["variant_identification"] = variant
    missing = [f"cfd_schedules[{i}].debt_id" for i, row in enumerate(rows["cfd_schedules"])
               if row["debt_id"] is None]
    lines = ["-- Review preview for dbo.cfd_schedules and dbo.cfd_rates.",
             "-- Set @actor_party_id to a valid UserSecurity.PartyID before running.",
             "DECLARE @actor_party_id int = NULL;",
             "IF @actor_party_id IS NULL THROW 50001, 'Set @actor_party_id.', 1;",
             "SET XACT_ABORT ON;", "BEGIN TRANSACTION;"]
    if missing:
        lines += ["DECLARE @debt_id int = NULL;",
                  "IF @debt_id IS NULL THROW 50002, 'Bind a Debt ID before running.', 1;"]
    for index, row in enumerate(rows["cfd_schedules"]):
        lines.append(f"DECLARE @schedule_{index + 1} int;")
        statement = insert("cfd_schedules", row)
        if row["debt_id"] is None:
            statement = statement.replace("[debt_id]", "[debt_id]").replace("VALUES (NULL,", "VALUES (@debt_id,", 1)
        lines += [statement, f"SET @schedule_{index + 1} = CONVERT(int, SCOPE_IDENTITY());"]
    for rate_index, row in enumerate(rows["cfd_rates"], 1):
        index = -int(row["cfd_schedule_id"])
        lines.append(f"DECLARE @rate_{rate_index} int;")
        use = row["land_use"]
        limit = LENGTHS["land_use"]
        if use and len(use) > limit:
            shortened = sql_land_use(use)
            context["issues"].append(dict(
                kind="sql_shortening", path=f"Rate {rate_index}.land_use",
                detail=f"Original ({len(use)} characters) — {use}\n"
                       f"SQL ({limit} maximum) — {shortened or 'NULL'}"))
            row = dict(row, land_use=shortened)
        statement = insert("cfd_rates", row, f"@schedule_{index}")
        if row["debt_id"] is None:
            statement = statement.replace("VALUES (NULL,", "VALUES (@debt_id,", 1)
        lines += [statement, f"SET @rate_{rate_index} = CONVERT(int, SCOPE_IDENTITY());",
                  f"IF @rate_{rate_index} IS NULL THROW 50003, 'cfd_rate_id was not generated.', 1;"]
    lines.append("COMMIT TRANSACTION;")
    (output_dir / "inserts.sql").write_text("\n".join(lines) + "\n")
    (output_dir / "sql_rows.json").write_text(json.dumps(rows, indent=2, ensure_ascii=False) + "\n")
    (output_dir / "review_context.json").write_text(json.dumps(context, indent=2, ensure_ascii=False) + "\n")
    # The web response retains these keys for saved browser reviews; no legacy tables are generated.
    (output_dir / "legacy_rows.json").write_text("{}\n")
    (output_dir / "legacy_inserts.sql").write_text("-- Legacy export is archived under docs/reference/six-table-baml.\n")
    for table, columns in FIELDS.items():
        with (output_dir / f"{table}.csv").open("w", newline="") as handle:
            writer = csv.DictWriter(handle, fieldnames=[*columns, "source_file_path"])
            writer.writeheader()
            for row in rows[table]:
                writer.writerow({**row, "source_file_path": context["source_ref"]})
    manifest = {"review_status": "needs_review", "table_counts": {t: len(v) for t, v in rows.items()},
                "table_columns": {t: list(fields) for t, fields in FIELDS.items()},
                "unresolved_sql_required": missing,
                "calculation_type_catalog_version": catalog["version"],
                "calculation_type_lookup": catalog["types"],
                "calculation_type_matches": matches,
                "variant_identification": variant,
                "allocation_scope": allocation,
                "escalation_profile": profile}
    (output_dir / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
    return manifest


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--source-text", type=Path)
    parser.add_argument("--source-ref")
    parser.add_argument("--draft-on-error", action="store_true")
    args = parser.parse_args()
    export(args.input, args.output, args.source_text.read_text() if args.source_text else None, args.source_ref,
           draft_on_error=args.draft_on_error)


if __name__ == "__main__":
    main()
