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
        self.assertEqual(rows["cfd_schedules"][0]["backup_tax_flag"], shared and all(expected))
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
        self.assertEqual(context["issues"][0]["kind"], "backup_review")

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
