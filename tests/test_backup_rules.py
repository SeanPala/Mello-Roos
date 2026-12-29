import unittest

from scripts.export_cfd_rate_review import link_schedules, normalize_review, escalation_profile


class BackupRules(unittest.TestCase):
    comparison = ("The Maximum Special Tax for Developed Property is the greater of "
                  "the Base Special Tax or the Maximum Special Tax determined pursuant to Section D.")
    trigger = ("If a land use change reduces debt coverage below the required coverage, "
               "the owner may prepay the shortfall.")
    formula = ("If no prepayment is received, the Base Special Tax for affected parcels shall be "
               "increased proportionately until required coverage is restored.")
    annual = "The Maximum Special Tax shall increase by 2% each July 1."

    def proposal(self, comparison=None, trigger=None, formula=None, named=False):
        evidence = [dict(field_name="backup_tax_flag", page=6, quote=comparison or self.comparison)]
        if not named:
            evidence.extend([dict(field_name="backup_trigger", page=7, quote=trigger or self.trigger),
                             dict(field_name="backup_tax_text", page=8, quote=formula or self.formula)])
        return dict(backup_tax_flag=True, backup_tax_text="max(base, alternate)", max_tax_rate="1750",
                    facts=dict(backup_basis="named" if named else "inferred"), evidence=evidence, pattern={})

    def check_rows(self, rates, expected, *, shared=False, source=None):
        if source is None:
            source = "".join(f"<<<PAGE {a['page']}>>>\n{a['quote']}\n" for a in rates[0]["evidence"])
        schedule = dict(backup_tax_flag=shared, rate_type_id=1, escalation_type_id=1, escalation_rate="0.02",
                        facts=dict(complex_escalation=False), rates=rates,
                        evidence=[dict(field_name="escalation_type_id", page=6, quote=self.annual)])
        review = link_schedules(dict(schedules=[schedule], issues=[]), "sample.pdf", source)
        rows, context = normalize_review(review)
        self.assertEqual([r["backup_tax_flag"] for r in rows["cfd_rates"]], expected)
        self.assertEqual(rows["cfd_schedules"][0]["backup_tax_flag"], any(expected))
        self.assertEqual(escalation_profile(review, rows, source)["type_id"], 1)
        for r, flag in zip(rows["cfd_rates"], expected):
            if not flag:
                self.assertIsNone(r["backup_tax_text"])
        return context

    def test_conditional_maximum_does_not_spread_to_other_classes(self):
        developed = self.proposal()
        other = dict(backup_tax_flag=False, facts={}, pattern={}, evidence=[])
        context = self.check_rows([developed,other], [True,False], shared=True)
        self.assertEqual(context["rate_facts"][0]["backup_basis"], "inferred")
        self.assertFalse(context["issues"])

    def test_recompute_each_schedule_after_rate_edits(self):
        review = dict(cfd_schedules=[dict(schedule_key="A", backup_tax_flag=True),
                                     dict(schedule_key="B", backup_tax_flag=False)],
                      cfd_rates=[dict(rate_key="R1", schedule_key="A", backup_tax_flag=False),
                                 dict(rate_key="R2", schedule_key="B", backup_tax_flag=True),
                                 dict(rate_key="R3", schedule_key="B", backup_tax_flag=False)],
                      review_context=dict(source_ref="edited", evidence=[], issues=[]))
        for expected in ([False, True], [False, False]):
            rows, _ = normalize_review(review)
            for data in (rows, review):
                self.assertEqual([s["backup_tax_flag"] for s in data["cfd_schedules"]], expected)
                self.assertEqual([r["backup_tax_flag"] for r in data["cfd_rates"]], [False, expected[1], False])
            review["cfd_rates"][1]["backup_tax_flag"] = False

    def test_alternative_pricing_on_a_different_trigger_and_named_rule(self):
        self.check_rows([self.proposal("The parcel maximum is the higher of the assigned and substitute taxes.",
                                      "Upon a density reduction below the approved plan, apply the substitute.",
                                      "The substitute tax rate equals $5,000 per acre.")], [True])
        rule = self.proposal("The Backup Special Tax applies to each residential parcel.", named=True)
        self.check_rows([rule], [True], shared=True)

    def test_require_all_three_clauses_on_the_correct_pages_for_each_rate(self):
        for i in range(3):
            rate = self.proposal()
            del rate["evidence"][i]
            self.check_rows([rate],[False])
        first, second = self.proposal(), self.proposal()
        second["evidence"][-1]["page"] = 7
        context = self.check_rows([first,second],[True,False])
        self.assertTrue(any(i["kind"] == "backup_review" for i in context["issues"]))

    def test_exclude_lookalikes_even_when_the_model_proposes_a_backup(self):
        for rate in [
            self.proposal("The Backup Special Tax does not apply to this class.", named=True),
            self.proposal("The Backup Special Tax shall not be applied to these parcels.", named=True),
            self.proposal("Backup Special Tax", named=True),
            self.proposal("The maximum is the greater of the unit and acreage prices.",
                          "If property is developed, use the table.", "Special Tax is $400 per acre."),
            self.proposal(formula="The Special Tax is increased proportionately up to the existing maximum."),
            self.proposal(formula="The Maximum Special Tax shall increase annually by 2%."),
            self.proposal(formula="The parent Maximum Special Tax is divided equally among successor lots."),
            self.proposal(formula="Expected Maximum Special Tax Revenues are recalculated for the district."),
            self.proposal(formula="The prepayment amount is multiplied by the remaining Special Tax."),
            self.proposal(formula="A separate contingent Special Tax of $100 per parcel applies."),
            self.proposal(formula="The Special Tax cannot be increased after occupancy."),
            self.proposal(formula="The tax rate increases by the greater of CPI or 2%."),
        ]:
            with self.subTest(evidence=rate["evidence"]):
                self.check_rows([rate], [False])

    def test_assigned_prices_survive_a_shared_comparison_in_a_mixed_schedule(self):
        clause = "The Backup Special Tax for an Assessor's Parcel of Developed Property shall equal $28,058 per Acre."
        backup = "$28,058 per Acre"
        prices = ["$1,574 per lot", "$787 per lot", "$1.38 per sq. ft. of Commercial Floor Area",
                  "$1,200 per Acre", "$300 per hotel room"]
        rates = []
        for price in prices:
            rate = self.proposal(clause, named=True)
            rate.update(max_tax_rate=None, max_tax_text=f"greater of {price} or {backup}", backup_tax_text=backup)
            rate["facts"].update(stated_rate_role="assigned", source_rate_text=price)
            rate["evidence"].append(dict(field_name="max_tax_rate", page=5, quote=price))
            rates.append(rate)
        rates[-1]["max_tax_text"] = f"higher of {backup} and {prices[-1]}"
        rates.extend(dict(max_tax_rate="28058", max_tax_unit="acre", backup_tax_flag=False,
                          facts={}, evidence=[], pattern={}) for _ in range(3))
        source = "<<<PAGE 5>>>\n" + "\n".join(prices) + "\n<<<PAGE 6>>>\n" + clause
        schedule = dict(backup_tax_flag=False, backup_tax_type_text=backup, rates=rates, facts={}, evidence=[])
        review = link_schedules(dict(schedules=[schedule], issues=[]), "sample.pdf", source)
        self.assertTrue(review["cfd_schedules"][0]["backup_tax_flag"])
        self.assertIsNone(review["cfd_schedules"][0]["backup_tax_type_text"])
        rows = review["cfd_rates"]
        self.assertEqual([r["max_tax_rate"] for r in rows], ["1574", "787", "1.38", "1200", "300"] + ["28058"]*3)
        self.assertEqual([r["backup_tax_flag"] for r in rows], [True]*5 + [False]*3)
        for i, r in enumerate(rows[:5]):
            self.assertEqual(r["max_tax_unit"], prices[i].split(" per ")[1].replace("sq. ft.", "square foot"))
            self.assertEqual(r["max_tax_qty"], "1")
            self.assertIsNone(r["max_tax_text"])
            self.assertEqual(r["backup_tax_text"], backup)
            self.assertEqual(review["review_context"]["rate_facts"][i]["maximum_rule_text"], rates[i]["max_tax_text"])

    def test_do_not_guess_missing_price_from_comparison(self):
        for role, price in [("applied", "$400 per unit"), ("base", "$400 per 100 square feet"),
                            ("assigned", "$500 per acre"), ("assigned", "$400 per unit plus fees")]:
            rate = self.proposal("The Backup Special Tax shall equal $500 per acre.", named=True)
            rate.update(max_tax_rate=None, max_tax_text=f"greater of {price} or $500 per acre",
                        backup_tax_text="$500 per acre")
            rate["facts"].update(stated_rate_role=role, source_rate_text=price)
            rate["evidence"].append(dict(field_name="max_tax_rate", page=5, quote=price))
            context = self.check_rows([rate], [True])
            self.assertTrue(any(i["kind"] == "primary_rate_review" for i in context["issues"]))

    def test_price_must_be_on_the_cited_page(self):
        clause = "The Backup Special Tax shall equal $500 per acre."
        rate = self.proposal(clause, named=True)
        rate.update(max_tax_rate=None, max_tax_text="greater of $400 per unit or $500 per acre",
                    backup_tax_text="$500 per acre")
        rate["facts"].update(stated_rate_role="base", source_rate_text="$400 per unit")
        rate["evidence"].append(dict(field_name="max_tax_rate", page=5, quote="$400 per unit"))
        context = self.check_rows([rate], [True], source=f"<<<PAGE 6>>>\n{clause}\n$400 per unit")
        self.assertTrue(any(i["kind"] == "primary_rate_review" for i in context["issues"]))
