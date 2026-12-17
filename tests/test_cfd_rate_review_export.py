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
        self.last_context = json.loads((directory / "out/review_context.json").read_text())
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
        self.assertEqual(rows["cfd_rates"][0]["nost_type_id"], 1)
        for field in ("backup_tax_rate", "backup_tax_unit", "backup_tax_qty", "backup_tax_amount"):
            self.assertNotIn(field, rows["cfd_rates"][0])
            self.assertNotIn(field, manifest["table_columns"]["cfd_rates"])
            self.assertNotIn(f"[{field}]", sql)
        self.assertIn("[nost_type_id]", sql)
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

    def test_explicit_nost_type_is_preserved(self):
        value = review()
        value["cfd_rates"][0]["nost_type_id"] = 2
        _, rows, _ = self.run_export(value)
        self.assertEqual(rows["cfd_rates"][0]["nost_type_id"], 2)

    def test_districtwide_area_is_explicit_and_canonical(self):
        value = review()
        value["cfd_schedules"][0]["cfd_area"] = "District-wide"
        _, rows, _ = self.run_export(value)
        self.assertEqual(rows["cfd_schedules"][0]["cfd_area"], "districtwide")

        value["cfd_schedules"][0]["cfd_area"] = None
        value["review_context"]["schedule_facts"] = [{
            "schedule_key": "s1", "area_scope": "districtwide"
        }]
        _, rows, _ = self.run_export(value)
        self.assertEqual(rows["cfd_schedules"][0]["cfd_area"], "districtwide")

        value["review_context"]["schedule_facts"][0]["area_scope"] = "uncertain"
        _, rows, _ = self.run_export(value)
        self.assertIsNone(rows["cfd_schedules"][0]["cfd_area"])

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

    def test_rejects_removed_backup_fields(self):
        for field in ("backup_tax_rate", "backup_tax_unit", "backup_tax_qty", "backup_tax_amount"):
            with self.subTest(field=field):
                value = review()
                value["cfd_rates"][0][field] = None
                with self.assertRaisesRegex(ValueError, "unsupported fields"):
                    self.run_export(value)

    def test_numbered_classes_keep_distinct_ids_even_with_same_land_use(self):
        value = review()
        value["cfd_rates"][0].update({"class_id": "1", "class_land_use": "Single Family Residential Property"})
        second = {**value["cfd_rates"][0], "rate_key": "r2", "class_id": "2", "display_order": 2}
        value["cfd_rates"].append(second)
        value["review_context"]["evidence"] = [{
            "table_name": "cfd_rates", "record_key": f"r{number}", "field_name": "class_id",
            "page": 2, "quote": f"{number}. Single Family Residential Property",
        } for number in (1, 2)]
        _, rows, _ = self.run_export(value)
        self.assertEqual([rate["class_id"] for rate in rows["cfd_rates"]], ["1", "2"])
        self.assertEqual([rate["class_land_use"] for rate in rows["cfd_rates"]],
                         ["Single Family Residential Property"] * 2)
        self.assertFalse(any(issue.get("kind") in ("possible_class_id", "class_id_evidence")
                             for issue in self.last_context["issues"]))

    def test_numbered_land_use_without_id_gets_soft_flag_not_assigned_id(self):
        value = review()
        value["cfd_rates"][0]["class_land_use"] = "Single Family Residential Property"
        value["review_context"]["evidence"] = [{
            "table_name": "cfd_rates", "record_key": "r1", "field_name": "class_land_use",
            "page": 2, "quote": "2. Single Family Residential Property",
        }]
        _, rows, _ = self.run_export(value)
        self.assertIsNone(rows["cfd_rates"][0]["class_id"])
        self.assertEqual(self.last_context["issues"][0]["kind"], "possible_class_id")
        self.assertEqual(self.last_context["issues"][0]["quote"],
                         "2. Single Family Residential Property")

    def test_section_number_is_not_treated_as_class_id(self):
        value = review()
        value["cfd_rates"][0]["class_land_use"] = "Single Family Residential Property"
        value["review_context"]["evidence"] = [{
            "table_name": "cfd_rates", "record_key": "r1", "field_name": "class_land_use",
            "page": 2, "quote": "2. Procedures for Single Family Residential Property",
        }]
        manifest, rows, _ = self.run_export(value)
        self.assertIsNone(rows["cfd_rates"][0]["class_id"])
        self.assertEqual(manifest["table_counts"]["cfd_rates"], 1)
        self.assertFalse(any(issue.get("kind") == "possible_class_id"
                             for issue in self.last_context["issues"]))

    def test_populated_class_id_without_source_quote_gets_soft_flag(self):
        value = review()
        value["cfd_rates"][0].update({"class_id": "2", "class_land_use": "Single Family Residential Property"})
        _, rows, _ = self.run_export(value)
        self.assertEqual(rows["cfd_rates"][0]["class_id"], "2")
        self.assertEqual(self.last_context["issues"][0]["kind"], "class_id_evidence")

    def test_identifies_planning_area_and_bsf_without_sql_column(self):
        value = review()
        value["review_context"]["calculation_type_matches"] = [{
            "scope": "schedule", "schedule_keys": ["s1"], "code": "8",
            "reason": "Planning Area and floor-area band select the residential amount.",
            "page": 2, "quote": "Planning Area 1, less than 1,650",
        }]
        manifest, rows, _ = self.run_export(value)
        match = manifest["calculation_type_matches"][0]
        self.assertEqual(match["code"], "8")
        self.assertEqual(match["description"], "Planning Area and BSF")
        self.assertEqual(match["status"], "supported")
        self.assertNotIn("calculation_type_code", rows["cfd_schedules"][0])

    def test_conflicting_suggestion_becomes_unclassified(self):
        value = review()
        value["review_context"]["calculation_type_matches"] = [{
            "scope": "schedule", "schedule_keys": ["s1"], "code": "7",
            "reason": "Zone rate", "page": 2, "quote": "Zone 1",
        }]
        manifest, _, _ = self.run_export(value)
        match = manifest["calculation_type_matches"][0]
        self.assertIsNone(match["code"])
        self.assertEqual(match["status"], "conflict")
        self.assertIn("purpose conflicts", match["reason"])

    def test_missing_area_keeps_suggestion_visible_for_review(self):
        value = review()
        value["cfd_schedules"][0]["cfd_area"] = None
        value["review_context"]["calculation_type_matches"] = [{
            "scope": "schedule", "schedule_keys": ["s1"], "code": "8",
            "reason": "Planning Area and floor area select the amount.",
            "page": 2, "quote": "Planning Area 1",
        }]
        manifest, _, _ = self.run_export(value)
        match = manifest["calculation_type_matches"][0]
        self.assertEqual(match["code"], "8")
        self.assertEqual(match["status"], "needs_review")
        self.assertIn("No Planning Area designation", match["reason"])

    def test_charge_basis_conflict_becomes_unclassified(self):
        value = review()
        value["review_context"]["calculation_type_matches"] = [{
            "scope": "schedule", "schedule_keys": ["s1"], "code": "15",
            "reason": "Per acre", "page": 2, "quote": "per Acre",
        }]
        manifest, _, _ = self.run_export(value)
        self.assertIsNone(manifest["calculation_type_matches"][0]["code"])
        self.assertIn("per-acre", manifest["calculation_type_matches"][0]["reason"])

    def test_bsf_charge_basis_can_support_type_1_without_bands(self):
        value = review()
        value["cfd_schedules"][0]["cfd_area"] = None
        value["cfd_rates"][0]["min_sqft"] = None
        value["cfd_rates"][0]["max_sqft"] = None
        value["cfd_rates"][0]["max_tax_unit"] = "per building square foot"
        value["review_context"]["calculation_type_matches"] = [{
            "scope": "schedule", "schedule_keys": ["s1"], "code": "1",
            "reason": "Residential building square footage is the charge basis.",
            "page": 2, "quote": "per building square foot",
        }]
        manifest, _, _ = self.run_export(value)
        self.assertEqual(manifest["calculation_type_matches"][0]["code"], "1")

    def test_type_29_is_a_document_pair(self):
        value = review()
        value["cfd_schedules"].append({
            "schedule_key": "s2", "debt_id": 123, "rate_type_id": 2,
            "display_order": 2, "initial_roll_year": 2024,
            "backup_tax_flag": False,
        })
        value["cfd_rates"].append({
            "rate_key": "r2", "schedule_key": "s2", "display_order": 1,
            "max_tax_rate": "500", "max_tax_unit": "per unit",
            "backup_tax_flag": False,
        })
        value["review_context"]["calculation_type_matches"] = [{
            "scope": "document", "schedule_keys": ["s1", "s2"], "code": "29",
            "reason": "Facilities use BSF and Services use residential units.",
            "page": 2, "quote": "Facilities and Services",
        }]
        manifest, _, _ = self.run_export(value)
        matches = manifest["calculation_type_matches"]
        self.assertEqual([m["code"] for m in matches], [None, None, "29"])
        self.assertEqual(matches[-1]["scope"], "document")
        self.assertEqual(matches[-1]["status"], "supported")

    def test_type_29_conflict_is_visible(self):
        value = review()
        value["review_context"]["calculation_type_matches"] = [{
            "scope": "document", "schedule_keys": ["s1"], "code": "29",
            "reason": "Facilities and Services pair", "page": 2,
            "quote": "Facilities and Services",
        }]
        manifest, _, _ = self.run_export(value)
        match = manifest["calculation_type_matches"][-1]
        self.assertIsNone(match["code"])
        self.assertEqual(match["status"], "conflict")


if __name__ == "__main__":
    unittest.main()
