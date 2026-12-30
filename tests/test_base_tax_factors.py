import unittest

from scripts.export_cfd_rate_review import link_schedules, normalize_review


class BaseTaxFactors(unittest.TestCase):
    price = "The base tax for fiscal year 1988-89 is $0.234, per square foot"
    heading = "FACTOR (% of Base Tax)"

    def extract(self, label="Duplex", percent="90", source=None, **values):
        line = f"{label} {percent}%"
        rate = dict(land_use=label, backup_tax_flag=False, max_tax_text=f"{percent}% of Base Tax",
                    facts=dict(stated_rate_role="base", source_rate_text="$0.234, per square foot"),
                    pattern=dict(charge_basis="square_foot", selectors=["land_use"]),
                    evidence=[dict(field_name="max_tax_rate", quote=self.price, page=1),
                              dict(field_name="max_tax_text", quote=line, page=2)])
        rate.update(values)
        schedule = dict(rate_type_id=1, initial_roll_year=1988, facts={}, evidence=[], rates=[rate])
        text = source or f"<<<PAGE 1>>>\n{self.price}\n<<<PAGE 2>>>\n{self.heading}\n{line}"
        review = link_schedules(dict(schedules=[schedule], issues=[]), "sample.pdf", text)
        rows, context = normalize_review(review)
        return rows["cfd_rates"][0], context

    def test_base_and_factor_on_different_pages(self):
        row, context = self.extract()
        self.assertEqual(row["max_tax_rate"], "0.234")
        self.assertEqual(row["max_tax_unit"], "square foot")
        self.assertEqual(row["max_tax_qty"], "1")
        self.assertEqual(row["max_tax_text"], "90% of Base Tax")

    def test_preserves_fractional_percent_without_calculating_a_rounded_price(self):
        row, _ = self.extract("Retirement facility unit", "16.67")
        self.assertEqual(row["max_tax_rate"], "0.234")
        self.assertEqual(row["max_tax_text"], "16.67% of Base Tax")
        self.assertEqual(row["initial_roll_year"], 1988)

    def test_conflicting_price_flagged_without_silent_replacement(self):
        row, context = self.extract(max_tax_rate="0.2106")
        self.assertEqual(row["max_tax_rate"], "0.2106")
        self.assertIn("base_tax_review", [i.get("kind") for i in context["issues"]])

    def test_no_recovery_from_unverified_or_unrelated_amounts(self):
        for text in ("", self.price.replace("0.234", "0.235"), "Annual increase 90%",
                     self.price.replace("per square foot", "per lot")):
            source = f"<<<PAGE 1>>>\n{text}\n<<<PAGE 2>>>\n{self.heading}\nDuplex 90%"
            with self.subTest(text=text):
                row, context = self.extract(source=source)
                self.assertIsNone(row["max_tax_rate"])
                self.assertIn("base_tax_review", [i.get("kind") for i in context["issues"]])

    def test_factor_must_match_category_and_source(self):
        for label, percent in [("Triplex", "90"), ("Duplex", "60")]:
            source = f"<<<PAGE 1>>>\n{self.price}\n<<<PAGE 2>>>\n{self.heading}\n{label} {percent}%"
            row, context = self.extract(source=source)
            self.assertIsNone(row["max_tax_rate"])
            self.assertIn("base_tax_review", [i.get("kind") for i in context["issues"]])

    def test_unit_in_category_does_not_reprice_a_square_foot_base(self):
        for label, percent in [("Apartment, per unit", "60"), ("Retirement facility unit", "16.67")]:
            with self.subTest(label=label):
                row, context = self.extract(label, percent, class_name=label, land_use=None,
                    class_description="Per unit", max_tax_unit="unit", max_tax_qty="1",
                    max_tax_text=f"{percent}% of annual Base Tax per unit",
                    pattern=dict(charge_basis="unit", selectors=["land_use"]))
                self.assertEqual(row["max_tax_unit"], "square foot")
                self.assertEqual(row["max_tax_text"], f"{percent}% of Base Tax")
                self.assertEqual(row["max_tax_rate"], "0.234")
                self.assertEqual(row["class_name"], label)
                self.assertIsNone(row["class_description"])
                self.assertEqual(context["rate_pattern_facts"][0]["charge_basis"], "square_foot")

    def test_separately_priced_unit_is_unchanged(self):
        row, context = self.extract("Apartment, per unit", "60", max_tax_rate="250",
                                    max_tax_unit="unit", max_tax_text=None)
        self.assertEqual(row["max_tax_unit"], "unit")
        self.assertEqual(row["max_tax_rate"], "250")
