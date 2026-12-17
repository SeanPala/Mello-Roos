"""Validate a BAML review and export dbo.cfd_schedules / dbo.cfd_rates previews."""
from __future__ import annotations

import argparse
import csv
import json
import re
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
    "class_land_use", "class_name", "class_description", "land_use",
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
           "class_id": 50, "class_land_use": 100, "class_name": 100,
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


def validate_text(row: dict[str, object], where: str) -> None:
    for field, length in LENGTHS.items():
        value = row.get(field)
        if value is not None and (not isinstance(value, str) or len(value) > length):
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
    rows: dict[str, list[dict[str, object]]] = {"cfd_schedules": [], "cfd_rates": []}
    schedule_facts = context.get("schedule_facts") or []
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
        row["backup_tax_flag"] = boolean(row["backup_tax_flag"], f"{key}.backup_tax_flag")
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
        row = {field: source.get(field) for field in RATE}
        row["cfd_rate_id"] = -index - 1
        row["cfd_schedule_id"] = parent["cfd_schedule_id"]
        row["debt_id"] = parent["debt_id"]
        row["display_order"] = integer(row["display_order"], f"{key}.display_order") or index + 1
        if source.get("initial_roll_year") not in (None, parent["initial_roll_year"]):
            raise ValueError(f"Rate {key} base year differs from its Schedule")
        row["initial_roll_year"] = parent["initial_roll_year"]
        if row["max_sqft"] is not None and row["min_sqft"] is None:
            row["min_sqft"] = 0
        if row["min_sqft"] is not None and row["max_sqft"] is None:
            row["max_sqft"] = MAX_SQFT
        row["max_tax_qty"] = row["max_tax_qty"] if row["max_tax_qty"] is not None else "1"
        row["nost_type_id"] = row["nost_type_id"] if row["nost_type_id"] is not None else 1
        row["backup_tax_flag"] = boolean(row["backup_tax_flag"], f"{key}.backup_tax_flag") or parent["backup_tax_flag"]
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
        rows["cfd_rates"].append(row)
    return rows, context


def flag_class_ids(review: dict[str, object], context: dict[str, object]) -> None:
    """Surface missing class evidence without inventing a source designation."""
    evidence = [item for item in context["evidence"] if isinstance(item, dict)]
    issues = context["issues"]

    def add_issue(path: str, kind: str, detail: str, anchor: dict[str, object] | None = None) -> None:
        if any(isinstance(issue, dict) and issue.get("path") == path and issue.get("kind") == kind
               for issue in issues):
            return
        issues.append({"path": path, "kind": kind, "detail": detail,
                       "page": anchor.get("page") if anchor else None,
                       "quote": anchor.get("quote") if anchor else None})

    for index, rate in enumerate(review["cfd_rates"]):
        key = rate["rate_key"]
        class_id = rate.get("class_id")
        label = rate.get("class_land_use")
        anchors = [item for item in evidence if item.get("record_key") == key
                   and item.get("table_name") in (None, "cfd_rates")]
        path = f"cfd_rates[{index}].class_id"
        if class_id is not None:
            printed_id = re.compile(rf"(?<!\w){re.escape(class_id)}(?!\w)", re.IGNORECASE)
            if not any(item.get("field_name") == "class_id" and
                       isinstance(item.get("quote"), str) and
                       printed_id.search(item["quote"]) for item in anchors):
                add_issue(path, "class_id_evidence",
                          "The extracted class_id needs a source quote showing its printed designation.")
        elif isinstance(label, str) and label.strip():
            phrase = re.sub(r"\s+", " ", label.strip())
            numbered = re.compile(rf"(?<!\w)(?:class\s+)?\d{{1,3}}\s*[.):\-]\s*"
                                  rf"{re.escape(phrase)}(?=$|[\s,;.)])", re.IGNORECASE)
            for item in anchors:
                if item.get("field_name") not in ("class_land_use", "class_name"):
                    continue
                quote = item.get("quote")
                if isinstance(quote, str) and numbered.search(re.sub(r"\s+", " ", quote)):
                    add_issue(path, "possible_class_id",
                              "A numbered class-land-use label appears in the source; verify whether its number is the class_id.",
                              item)
                    break


def classify_review(review: dict[str, object], context: dict[str, object]
                    ) -> tuple[dict[str, object], list[dict[str, object]]]:
    """Check catalog suggestions without changing SQL rows or blocking extraction."""
    catalog = json.loads(CATALOG_PATH.read_text())
    lookup = {entry["code"]: entry for entry in catalog["types"]}
    if set(lookup) != {str(code) for code in range(1, 30)}:
        raise ValueError("Calculation Type catalog must contain codes 1–29")
    schedules = {str(row["schedule_key"]): row for row in review["cfd_schedules"]}
    rates = review["cfd_rates"]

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
            if ("BSF" in description or "Floor Area" in description) and not has_bsf(key):
                needs_review = "No building-square-foot selector or charge basis was extracted for this Schedule."
            elif "Planning Area" in description and not ("planning area" in area or "p.a." in area):
                needs_review = "No Planning Area designation was extracted for this Schedule."
            elif "Zone" in description and "zone" not in area:
                needs_review = "No Zone designation was extracted for this Schedule."
            if code in EXPECTED_BASIS:
                expected = EXPECTED_BASIS[code]
                bases = charge_bases(key)
                if bases and bases != {expected}:
                    problem = f"Extracted charge basis conflicts with per-{expected} Calculation Type."
                elif not bases:
                    needs_review = f"No per-{expected} charge basis was extracted for this Schedule."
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


def export(input_path: Path, output_dir: Path) -> dict[str, object]:
    review = json.loads(input_path.read_text())
    rows, context = normalize_review(review)
    flag_class_ids(review, context)
    catalog, matches = classify_review(review, context)
    output_dir.mkdir(parents=True, exist_ok=True)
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
                "calculation_type_matches": matches}
    (output_dir / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
    return manifest


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    export(args.input, args.output)


if __name__ == "__main__":
    main()
