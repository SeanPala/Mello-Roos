"""Normalize a BAML CFD review into complete, table-shaped JSON and CSV files.

Review keys stand in for SQL identity/FK values until an approved SQL projection
assigns database IDs. A blank CSV cell means JSON null; empty strings are rejected.
"""

from __future__ import annotations

import argparse
import csv
import json
from decimal import Decimal, InvalidOperation
from pathlib import Path


# SQL-bound fields from docs/cfd-rate-architecture.md, with temporary review keys
# replacing SQL identity and foreign-key columns. Order is stable for CSV exports.
TABLE_FIELDS = {
    "cfd_rate_schedules": (
        "schedule_key", "debt_id", "cfd_rate_type_id", "other_purpose_text",
        "area_scope", "cfd_area", "source_tax_label", "description",
        "calculation_type_code", "computation_method_code", "initial_roll_year",
        "escalation_kind", "escalation_rate", "escalation_index_name",
        "escalation_index_observation", "escalation_rate_min", "escalation_rate_max",
        "escalation_start_date", "escalation_end_date", "escalation_text",
        "termination_kind", "final_roll_year", "expiration_date", "termination_text",
    ),
    "cfd_rates": (
        "rate_key", "schedule_key", "display_order", "class_designation",
        "class_name", "class_description", "land_use", "selector_text",
        "min_bsf", "max_bsf", "stated_rate_role", "stated_rate_text",
        "maximum_rule_kind", "maximum_rule_text",
    ),
    "cfd_rate_terms": (
        "rate_key", "term_order", "operation", "amount", "charge_basis",
        "quantity_definition",
    ),
    "cfd_backup_rules": (
        "backup_rule_key", "schedule_key", "rate_key", "applicability_text",
        "comparison_kind", "backup_rule_text", "escalation_kind",
        "escalation_rate", "escalation_index_name",
        "escalation_index_observation", "escalation_rate_min",
        "escalation_rate_max", "escalation_start_date", "escalation_end_date",
        "escalation_text",
    ),
    "cfd_backup_rule_terms": (
        "backup_rule_key", "term_order", "operation", "amount",
        "charge_basis", "quantity_definition",
    ),
    "cfd_governing_provisions": (
        "provision_key", "schedule_key", "rate_key", "provision_kind",
        "applicability_text", "source_text", "calculation_status",
    ),
}

REQUIRED = {
    "cfd_rate_schedules": {"schedule_key"},
    "cfd_rates": {"rate_key", "schedule_key", "display_order", "stated_rate_text"},
    "cfd_rate_terms": {"rate_key", "term_order", "operation", "amount", "charge_basis"},
    "cfd_backup_rules": {"backup_rule_key", "schedule_key", "backup_rule_text"},
    "cfd_backup_rule_terms": {"backup_rule_key", "term_order", "operation", "amount", "charge_basis"},
    "cfd_governing_provisions": {
        "provision_key", "schedule_key", "provision_kind", "source_text",
        "calculation_status",
    },
}

INTEGER_FIELDS = {
    "debt_id", "cfd_rate_type_id", "initial_roll_year", "final_roll_year",
    "display_order", "term_order",
}
DECIMAL_FIELDS = {
    "escalation_rate", "escalation_rate_min", "escalation_rate_max",
    "min_bsf", "max_bsf", "amount",
}
ENUMS = {
    "area_scope": {"districtwide", "area"},
    "escalation_kind": {"none", "fixed_percentage", "index", "other"},
    "termination_kind": {"year", "date", "event", "perpetual", "other"},
    "stated_rate_role": {"assigned", "maximum"},
    "maximum_rule_kind": {"direct", "greater_of_backup", "other"},
    "operation": {"add", "subtract"},
    "comparison_kind": {"greater_of", "other"},
    "provision_kind": {
        "exemption", "reduction", "phase_floor", "annexation",
        "one_time_levy", "other",
    },
    "calculation_status": {"structured", "manual_review", "out_of_scope"},
}


def fail(message: str) -> None:
    raise ValueError(message)


def normalize_row(table: str, index: int, source: object) -> dict[str, object]:
    where = f"{table}[{index}]"
    if not isinstance(source, dict):
        fail(f"{where} must be an object")
    columns = TABLE_FIELDS[table]
    unknown = set(source) - set(columns)
    if unknown:
        fail(f"{where} has unsupported fields: {', '.join(sorted(unknown))}")
    row = {field: source.get(field) for field in columns}
    for field, value in row.items():
        if value is None:
            if field in REQUIRED[table]:
                fail(f"{where}.{field} is required")
            continue
        if field in INTEGER_FIELDS:
            if type(value) is not int:
                fail(f"{where}.{field} must be an integer")
        elif not isinstance(value, str) or not value:
            fail(f"{where}.{field} must be a nonempty string or null")
        if field in DECIMAL_FIELDS:
            try:
                if not Decimal(value).is_finite():
                    fail(f"{where}.{field} must be a finite decimal string")
            except InvalidOperation:
                fail(f"{where}.{field} must be a decimal string")
        if field in ENUMS and value not in ENUMS[field]:
            fail(f"{where}.{field} has an unsupported value: {value}")
    return row


def unique_keys(rows: list[dict[str, object]], field: str, table: str) -> set[str]:
    keys = [row[field] for row in rows]
    if len(keys) != len(set(keys)):
        fail(f"{table}.{field} values must be unique")
    return set(keys)


def validate_links(tables: dict[str, list[dict[str, object]]]) -> None:
    schedules = tables["cfd_rate_schedules"]
    rates = tables["cfd_rates"]
    if not schedules or not rates:
        fail("at least one Schedule and one Rate row are required")
    schedule_keys = unique_keys(schedules, "schedule_key", "cfd_rate_schedules")
    rate_keys = unique_keys(rates, "rate_key", "cfd_rates")
    backup_keys = unique_keys(tables["cfd_backup_rules"], "backup_rule_key", "cfd_backup_rules")
    unique_keys(tables["cfd_governing_provisions"], "provision_key", "cfd_governing_provisions")
    rate_schedule = {row["rate_key"]: row["schedule_key"] for row in rates}
    backup_schedule = {row["backup_rule_key"]: row["schedule_key"] for row in tables["cfd_backup_rules"]}
    for rate in rates:
        if rate["schedule_key"] not in schedule_keys:
            fail(f"Rate {rate['rate_key']} refers to an unknown Schedule")
    for table in ("cfd_rate_terms", "cfd_backup_rule_terms"):
        parent_field = "rate_key" if table == "cfd_rate_terms" else "backup_rule_key"
        parents = rate_keys if table == "cfd_rate_terms" else backup_keys
        seen: set[tuple[object, object]] = set()
        for row in tables[table]:
            if row[parent_field] not in parents:
                fail(f"{table} refers to an unknown {parent_field}: {row[parent_field]}")
            identity = (row[parent_field], row["term_order"])
            if identity in seen:
                fail(f"{table} repeats term order for {row[parent_field]}")
            seen.add(identity)
    for table in ("cfd_backup_rules", "cfd_governing_provisions"):
        for row in tables[table]:
            if row["schedule_key"] not in schedule_keys:
                fail(f"{table} refers to an unknown Schedule: {row['schedule_key']}")
            if row["rate_key"] is not None and rate_schedule.get(row["rate_key"]) != row["schedule_key"]:
                fail(f"{table} rate_key is not in its Schedule: {row['rate_key']}")
    for row in schedules:
        if row["cfd_rate_type_id"] is not None and row["cfd_rate_type_id"] not in range(1, 6):
            fail(f"Schedule {row['schedule_key']} has an unknown cfd_rate_type_id")
        if row["cfd_rate_type_id"] == 5 and row["other_purpose_text"] is None:
            fail(f"Other Schedule {row['schedule_key']} needs other_purpose_text")
        if row["cfd_rate_type_id"] != 5 and row["other_purpose_text"] is not None:
            fail(f"other_purpose_text is only for Other Schedule {row['schedule_key']}")
        if row["area_scope"] == "districtwide" and row["cfd_area"] is not None:
            fail(f"districtwide Schedule {row['schedule_key']} cannot have cfd_area")
        if row["area_scope"] == "area" and row["cfd_area"] is None:
            fail(f"Area Schedule {row['schedule_key']} needs cfd_area")


def export(source: Path, directory: Path) -> dict[str, object]:
    data = json.loads(source.read_text())
    if not isinstance(data, dict) or set(data) != set(TABLE_FIELDS) | {"review_context"}:
        fail("input must contain exactly six table arrays and review_context")
    context = data["review_context"]
    if not isinstance(context, dict) or not isinstance(context.get("source_ref"), str) or not isinstance(context.get("review_status"), str):
        fail("review_context must contain source_ref and review_status")
    for field in ("purposes", "evidence", "issues", "example_checks"):
        if not isinstance(context.get(field), list):
            fail(f"review_context.{field} must be an array")
    tables: dict[str, list[dict[str, object]]] = {}
    for table in TABLE_FIELDS:
        source_rows = data[table]
        if not isinstance(source_rows, list):
            fail(f"{table} must be an array")
        tables[table] = [normalize_row(table, index, row) for index, row in enumerate(source_rows)]
    validate_links(tables)
    directory.mkdir(parents=True, exist_ok=True)
    (directory / "sql_rows.json").write_text(json.dumps(tables, indent=2, ensure_ascii=False) + "\n")
    (directory / "review_context.json").write_text(json.dumps(context, indent=2, ensure_ascii=False) + "\n")
    for table, rows in tables.items():
        with (directory / f"{table}.csv").open("w", newline="") as handle:
            writer = csv.DictWriter(handle, fieldnames=TABLE_FIELDS[table])
            writer.writeheader()
            writer.writerows({key: "" if value is None else value for key, value in row.items()} for row in rows)
    manifest = {
        "source_ref": context["source_ref"],
        "review_status": context["review_status"],
        "table_counts": {table: len(rows) for table, rows in tables.items()},
        "table_columns": {table: list(fields) for table, fields in TABLE_FIELDS.items()},
        "csv_null": "blank cell; empty strings are rejected",
        "key_note": "Temporary *_key fields replace SQL identities and foreign keys until approved SQL projection.",
        "unresolved_sql_required": [
            f"{table}[{index}].{field}"
            for table, rows in tables.items()
            for index, row in enumerate(rows)
            for field in (
                {"debt_id", "cfd_rate_type_id", "area_scope"} if table == "cfd_rate_schedules"
                else {"stated_rate_role", "maximum_rule_kind"} if table == "cfd_rates"
                else set()
            )
            if row[field] is None
        ],
    }
    (directory / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
    return manifest


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input", type=Path, help="BAML ExtractCfdRateReview JSON output")
    parser.add_argument("output_dir", type=Path, help="directory for normalized JSON and CSV artifacts")
    args = parser.parse_args()
    result = export(args.input, args.output_dir)
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
