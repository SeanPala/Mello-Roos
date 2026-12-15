import csv
import json
import re
import tempfile
import unittest
from pathlib import Path

from scripts.export_cfd_rate_review import TABLE_FIELDS, export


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
            self.assertEqual(set(tables), set(TABLE_FIELDS))
            self.assertEqual(tuple(tables["cfd_rate_schedules"][0]), TABLE_FIELDS["cfd_rate_schedules"])
            self.assertIsNone(tables["cfd_rate_schedules"][0]["other_purpose_text"])
            self.assertIsNone(tables["cfd_rates"][0]["selector_text"])
            self.assertEqual(context, sample_review()["review_context"])
            self.assertEqual(manifest["unresolved_sql_required"], [])
            self.assertEqual(manifest["table_columns"]["cfd_backup_rules"], list(TABLE_FIELDS["cfd_backup_rules"]))
            with (directory / "result/cfd_rates.csv").open(newline="") as handle:
                rate = next(csv.DictReader(handle))
            self.assertEqual(rate["selector_text"], "")
            self.assertEqual(rate["stated_rate_text"], "$1 per acre")
            with (directory / "result/cfd_backup_rules.csv").open(newline="") as handle:
                empty_table = csv.DictReader(handle)
                self.assertEqual(empty_table.fieldnames, list(TABLE_FIELDS["cfd_backup_rules"]))
                self.assertEqual(list(empty_table), [])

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


if __name__ == "__main__":
    unittest.main()
