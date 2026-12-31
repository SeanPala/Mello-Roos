import csv
import json
import tempfile
import unittest
from pathlib import Path

from scripts.export_cfd_rate_review import (
    CATALOG_PATH, FIELDS, MAX_SQFT, PATTERN_BASES, PATTERN_SELECTORS, export,
)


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
    def test_index_period_normalizes_supported_values_and_rejects_bad_codes(self):
        field = "escalation_index_period"
        value = review()
        schedule = value["cfd_schedules"][0]
        schedule.update(escalation_type_id=10, escalation_index_year=2024)
        for period in ("January through March", 2024, "M00", "M14", "Q06", "S04", "CPI", "FY"):
            schedule[field] = period
            _, rows, _ = self.run_export(value)
            self.assertIsNone(rows["cfd_schedules"][0][field])
            self.assertIsNone(self.linked["cfd_schedules"][0][field])
            warnings = [i for i in self.last_context["issues"] if i["kind"] == "index_period_review"]
            self.assertEqual(len(warnings), 1)
            self.assertIn(str(period), warnings[0]["detail"])
        for period, code in (("January", "M01"), (" sept. ", "M09"), ("December", "M12"),
                             ("Q1", "Q01"), ("first half", "S01"), ("m13", "M13"),
                             ("Q05", "Q05"), ("S03", "S03")):
            self.linked["cfd_schedules"][0][field] = period
            _, rows, sql = self.run_export(self.linked)
            self.assertEqual(rows["cfd_schedules"][0][field], code)
            self.assertEqual(self.linked["cfd_schedules"][0][field], code)
            self.assertIn(f"'{code}'", sql)
            self.assertFalse(any(i["kind"] == "index_period_review" for i in self.last_context["issues"]))

    def test_observation_period_checks_each_schedule_and_separates_effective_date(self):
        def schedule(kind, code, quote, series=None):
            return dict(rate_type_id=1, escalation_type_id=kind, escalation_index_period=code,
                        escalation_series_id=series, escalation_start_date="2025-07-01",
                        backup_tax_flag=False, facts={}, rates=[dict(backup_tax_flag=False,
                        facts={}, pattern={}, evidence=[])], evidence=[
                            dict(field_name="escalation_index_period", page=1, quote=quote)])
        clause = "Each July 1 use the change in the preceding December CPI."
        cases = [
            (schedule(11, "M12", clause), "M12"),
            (schedule(10, None, "December CPI"), "M12"),
            (schedule(10, "M13", "annual average CPI"), None),
            (schedule(10, "M13", "monthly annual average CPI"), "M13"),
            (schedule(13, "M07", clause), None),
            (schedule(10, "M07", "Each July 1"), None),
            (schedule(10, "M01", "January CPI"), None),  # absent from page
            (schedule(40, "M12", "December CPI and June index"), None),
            (schedule(30, "M06", "June construction cost index"), "M06"),
            (schedule(10, "M13", "annual average CPI", "CUUR0000SA0"), "M13"),
            (schedule(10, "M13", "annual average CPI", "CUUSA421SA0"), None),
            (schedule(10, "S03", "annual average CPI", "CUUSA421SA0"), "S03"),
            (schedule(19, "Q02", "second quarter index"), "Q02"),
            (schedule(12, None, "latest available CPI"), None),
            (schedule(10, "M12", "latest available CPI in December"), None),
            (schedule(10, "M03", "CPI published in March"), None),
            (schedule(10, "M02", "February CPI published in March"), "M02"),
            (schedule(10, "M06", "12-month average ending June"), None),
            (schedule(5, "M12", "December CPI"), None),
        ]
        source = ("<<<PAGE 1>>>\n" + clause + " December CPI and June index. "
                  "June construction cost index. monthly annual average CPI. second quarter index. "
                  "latest available CPI in December. February CPI published in March. "
                  "12-month average ending June.")
        _, rows, _ = self.run_export(dict(schedules=[s for s, _ in cases], issues=[]), source)
        self.assertEqual([s["escalation_index_period"] for s in rows["cfd_schedules"]],
                         [code for _, code in cases])
        self.assertEqual([i["path"] for i in self.last_context["issues"] if i["kind"] == "index_period_review"],
                         [f"Schedule {n}.escalation_index_period" for n, (_, code) in enumerate(cases, 1)
                          if code is None])
        self.assertTrue(all(s["escalation_index_year"] is None for s in rows["cfd_schedules"]))

    def test_only_index_methods_require_a_period(self):
        for kind in (0, 1, 5, 10, 11, 12, 13, 14, 19, 30, 31, 32, 33, 40):
            value = review()
            value["cfd_schedules"][0]["escalation_type_id"] = kind
            self.run_export(value)
            self.assertEqual(any(i["kind"] == "index_period_review"
                                 for i in self.last_context["issues"]), kind >= 10)

    def test_allocation_scope_counts_rates_across_and_within_schedules(self):
        clause = "Each successor lot receives its share of the parent maximum by taxable acreage."
        for flags, expected in [([True, True], "all"), ([True, False], "some"),
                                ([False, False], "none"), ([True, None], None),
                                ([None, False], None), ([True, None, False], "some")]:
            for separate in [False, True]:
                value = review()
                context = value["review_context"]
                context["rate_facts"] = []
                base = value["cfd_rates"].pop()
                for i, flag in enumerate(flags):
                    key = f"R{i}"
                    parent = "s1"
                    if separate and i:
                        parent = f"s{i+1}"
                        value["cfd_schedules"].append(dict(value["cfd_schedules"][0], schedule_key=parent))
                    value["cfd_rates"].append(dict(base, rate_key=key, schedule_key=parent,
                        min_sqft=None, max_tax_unit="parcel" if flag else "acre"))
                    context["rate_facts"].append(dict(rate_key=key, allocation_required=flag))
                    if flag:
                        context["evidence"].append(dict(table_name="cfd_rates",record_key=key,
                            field_name="allocation_required",page=5,quote=clause))
                manifest, rows, sql = self.run_export(value, "<<<PAGE 5>>>\n" + clause)
                self.assertEqual(manifest["allocation_scope"], expected)
                self.assertEqual(self.run_export(self.linked)[0]["allocation_scope"], expected)
                self.assertNotIn("allocation_required", sql)
                self.assertEqual(len(rows["cfd_rates"]), len(flags))

    def test_allocation_needs_rate_specific_support(self):
        value = review()
        value["review_context"]["rate_facts"] = [dict(rate_key="r1", allocation_required=True)]
        self.assertIsNone(self.run_export(value)[0]["allocation_scope"])
        value["cfd_rates"][0].update(max_tax_unit="per parcel", min_sqft=None)
        value["review_context"]["rate_pattern_facts"] = [dict(rate_key="r1", selectors=[],
            charge_basis="parcel", page=9, quote="Maximum special tax per original parcel")]
        value["review_context"]["rate_facts"][0]["allocation_required"] = False
        _, baseline, original_sql = self.run_export(value)
        for clause, expected in [
            ("calculate the percentage of the taxable Successor Parcel's square footage to the "
             "total square footage for all taxable Successor Parcels of the Original Parcel; then, "
             "multiply this percentage by the Maximum Special Tax assigned to the previous Original Parcel", "all"),
            ("Maximum Special Tax for the parent parcel shall be divided by the total number of dwelling units.", "all"),
            ("The levy is spread pro rata among parcels to meet annual costs. $120 per acre.", "none")]:
            manifest, rows, sql = self.run_export(value, "<<<PAGE 5>>>\n" + clause)
            self.assertEqual(manifest["allocation_scope"], expected)
            self.assertEqual(manifest["calculation_type_matches"][0]["code"], "18")
            self.assertEqual(rows, baseline)
            self.assertEqual(sql, original_sql)

    def test_saved_property_labels_merge_once_and_keep_class_identity(self):
        value = review()
        base = dict(value["cfd_rates"][0], min_sqft=None, land_use="Residential")
        value["cfd_rates"] = [
            dict(base, rate_key="a", class_land_use="Detached"),
            dict(base, rate_key="b", class_land_use="Attached"),
            dict(base, rate_key="c", class_land_use="Detached", max_tax_rate="20"),
            dict(base, rate_key="d", class_land_use=" ")]
        value["review_context"]["evidence"] = [
            dict(table_name="cfd_rates", record_key="a", field_name="class_land_use", quote="Detached", page=1)]
        for _ in range(2):
            _, rows, sql = self.run_export(value)
            for rates in (self.linked["cfd_rates"], rows["cfd_rates"], self.csv_rates):
                self.assertTrue(all("class_land_use" not in r for r in rates))
                self.assertEqual([r["land_use"] for r in rates], ["Detached", "Attached", "Detached", "Residential"])
            self.assertNotIn("[class_land_use]", sql)
            self.assertEqual([r["class_id"] for r in rows["cfd_rates"]], ["1", "2", "1", None])
            self.assertEqual(self.last_context["evidence"][0]["field_name"], "land_use")
            self.assertEqual(self.last_context["rate_facts"][0]["previous_land_use"], "Residential")
            value = self.linked
        value["cfd_rates"][0]["land_use"] = "Attached"
        self.assertEqual(self.run_export(value)[1]["cfd_rates"][0]["land_use"], "Attached")

    def test_grouped_use_needs_no_repeated_class_name(self):
        heading = ("Undeveloped Property, Taxable Owners Association Property, "
                   "Taxable Public Property, and Taxable Welfare Exemption Property")
        use = "Undeveloped, taxable owners association, taxable public and taxable welfare exemption property"
        rate = dict(land_use=use, class_name=None, backup_tax_flag=False, facts={},
                    pattern=dict(selectors=["land_use"], charge_basis="acre"),
                    evidence=[dict(field_name="land_use", page=1, quote=heading)])
        named = dict(rate, class_name="Class B",
                     evidence=[dict(field_name="class_name", page=2, quote="Class B: " + heading)])
        value = dict(schedules=[dict(rate_type_id=1, backup_tax_flag=False, facts={}, evidence=[],
                                     rates=[rate, named])], issues=[])
        _, rows, _ = self.run_export(value)
        for rates in (rows["cfd_rates"], self.linked["cfd_rates"]):
            self.assertEqual([r["class_name"] for r in rates], [None, "Class B"])
            self.assertEqual([r["class_id"] for r in rates], ["1", "2"])
            self.assertEqual([r["land_use"] for r in rates], [use, use])
        self.assertEqual(self.last_context["evidence"][0]["quote"], heading)

    def test_long_land_use_keeps_full_class_identity(self):
        value = review()
        base = value["cfd_rates"][0]
        prefix = "Single Family Residential " * 4
        uses = [prefix + "detached", prefix + "attached", prefix + "detached",
                "x" * 100, "x" * 600, None]
        value["cfd_rates"] = [
            dict(base, rate_key=f"R{i}", land_use=use, class_description="Lot A")
            for i, use in enumerate(uses, 11)]
        _, rows, sql = self.run_export(value)
        self.assertEqual([r["land_use"] for r in self.linked["cfd_rates"]], uses)
        rates = rows["cfd_rates"]
        self.assertEqual([r["class_id"] for r in rates[:3]], ["1", "2", "1"])
        self.assertEqual([r["land_use"] for r in rates], uses)
        self.assertEqual([r["land_use"] for r in self.csv_rates], uses[:-1] + [""])
        self.assertTrue(all(r["class_description"] == "Lot A" for r in rates))
        warnings = [i for i in self.last_context["issues"] if i["kind"] == "sql_shortening"]
        self.assertEqual([i["path"] for i in warnings],
                         [f"Rate {n}.land_use" for n in (1, 2, 3, 5)])
        self.assertIn(uses[0], warnings[0]["detail"])
        self.assertIn("x" * 97 + "...", warnings[-1]["detail"])
        self.assertIn("x" * 97 + "...", sql)
        self.assertIn("x" * 100, sql)
        self.assertNotIn(uses[0], sql)
        self.assertNotIn(uses[4], sql)
        self.assertEqual(self.run_export(self.linked)[1], rows)
        for rate in self.linked["cfd_rates"]:
            rate["land_use"] = "Single Family"
        self.assertIn("Single Family", self.run_export(self.linked)[2])
        self.assertFalse(any(i["kind"] == "sql_shortening" for i in self.last_context["issues"]))

    def test_land_use_still_requires_text(self):
        value = review()
        value["cfd_rates"][0]["land_use"] = 123
        with self.assertRaisesRegex(ValueError, "land_use"):
            self.run_export(value)

    def test_quantity_only_accepts_redundant_matching_units(self):
        for unit, text, expected in [('acre', '1 Acre', '1'), ('per unit', '1 Unit', '1'),
                                     ('per acre', '2.5 acres', '2.5')]:
            value = review()
            value['cfd_rates'][0].update(max_tax_qty=text, max_tax_unit=unit)
            _, rows, _ = self.run_export(value)
            self.assertEqual(rows['cfd_rates'][0]['max_tax_qty'], expected)
        for text in ['1 unit', 'acreage', '1 acre x A', '1-3 acres']:
            value = review()
            value['cfd_rates'][0].update(max_tax_qty=text, max_tax_unit='acre')
            with self.assertRaisesRegex(ValueError, 'max_tax_qty'):
                self.run_export(value)

    def test_focused_catalog_patterns_are_unique_and_well_formed(self):
        catalog = json.loads(CATALOG_PATH.read_text())
        signatures = set()
        for entry in catalog["types"]:
            patterns = entry.get("component_patterns", [])
            if entry["cfd_type"] in {"Facilities", "Services"}:
                self.assertTrue(patterns, entry["code"])
            for pattern in patterns:
                self.assertIn(pattern["charge_basis"], PATTERN_BASES)
                self.assertTrue(set(pattern["selectors"]) <= PATTERN_SELECTORS)
                signature = (entry["cfd_type"], tuple(sorted(pattern["selectors"])),
                             pattern["charge_basis"])
                self.assertNotIn(signature, signatures)
                signatures.add(signature)

    def run_export(self, value, source_text=None):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        directory = Path(temporary.name)
        source = directory / "review.json"
        source.write_text(json.dumps(value))
        manifest = export(source, directory / "out", source_text)
        rows = json.loads((directory / "out/sql_rows.json").read_text())
        self.linked = json.loads((directory / "out/linked_review.json").read_text())
        self.last_context = json.loads((directory / "out/review_context.json").read_text())
        with (directory / "out/cfd_rates.csv").open(newline="") as handle:
            self.csv_rates = list(csv.DictReader(handle))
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
        for field in ("class_land_use", "backup_tax_rate", "backup_tax_unit", "backup_tax_qty", "backup_tax_amount"):
            self.assertNotIn(field, rows["cfd_rates"][0])
            self.assertNotIn(field, manifest["table_columns"]["cfd_rates"])
            self.assertNotIn(f"[{field}]", sql)
        self.assertIn("[nost_type_id]", sql)
        self.assertEqual(rows["cfd_rates"][0]["class_id"], "1")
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

    def test_comparisons_become_inclusive_once(self):
        for lower, upper, expected in [
            (">1,500", "<2,000", (1501, 1999)),
            ("1500 <", "2000 >", (1501, 1999)),
            (">=1500", "<=2000", (1500, 2000)),
            ("=>1500", "=<2000", (1500, 2000)),
            ("1500 ≤", "2000 ≥", (1500, 2000)),
            ("≥1500", "≤2000", (1500, 2000)),
            (None, "<1500", (0, 1499)),
            (">1500", "unlimited", (1501, MAX_SQFT)),
            (None, None, (None, None)),
        ]:
            with self.subTest(lower=lower, upper=upper):
                value = review()
                value["cfd_rates"][0].update(min_sqft=lower, max_sqft=upper)
                for _ in range(2):
                    _, rows, _ = self.run_export(value)
                    rate = rows["cfd_rates"][0]
                    self.assertEqual((rate["min_sqft"], rate["max_sqft"]), expected)
                    value = self.linked
                    if expected[1] == MAX_SQFT:
                        self.assertEqual(value["cfd_rates"][0]["max_sqft"], "unlimited")

    def test_invalid_or_empty_square_footage_band_is_rejected(self):
        for lower, upper in [(">1500", "<1501"), ("<1500", "unlimited"), ("0", "<0")]:
            value = review()
            value["cfd_rates"][0].update(min_sqft=lower, max_sqft=upper)
            with self.assertRaises(ValueError):
                self.run_export(value)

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

    def test_unnumbered_classes_use_complete_definition(self):
        value = review()
        base = dict(value["cfd_rates"][0], class_name="Single Family")
        bands = [(None, 1499), (1500, 1999), (2000, 2499), (2500, None), (0, 1499)]
        value["cfd_rates"] = [dict(base, rate_key=f"r{i}", min_sqft=lo, max_sqft=hi)
                              for i, (lo, hi) in enumerate(bands)]
        value["cfd_rates"][-1].update(class_name=" single  FAMILY ", max_tax_rate="123")
        _, rows, sql = self.run_export(value)
        ids = [r["class_id"] for r in rows["cfd_rates"]]
        self.assertEqual(ids, ["1", "2", "3", "4", "1"])
        self.assertIn("N'4'", sql)
        self.assertFalse(any(i["kind"] == "class_id_evidence" for i in self.last_context["issues"]))

    def test_description_only_classes_survive_review_download_and_revalidation(self):
        value = review()
        base = dict(value["cfd_rates"][0], min_sqft=None, class_id="99")
        value["cfd_rates"] = [
            dict(base, rate_key="a", class_description="Lots under 1 acre"),
            dict(base, rate_key="b", class_description="Lots of 1 acre or more"),
            dict(base, rate_key="c", class_description="LOTS under 1 acre", max_tax_rate="10")]
        for _ in range(2):
            _, rows, _ = self.run_export(value)
            for result in [rows, self.linked]:
                self.assertEqual([r["class_id"] for r in result["cfd_rates"]], ["1", "2", "1"])
            value = self.linked

    def test_multi_rate_land_use_selector_supports_class_assignment(self):
        value = review()
        base = dict(value["cfd_rates"][0], min_sqft=None)
        value["cfd_rates"] = [
            dict(base, rate_key="a", land_use="Residential"),
            dict(base, rate_key="b", land_use="Commercial"),
            dict(base, rate_key="c", land_use="Commercial", max_tax_rate="20")]
        value["review_context"]["rate_pattern_facts"] = [
            dict(rate_key=k, selectors=["land_use"]) for k in "abc"]
        _, rows, _ = self.run_export(value)
        self.assertEqual([r["class_id"] for r in rows["cfd_rates"]], ["1", "2", "2"])
        value["review_context"]["rate_pattern_facts"] = []
        _, rows, _ = self.run_export(value)
        self.assertEqual([r["class_id"] for r in rows["cfd_rates"]], [None]*3)

    def test_other_criteria_and_repeated_definitions(self):
        value = review()
        base = dict(value["cfd_rates"][0], min_sqft=None, land_use="Single Family")
        value["cfd_rates"] = [
            dict(base, rate_key="a", class_description="Small lots"),
            dict(base, rate_key="b", class_description="Large lots"),
            dict(base, rate_key="c", class_description="Estate lots", class_id="88"),
            dict(base, rate_key="d", class_description="Estate lots"),
            dict(base, rate_key="e", land_use=None)]
        _, rows, _ = self.run_export(value)
        self.assertEqual([r["class_id"] for r in rows["cfd_rates"]],
                         ["1", "2", "3", "3", None])

    def test_source_designations_distinguish_classes_but_never_set_ids(self):
        value = review()
        base = dict(value["cfd_rates"][0], land_use="Single Family")
        value["cfd_rates"] = [
            dict(base, rate_key="a", class_name="Class 99", class_id="99"),
            dict(base, rate_key="b", class_name="Class B", class_id="B"),
            dict(base, rate_key="c", class_name="Class 99", class_id="100")]
        _, rows, _ = self.run_export(value)
        self.assertEqual([r["class_id"] for r in rows["cfd_rates"]], ["1", "2", "1"])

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

    def test_facilities_variant_keeps_mixed_rate_patterns(self):
        value = review()
        value["cfd_schedules"][0].update({
            "cfd_area": "districtwide", "escalation_type_id": 1,
            "escalation_rate": "0.02",
        })
        value["cfd_rates"].append({
            "rate_key": "r2", "schedule_key": "s1", "display_order": 2,
            "max_tax_rate": "13523.41", "max_tax_unit": "per acre",
            "land_use": "Undeveloped Property", "backup_tax_flag": False,
        })
        value["review_context"]["rate_pattern_facts"] = [
            {"rate_key": "r1", "selectors": ["building_square_footage", "property_status"],
             "charge_basis": "unit", "page": 2, "quote": "Developed Property by Building Square Footage"},
            {"rate_key": "r2", "selectors": ["property_status"], "charge_basis": "acre",
             "page": 3, "quote": "Undeveloped Property per Acre"},
        ]
        value["review_context"]["calculation_type_matches"] = [{
            "scope": "schedule", "schedule_keys": ["s1"], "code": "1",
            "reason": "Developed rates use BSF bands.", "page": 2,
            "quote": "Developed Property by Building Square Footage",
        }]
        manifest, _, _ = self.run_export(value)
        variant = manifest["variant_identification"]
        self.assertEqual(variant["status"], "identified")
        self.assertEqual(manifest["escalation_profile"]["type_id"], 1)
        self.assertEqual(len(variant["components"]), 2)
        self.assertEqual({component["calculation_type_code"] for component in variant["components"]},
                         {"1", "15"})
        self.assertEqual({c["charge_basis"] for c in variant["components"]}, {"unit", "acre"})
        self.assertEqual(self.last_context["variant_identification"], variant)
        self.assertIsNone(manifest["calculation_type_matches"][0]["code"])
        self.assertEqual(manifest["calculation_type_matches"][0]["status"], "conflict")

    def test_services_without_escalation_is_in_scope(self):
        value = review()
        value["cfd_schedules"][0]["rate_type_id"] = 2
        value["cfd_rates"][0].update({"min_sqft": None, "max_sqft": None})
        value["review_context"]["rate_pattern_facts"] = [{
            "rate_key": "r1", "selectors": [], "charge_basis": "unit",
            "page": 2, "quote": "Services Special Tax per unit",
        }]
        manifest, _, _ = self.run_export(value)
        self.assertEqual(manifest["variant_identification"]["status"], "identified")
        self.assertEqual(manifest["calculation_type_matches"][0]["code"], "2")
        self.assertEqual(manifest["variant_identification"]["components"][0]["calculation_type_code"], "2")

    def test_pattern_basis_conflict_requires_review(self):
        value = review()
        value["review_context"]["rate_pattern_facts"] = [{
            "rate_key": "r1", "selectors": ["building_square_footage"],
            "charge_basis": "acre", "page": 2, "quote": "per acre",
        }]
        manifest, _, _ = self.run_export(value)
        variant = manifest["variant_identification"]
        self.assertEqual(variant["status"], "needs_review")
        self.assertIn("conflicts with max_tax_unit", variant["reason"])

    def test_compound_charge_unit_requires_review(self):
        value = review()
        value["cfd_rates"][0]["max_tax_unit"] = "per unit or per acre"
        value["review_context"]["rate_pattern_facts"] = [{
            "rate_key": "r1", "selectors": ["building_square_footage"],
            "charge_basis": "unit", "page": 2, "quote": "per unit or per acre",
        }]
        manifest, _, _ = self.run_export(value)
        self.assertEqual(manifest["variant_identification"]["status"], "needs_review")
        self.assertIn("unresolved charge basis", manifest["variant_identification"]["reason"])

    def test_unmodeled_services_pattern_remains_unidentified(self):
        value = review()
        value["cfd_schedules"][0]["rate_type_id"] = 2
        value["review_context"]["rate_pattern_facts"] = [{
            "rate_key": "r1", "selectors": ["building_square_footage"],
            "charge_basis": "unit", "page": 2,
            "quote": "Services tax per unit by building square footage",
        }]
        value["review_context"]["calculation_type_matches"] = [{
            "scope": "schedule", "schedule_keys": ["s1"], "code": "2",
            "reason": "Services per unit", "page": 2,
            "quote": "Services tax per unit by building square footage",
        }]
        manifest, _, _ = self.run_export(value)
        variant = manifest["variant_identification"]
        self.assertEqual(variant["status"], "needs_review")
        self.assertIsNone(variant["components"][0]["calculation_type_code"])
        self.assertIn("no matching", variant["reason"])
        self.assertEqual(manifest["calculation_type_matches"][0]["status"], "needs_review")

    def test_index_escalation_preserves_rate_pattern(self):
        value = review()
        value["cfd_schedules"][0]["escalation_type_id"] = 10
        value["review_context"]["rate_pattern_facts"] = [
            dict(rate_key="r1", selectors=["building_square_footage"], charge_basis="unit",
                 page=1, quote="per unit by sqft")]
        manifest, _, _ = self.run_export(value)
        self.assertEqual(manifest["calculation_type_matches"][0]["code"], "1")
        self.assertEqual(manifest["escalation_profile"]["type_id"], 10)

    def test_unknown_purpose_or_escalation_requires_review(self):
        value = review()
        value["cfd_schedules"][0]["rate_type_id"] = 0
        manifest, _, _ = self.run_export(value)
        self.assertEqual(manifest["variant_identification"]["status"], "needs_review")
        value["cfd_schedules"][0]["rate_type_id"] = 1
        value["cfd_schedules"][0]["escalation_type_id"] = None
        manifest, _, _ = self.run_export(value)
        self.assertEqual(manifest["variant_identification"]["status"], "needs_review")

    def test_facilities_and_services_patterns_are_independent(self):
        value = review()
        value["cfd_schedules"].append({
            "schedule_key": "s2", "rate_type_id": 2, "display_order": 2,
            "escalation_type_id": 0, "backup_tax_flag": False,
        })
        value["cfd_rates"].append({
            "rate_key": "r2", "schedule_key": "s2", "display_order": 1,
            "max_tax_rate": "500", "max_tax_unit": "per unit", "backup_tax_flag": False,
        })
        value["review_context"]["rate_pattern_facts"] = [
            dict(rate_key="r1", selectors=["building_square_footage"], charge_basis="unit",
                 page=1, quote="per unit by sqft"),
            dict(rate_key="r2", selectors=[], charge_basis="unit", page=2, quote="per unit")]
        manifest, _, _ = self.run_export(value)
        self.assertEqual([m["code"] for m in manifest["calculation_type_matches"]], ["1", "2"])

    def test_nested_review_links_repeated_classes_and_evidence(self):
        def schedule(area, complex_rule):
            return dict(rate_type_id=3, backup_tax_flag=False, cfd_area=area,
                        facts=dict(complex_escalation=complex_rule), evidence=[],
                        rates=[dict(backup_tax_flag=False, max_tax_unit="per acre", class_name="Class A",
                                    evidence=[dict(field_name="class_name", page=1, quote="Class A")],
                                    facts={}, pattern=dict(selectors=["zone"], charge_basis="acre",
                                                           page=1, quote="Zone tax per acre"))])
        data = dict(schedules=[schedule("Zone A", True), schedule("Zone B", True)], issues=[])
        manifest, rows, _ = self.run_export(data)
        self.assertEqual([r["cfd_schedule_id"] for r in rows["cfd_rates"]], [-1, -2])
        self.assertEqual([r["cfd_rate_id"] for r in rows["cfd_rates"]], [-1, -2])
        self.assertEqual([r["class_id"] for r in rows["cfd_rates"]], ["1", "1"])
        self.assertEqual([e["record_key"] for e in self.last_context["evidence"]], ["R1", "R2"])
        self.assertEqual([m["code"] for m in manifest["calculation_type_matches"]], ["23", "23"])
        self.assertEqual(manifest["escalation_profile"]["status"], "complex")
        data["schedules"][0]["facts"]["complex_escalation"] = False
        self.assertEqual(self.run_export(data)[0]["escalation_profile"]["status"], "unresolved")

    def test_zone_schedule_with_unit_and_acre_components_has_no_whole_type(self):
        value = review()
        value["cfd_schedules"][0]["cfd_area"] = "Zone 1"
        value["cfd_rates"][0].update({"min_sqft": None, "max_sqft": None})
        value["cfd_rates"].append({
            "rate_key": "r2", "schedule_key": "s1", "display_order": 2,
            "max_tax_rate": "1200", "max_tax_unit": "per acre", "backup_tax_flag": False,
        })
        value["review_context"]["rate_pattern_facts"] = [
            {"rate_key": "r1", "selectors": ["zone"], "charge_basis": "unit",
             "page": 2, "quote": "Zone 1 per unit"},
            {"rate_key": "r2", "selectors": ["zone"], "charge_basis": "acre",
             "page": 2, "quote": "Zone 1 per acre"},
        ]
        value["review_context"]["calculation_type_matches"] = [{
            "scope": "schedule", "schedule_keys": ["s1"], "code": "6",
            "reason": "Zone selects the rate", "page": 2, "quote": "Zone 1",
        }]
        manifest, _, _ = self.run_export(value)
        self.assertEqual({component["calculation_type_code"] for component in
                          manifest["variant_identification"]["components"]}, {"6", "21"})
        self.assertIsNone(manifest["calculation_type_matches"][0]["code"])
        self.assertEqual(manifest["calculation_type_matches"][0]["status"], "conflict")


if __name__ == "__main__":
    unittest.main()
