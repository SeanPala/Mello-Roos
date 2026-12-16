import json
import tempfile
import unittest
from pathlib import Path

from scripts.export_cfd_rate_review import FIELDS, MAX_SQFT, export


def review():
    return {
        "cfd_schedules": [{
            "schedule_key": "s1", "debt_id": 123, "rate_type_id": 1,
            "display_order": 1, "cfd_area": "Planning Area 1",
            "initial_roll_year": 2024, "escalation_type_id": 0,
            "backup_tax_flag": True, "backup_tax_type_text": "max(assigned, backup)",
        }],
        "cfd_rates": [{
            "rate_key": "r1", "schedule_key": "s1", "display_order": 1,
            "class_id": None, "min_sqft": 2100, "max_sqft": None,
            "max_tax_rate": "4137", "max_tax_unit": "per unit",
            "backup_tax_flag": True, "backup_tax_text": "max(assigned, backup)",
        }],
        "review_context": {"source_ref": "sample.pdf", "evidence": [], "issues": []},
    }


class ExportTests(unittest.TestCase):
    def run_export(self, value):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        directory = Path(temporary.name)
        source = directory / "review.json"
        source.write_text(json.dumps(value))
        manifest = export(source, directory / "out")
        rows = json.loads((directory / "out/sql_rows.json").read_text())
        sql = (directory / "out/inserts.sql").read_text()
        return manifest, rows, sql

    def test_two_table_projection_and_generated_ids(self):
        manifest, rows, sql = self.run_export(review())
        self.assertEqual(set(rows), set(FIELDS))
        self.assertEqual(rows["cfd_schedules"][0]["cfd_schedule_id"], -1)
        self.assertEqual(rows["cfd_rates"][0]["cfd_rate_id"], -1)
        self.assertEqual(rows["cfd_rates"][0]["cfd_schedule_id"], -1)
        self.assertEqual(rows["cfd_rates"][0]["debt_id"], 123)
        self.assertEqual(rows["cfd_rates"][0]["initial_roll_year"], 2024)
        self.assertEqual(rows["cfd_rates"][0]["max_sqft"], MAX_SQFT)
        self.assertEqual(rows["cfd_rates"][0]["max_tax_qty"], "1")
        self.assertIsNone(rows["cfd_rates"][0]["class_id"])
        self.assertIn("SET @schedule_1 = CONVERT(int, SCOPE_IDENTITY())", sql)
        self.assertIn("SET @rate_1 = CONVERT(int, SCOPE_IDENTITY())", sql)
        self.assertIn("[created_date]", sql)
        self.assertIn("SYSDATETIME()", sql)
        self.assertIn("INSERT INTO [dbo].[cfd_rates]", sql)
        self.assertIn("@schedule_1", sql)
        self.assertNotIn("[cfd_rate_id]", sql)
        self.assertEqual(manifest["unresolved_sql_required"], [])

    def test_lower_bound_and_unknowns_are_soft(self):
        value = review()
        value["cfd_schedules"][0]["rate_type_id"] = 0
        value["cfd_schedules"][0]["initial_roll_year"] = None
        value["cfd_schedules"][0]["escalation_type_id"] = None
        value["cfd_rates"][0]["min_sqft"] = None
        value["cfd_rates"][0]["max_sqft"] = 1649
        _, rows, _ = self.run_export(value)
        self.assertEqual(rows["cfd_rates"][0]["min_sqft"], 0)
        self.assertIsNone(rows["cfd_rates"][0]["initial_roll_year"])
        self.assertIsNone(rows["cfd_schedules"][0]["escalation_type_id"])

    def test_rejects_inconsistent_rate_year(self):
        value = review()
        value["cfd_rates"][0]["initial_roll_year"] = 2023
        with self.assertRaisesRegex(ValueError, "base year differs"):
            self.run_export(value)

    def test_trailing_zeroes_do_not_exceed_sql_scale(self):
        value = review()
        value["cfd_rates"][0]["max_tax_rate"] = "11830.00000000"
        _, rows, sql = self.run_export(value)
        self.assertEqual(rows["cfd_rates"][0]["max_tax_rate"], "11830")
        self.assertIn("N'11830'", sql)
        value["cfd_rates"][0]["max_tax_rate"] = "0.45500000"
        _, rows, _ = self.run_export(value)
        self.assertEqual(rows["cfd_rates"][0]["max_tax_rate"], "0.455")

    def test_nonzero_extra_digits_still_fail(self):
        value = review()
        value["cfd_rates"][0]["max_tax_rate"] = "11830.123456"
        with self.assertRaisesRegex(ValueError, "max_tax_rate exceeds decimal precision"):
            self.run_export(value)

    def test_rejects_old_six_table_output(self):
        value = review()
        value["cfd_rate_terms"] = []
        with self.assertRaisesRegex(ValueError, "only cfd_schedules"):
            self.run_export(value)


if __name__ == "__main__":
    unittest.main()
