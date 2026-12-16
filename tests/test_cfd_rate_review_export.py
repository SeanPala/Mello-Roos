import csv
import json
import re
import tempfile
import unittest
from pathlib import Path

from scripts.export_cfd_rate_review import (
    LEGACY_RATE_FIELDS,
    LEGACY_TYPE_FIELDS,
    SOURCE_COLUMN,
    SQL_FIELDS,
    TABLE_FIELDS,
    export,
    export_legacy_draft,
)


ROOT = Path(__file__).resolve().parents[1]


def sample_review():
    return {
        "cfd_rate_schedules": [{
            "schedule_key": "s1", "debt_id": 123, "cfd_rate_type_id": 1,
            "area_scope": "districtwide",
        }],
        "cfd_rates": [{
            "rate_key": "r1", "schedule_key": "s1", "display_order": 1,
            "stated_rate_text": "$1 per acre", "stated_rate_role": "maximum",
            "maximum_rule_kind": "direct",
        }],
        "cfd_rate_terms": [{
            "rate_key": "r1", "term_order": 1, "operation": "add",
            "amount": "1.00", "charge_basis": "per acre",
        }],
        "cfd_backup_rules": [],
        "cfd_backup_rule_terms": [],
        "cfd_governing_provisions": [],
        "review_context": {
            "source_ref": "sample", "review_status": "needs_review",
            "purposes": [], "evidence": [], "issues": [], "example_checks": [],
        },
    }


class ExportCfdRateReviewTests(unittest.TestCase):
    def test_export_fills_nulls_and_keeps_review_context_separate(self):
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            source = directory / "input.json"
            source.write_text(json.dumps(sample_review()))
            manifest = export(source, directory / "result")
            tables = json.loads((directory / "result/sql_rows.json").read_text())
            context = json.loads((directory / "result/review_context.json").read_text())
            legacy = json.loads((directory / "result/legacy_rows.json").read_text())
            self.assertEqual(set(tables), set(TABLE_FIELDS))
            self.assertEqual(tuple(tables["cfd_rate_schedules"][0]), SQL_FIELDS["cfd_rate_schedules"])
            self.assertIsNone(tables["cfd_rate_schedules"][0]["other_purpose_text"])
            self.assertIsNone(tables["cfd_rates"][0]["selector_text"])
            self.assertEqual(tables["cfd_rates"][0]["schedule_id"], "@schedule_1")
            self.assertEqual(tables["cfd_rate_terms"][0]["rate_id"], "@rate_1")
            self.assertEqual(context["source_ref"], "sample")
            self.assertEqual(set(legacy), {"cfd_rate_types", "cfd_rates"})
            self.assertEqual(tuple(legacy["cfd_rate_types"][0]), LEGACY_TYPE_FIELDS)
            self.assertEqual(tuple(legacy["cfd_rates"][0]), LEGACY_RATE_FIELDS)
            self.assertEqual(context["calculation_type_matches"][0]["schedule_key"], "s1")
            self.assertIsNone(context["calculation_type_matches"][0]["code"])
            self.assertEqual(len(manifest["calculation_type_lookup"]), 29)
            self.assertEqual(manifest["unresolved_sql_required"], [])
            self.assertEqual(manifest["table_columns"]["cfd_rates"], list(SQL_FIELDS["cfd_rates"]))
            with (directory / "result/cfd_rates.csv").open(newline="") as handle:
                reader = csv.DictReader(handle)
                self.assertEqual(reader.fieldnames, [*SQL_FIELDS["cfd_rates"], SOURCE_COLUMN])
                rate = next(reader)
            self.assertEqual(rate["selector_text"], "")
            self.assertEqual(rate["stated_rate_text"], "$1 per acre")
            self.assertEqual(rate[SOURCE_COLUMN], "sample")
            with (directory / "result/cfd_backup_rules.csv").open(newline="") as handle:
                self.assertEqual(list(csv.DictReader(handle)), [])
            sql = (directory / "result/inserts.sql").read_text()
            self.assertIn("SET @schedule_1 = CONVERT(bigint, SCOPE_IDENTITY());", sql)
            self.assertIn("INSERT INTO [dbo].[cfd_rate_terms]", sql)
            self.assertIn("@rate_1", sql)
            self.assertNotIn("source_file_path]", sql)
            original_sql = (directory / "result/legacy_inserts.sql").read_text()
            self.assertIn("INSERT INTO [dbo].[cfd_rate_types]", original_sql)
            self.assertIn("INSERT INTO [dbo].[cfd_rates]", original_sql)
            self.assertIn("@cfd_rate_type_1", original_sql)

    def test_edited_legacy_rows_generate_matching_json_and_sql(self):
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            review = directory / "review.json"
            review.write_text(json.dumps(sample_review()))
            export(review, directory / "initial")
            rows = json.loads((directory / "initial/legacy_rows.json").read_text())
            rows["cfd_rates"][0]["max_tax_rate"] = "2.75"
            rows["cfd_rates"][0]["class_name"] = "Owner's class"
            draft = directory / "draft.json"
            draft.write_text(json.dumps(rows))
            export_legacy_draft(draft, directory / "edited", "sample")
            saved = json.loads((directory / "edited/legacy_rows.json").read_text())
            sql = (directory / "edited/legacy_inserts.sql").read_text()
            self.assertEqual(saved["cfd_rates"][0]["max_tax_rate"], "2.75")
            self.assertIn("N'Owner''s class'", sql)
            self.assertIn("[max_tax_rate]", sql)
            self.assertIn("2.75", sql)
            rows["cfd_rates"][0]["cfd_rate_type_id"] = "@cfd_rate_type_2"
            draft.write_text(json.dumps(rows))
            with self.assertRaisesRegex(ValueError, "missing parent"):
                export_legacy_draft(draft, directory / "invalid", "sample")

    def test_catalog_match_is_exported_without_legacy_column(self):
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            review = sample_review()
            review["cfd_rate_schedules"][0]["calculation_type_code"] = "15"
            review["review_context"]["calculation_type_matches"] = [{
                "schedule_key": "s1", "code": "15", "reason": "Facilities per acre",
                "page": 2, "quote": "$1 per acre",
            }]
            source = directory / "input.json"
            source.write_text(json.dumps(review))
            manifest = export(source, directory / "result")
            match = manifest["calculation_type_matches"][0]
            self.assertEqual(match["description"], "Per Acre")
            self.assertEqual(match["reason"], "Facilities per acre")
            self.assertEqual(json.loads((directory / "result/sql_rows.json").read_text())
                             ["cfd_rate_schedules"][0]["calculation_type_code"], "15")
            self.assertEqual(len(json.loads((directory / "result/calculation_type_lookup.json").read_text())["types"]), 29)
            with (directory / "result/legacy/cfd_rate_types.csv").open(newline="") as handle:
                self.assertNotIn("calculation_type_code", csv.DictReader(handle).fieldnames)

            review["cfd_rate_schedules"][0]["calculation_type_code"] = None
            source.write_text(json.dumps(review))
            revised = export(source, directory / "revised")
            self.assertIsNone(revised["calculation_type_matches"][0]["code"])
            self.assertIn("changed during review", revised["calculation_type_matches"][0]["reason"])

    def test_missing_debt_id_is_visible_in_csv_and_sql(self):
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            source = directory / "input.json"
            review = sample_review()
            review["cfd_rate_schedules"][0]["debt_id"] = None
            review["cfd_rates"][0]["stated_rate_role"] = None
            source.write_text(json.dumps(review))
            manifest = export(source, directory / "result")
            self.assertEqual(manifest["unresolved_sql_required"],
                             ["cfd_rate_schedules[0].debt_id", "cfd_rates[0].stated_rate_role"])
            with (directory / "result/cfd_rate_schedules.csv").open(newline="") as handle:
                row = next(csv.DictReader(handle))
            self.assertEqual(row["debt_id"], "[debt_id_missing]")
            sql = (directory / "result/inserts.sql").read_text()
            self.assertIn("[debt_id_missing]", sql)
            self.assertIn("[stated_rate_role_missing]", sql)

    def test_sql_links_all_child_tables_and_escapes_source_text(self):
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            source = directory / "input.json"
            review = sample_review()
            review["cfd_rates"][0]["stated_rate_text"] = "owner's $1 per acre"
            review["cfd_backup_rules"] = [{"backup_rule_key": "b1", "schedule_key": "s1",
                                           "rate_key": "r1", "backup_rule_text": "greater of owner's rates"}]
            review["cfd_backup_rule_terms"] = [{"backup_rule_key": "b1", "term_order": 1,
                                                 "operation": "add", "amount": "2.00",
                                                 "charge_basis": "per acre"}]
            review["cfd_governing_provisions"] = [{"provision_key": "p1", "schedule_key": "s1",
                                                     "rate_key": "r1", "provision_kind": "other",
                                                     "source_text": "source", "calculation_status": "manual_review"}]
            source.write_text(json.dumps(review))
            export(source, directory / "result")
            rows = json.loads((directory / "result/sql_rows.json").read_text())
            self.assertEqual(rows["cfd_backup_rules"][0]["schedule_id"], "@schedule_1")
            self.assertEqual(rows["cfd_backup_rules"][0]["rate_id"], "@rate_1")
            self.assertEqual(rows["cfd_backup_rule_terms"][0]["backup_rule_id"], "@backup_rule_1")
            self.assertEqual(rows["cfd_governing_provisions"][0]["rate_id"], "@rate_1")
            sql = (directory / "result/inserts.sql").read_text()
            self.assertIn("N'owner''s $1 per acre'", sql)
            self.assertIn("@backup_rule_1", sql)

    def test_export_rejects_unsupported_fields_and_broken_links(self):
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            source = directory / "input.json"
            review = sample_review()
            review["cfd_rates"][0]["invented_column"] = 1
            source.write_text(json.dumps(review))
            with self.assertRaisesRegex(ValueError, "unsupported fields"):
                export(source, directory / "result")
            del review["cfd_rates"][0]["invented_column"]
            review["cfd_rate_terms"][0]["rate_key"] = "unknown"
            source.write_text(json.dumps(review))
            with self.assertRaisesRegex(ValueError, "unknown rate_key"):
                export(source, directory / "result")

    def test_legacy_csv_projection_maps_schedules_and_rates(self):
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            source = directory / "input.json"
            review = sample_review()
            review["cfd_rate_schedules"][0]["cfd_rate_type_id"] = 5
            review["cfd_rate_schedules"][0]["other_purpose_text"] = "Special Tax C"
            review["cfd_rate_schedules"][0]["description"] = "Other levy"
            review["cfd_backup_rules"] = [{
                "backup_rule_key": "b1", "schedule_key": "s1", "rate_key": "r1",
                "backup_rule_text": "greater of assigned rates",
            }]
            source.write_text(json.dumps(review))
            manifest = export(source, directory / "result")
            self.assertEqual(manifest["legacy_table_counts"],
                             {"cfd_rate_types": 1, "cfd_rates": 1})
            with (directory / "result/legacy/cfd_rate_types.csv").open(newline="") as handle:
                reader = csv.DictReader(handle)
                self.assertEqual(reader.fieldnames, [*LEGACY_TYPE_FIELDS, SOURCE_COLUMN])
                type_row = next(reader)
            self.assertEqual(type_row["rate_type_id"], "")  # Other has no 1-4 slot
            self.assertIn("Special Tax C", type_row["description"])
            self.assertEqual(type_row["cfd_area"], "")
            self.assertNotIn("backup_tax_flag", type_row)
            with (directory / "result/legacy/cfd_rates.csv").open(newline="") as handle:
                reader = csv.DictReader(handle)
                self.assertEqual(reader.fieldnames, [*LEGACY_RATE_FIELDS, SOURCE_COLUMN])
                rate_row = next(reader)
            self.assertEqual(rate_row["cfd_rate_type_id"], "@cfd_rate_type_1")
            self.assertEqual(rate_row["max_tax_rate"], "1.00")
            self.assertEqual(rate_row["max_tax_unit"], "per acre")
            self.assertEqual(rate_row["current_roll_year"], "")
            self.assertEqual(rate_row["current_max_tax_rate"], "")
            self.assertEqual(rate_row["backup_tax_text"], "greater of assigned rates")
            self.assertNotIn("backup_tax_flag", rate_row)
            self.assertNotIn("cfd_type_id", rate_row)

    def test_legacy_multi_term_rate_keeps_formula_and_optional_sum(self):
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            source = directory / "input.json"
            review = sample_review()
            review["cfd_rate_schedules"][0]["debt_id"] = None
            review["cfd_rate_schedules"][0]["cfd_rate_type_id"] = None
            review["cfd_rate_terms"] = [
                {"rate_key": "r1", "term_order": 1, "operation": "add",
                 "amount": "1.00", "charge_basis": "per acre"},
                {"rate_key": "r1", "term_order": 2, "operation": "add",
                 "amount": "0.50", "charge_basis": "per acre"},
            ]
            source.write_text(json.dumps(review))
            export(source, directory / "result")
            with (directory / "result/legacy/cfd_rate_types.csv").open(newline="") as handle:
                type_row = next(csv.DictReader(handle))
            self.assertEqual(type_row["debt_id"], "[debt_id_missing]")
            self.assertEqual(type_row["rate_type_id"], "0")
            with (directory / "result/legacy/cfd_rates.csv").open(newline="") as handle:
                rate_row = next(csv.DictReader(handle))
            self.assertEqual(rate_row["max_tax_rate"], "1.50")
            self.assertIn("Components:", rate_row["max_tax_text"])
            review["cfd_rate_terms"][1]["operation"] = "subtract"
            source.write_text(json.dumps(review))
            export(source, directory / "result")
            with (directory / "result/legacy/cfd_rates.csv").open(newline="") as handle:
                rate_row = next(csv.DictReader(handle))
            self.assertEqual(rate_row["max_tax_rate"], "")
            self.assertIn("-", rate_row["max_tax_text"])

    def test_export_columns_match_baml_and_sql_design(self):
        baml = (ROOT / "baml_src/cfd_rate_extract_prompt.baml").read_text()
        classes = {
            "cfd_rate_schedules": "CfdRateScheduleRow",
            "cfd_rates": "CfdRateRow",
            "cfd_rate_terms": "CfdRateTermRow",
            "cfd_backup_rules": "CfdBackupRuleRow",
            "cfd_backup_rule_terms": "CfdBackupRuleTermRow",
            "cfd_governing_provisions": "CfdGoverningProvisionRow",
        }
        for table, name in classes.items():
            body = re.search(rf"class {name} \{{(.*?)^\}}", baml, re.M | re.S)
            self.assertIsNotNone(body, name)
            fields = tuple(re.findall(r"^    ([a-z_]+):", body.group(1), re.M))
            self.assertEqual(fields, TABLE_FIELDS[table], table)

        doc = (ROOT / "docs/cfd-rate-architecture.md").read_text()
        section = {
            "cfd_rate_schedules": doc.split("### 5.2 ")[1].split("### 5.3 ")[0],
            "cfd_rates": doc.split("### 5.3 ")[1].split("### 5.4 ")[0],
            "cfd_rate_terms": doc.split("### 5.4 ")[1].split("### 5.5 ")[0],
            "cfd_governing_provisions": doc.split("### 5.6 ")[1].split("## 6.")[0],
        }
        backups = doc.split("### 5.5 ")[1].split("### 5.6 ")[0]
        section["cfd_backup_rules"], section["cfd_backup_rule_terms"] = backups.split("| Term column |")
        replacements = {
            "cfd_rate_schedules": ("schedule_key", {"schedule_id"}),
            "cfd_rates": ("rate_key", "schedule_key", {"rate_id", "schedule_id"}),
            "cfd_rate_terms": ("rate_key", {"rate_term_id", "rate_id"}),
            "cfd_backup_rules": ("backup_rule_key", "schedule_key", "rate_key", {"backup_rule_id", "schedule_id", "rate_id"}),
            "cfd_backup_rule_terms": ("backup_rule_key", {"backup_rule_term_id", "backup_rule_id"}),
            "cfd_governing_provisions": ("provision_key", "schedule_key", "rate_key", {"provision_id", "schedule_id", "rate_id"}),
        }
        for table, content in section.items():
            sql_columns = re.findall(r"^\| `([a-z_]+)` \|", content, re.M)
            *prefix, dropped = replacements[table]
            expected = (*prefix, *(column for column in sql_columns if column not in dropped))
            self.assertEqual(expected, TABLE_FIELDS[table], table)
            identity = {
                "cfd_rate_schedules": "schedule_id",
                "cfd_rates": "rate_id",
                "cfd_rate_terms": "rate_term_id",
                "cfd_backup_rules": "backup_rule_id",
                "cfd_backup_rule_terms": "backup_rule_term_id",
                "cfd_governing_provisions": "provision_id",
            }[table]
            self.assertEqual(tuple(column for column in sql_columns if column != identity),
                             SQL_FIELDS[table], table)


if __name__ == "__main__":
    unittest.main()
