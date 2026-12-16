"""Validate a BAML review and export dbo.cfd_schedules / dbo.cfd_rates previews."""
from __future__ import annotations

import argparse
import csv
import json
from datetime import date
from decimal import Decimal, InvalidOperation
from pathlib import Path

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
    "backup_tax_flag", "backup_tax_rate", "backup_tax_unit", "backup_tax_qty",
    "backup_tax_amount", "backup_tax_text", "nost_type_id", "created_by",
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
           "max_tax_rate", "max_tax_qty", "backup_tax_rate", "backup_tax_qty",
           "backup_tax_amount"}
ESCALATION_TYPES = {0, 1, 5, 10, 11, 12, 13, 14, 19, 30, 31, 32, 33, 40}
MAX_SQFT = 2147483647
SCALES = {"backup_tax_amount": 2, **{name: 5 for name in
          ("max_tax_rate", "max_tax_qty", "backup_tax_rate", "backup_tax_qty")}}
LENGTHS = {"cfd_area": 100, "description": 2000, "description_short": 200,
           "final_roll_year_text": 2000, "escalation_series_id": 50,
           "escalation_index_period": 3, "backup_tax_type_text": 2000,
           "class_id": 50, "class_land_use": 100, "class_name": 100,
           "class_description": 500, "land_use": 100, "max_tax_unit": 100,
           "max_tax_qty_source": 50, "max_tax_text": 500,
           "backup_tax_unit": 100, "backup_tax_text": 1000}
DATES = {"expiration_date", "escalation_start_date", "escalation_end_date"}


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


def export(input_path: Path, output_dir: Path) -> dict[str, object]:
    review = json.loads(input_path.read_text())
    rows, context = normalize_review(review)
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
                "unresolved_sql_required": missing}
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
