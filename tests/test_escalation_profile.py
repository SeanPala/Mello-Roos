import unittest

from scripts.export_cfd_rate_review import escalation_profile, normalize_review, link_schedules


class EscalationTests(unittest.TestCase):
    fixed = "The Maximum Special Tax shall increase by two percent (2%) each Fiscal Year."

    def profile(self, clause=fixed, *, kind=1, rate="0.02", second=None, source=None, issues=None, **fields):
        schedules = [dict(schedule_key="s", rate_type_id=1, escalation_type_id=kind,
                          escalation_rate=rate, backup_tax_flag=False, **fields)]
        if second is not None:
            schedules.append({**schedules[0], "schedule_key": "t", **second})
        review = {
            "cfd_schedules": schedules,
            "cfd_rates": [dict(rate_key=s["schedule_key"] + "1", schedule_key=s["schedule_key"],
                               backup_tax_flag=False) for s in schedules],
            "review_context": dict(source_ref="sample", issues=issues or [], evidence=[
                dict(table_name="cfd_schedules", record_key=s["schedule_key"],
                     field_name="escalation_type_id", page=1, quote=clause) for s in schedules])
        }
        rows, _ = normalize_review(review)
        return escalation_profile(review, rows, source if source is not None else "<<<PAGE 1>>>\n" + clause)

    def test_same_rule_across_areas(self):
        self.assertTrue(self.profile(second=dict(cfd_area="Zone B", escalation_rate=".020"))["supported"])
        self.assertTrue(self.profile("The Maximum Special Tax shall not increase.", kind=0, rate=None)["supported"])

    def test_temporary_freeze_is_not_affirmative_no_escalation(self):
        clause = "The Maximum Special Tax shall not increase during the first fiscal year."
        self.assertFalse(self.profile(clause, kind=0, rate=None)["supported"])

    def test_bounded_percentage_keeps_method_and_independent_dates(self):
        for end, cutoff in [("2030-07-01", "through July 1, 2030"),
                            (None, "until the first series of bonds is issued")]:
            clause = f"The Maximum Special Tax shall increase 2% each July 1 beginning July 1, 2025 {cutoff}."
            fields = ["escalation_type_id", "escalation_start_date"]
            if end:
                fields.append("escalation_end_date")
            schedule = dict(rate_type_id=1, escalation_type_id=1, escalation_rate="0.02",
                            escalation_start_date="2025-07-01", escalation_end_date=end,
                            escalation_description=None if end else cutoff,
                            backup_tax_flag=False, facts=dict(complex_escalation=False),
                            evidence=[dict(field_name=f, page=1, quote=clause) for f in fields],
                            rates=[dict(facts={}, pattern={}, evidence=[], backup_tax_flag=False)])
            issues = [] if end else [dict(path="Schedule 1.escalation_end_date", detail=cutoff)]
            review = link_schedules(dict(schedules=[schedule], issues=issues), "test.pdf")
            rows, _ = normalize_review(review)
            row = rows["cfd_schedules"][0]
            self.assertEqual(row["escalation_type_id"], 1)
            self.assertEqual(row["escalation_start_date"], "2025-07-01")
            self.assertEqual(row["escalation_end_date"], end)
            self.assertIsNone(row["expiration_date"])
            if not end:
                self.assertEqual(row["escalation_description"], cutoff)
                profile = escalation_profile(review, rows, "<<<PAGE 1>>>\n" + clause)
                self.assertFalse(profile["supported"])

    def test_simple_rule_without_a_citation_becomes_unknown(self):
        for kind in (0, 1):
            model = dict(issues=[], schedules=[dict(facts={}, rates=[], evidence=[], escalation_type_id=kind)])
            review = link_schedules(model, "test.pdf")
            self.assertIsNone(review["cfd_schedules"][0]["escalation_type_id"])
            self.assertEqual(review["review_context"]["issues"][-1]["kind"], "missing_clause")

    def test_mixed_and_missing(self):
        for change in [dict(escalation_type_id=10), dict(escalation_rate="0.03"),
                       dict(escalation_start_date="2025-07-01")]:
            self.assertEqual(self.profile(second=change)["status"], "mixed")
        for change in [dict(kind=None), dict(rate=None), dict(rate="2"), dict(kind=0),
                       dict(escalation_rate_min=".01"), dict(escalation_series_id="CPI")]:
            self.assertEqual(self.profile(**change)["status"], "unresolved")

    def test_require_governing_clause_and_page(self):
        for change in [dict(source="<<<PAGE 2>>>\n" + self.fixed), dict(source=""),
                       dict(rate="0.03"), dict(issues=[dict(path="s.escalation_type_id")]),
                       dict(escalation_description="Greater of CPI or 2%"),
                       dict(clause=self.fixed[:-1], source="<<<PAGE 1>>>\n" + self.fixed[:-1] + " unless waived.")]:
            self.assertFalse(self.profile(**change)["supported"], change)
        for clause in ["The Maximum Special Tax shall increase annually by the lesser of CPI and 2%.",
                       "The Special Tax may be increased annually by 2%.",
                       "Bond costs shall increase annually by 2%.",
                       "The Special Tax shall increase annually by 2% then 3%."]:
            self.assertFalse(self.profile(clause)["supported"])
        self.assertFalse(self.profile("The Special Tax is $500.", kind=0, rate=None)["supported"])

    def test_explicit_prohibition_is_not_a_qualification(self):
        clause = "The Maximum Annual Special Tax is not subject to escalation."
        self.assertTrue(self.profile(clause, kind=0, rate=None)["supported"])
        self.assertFalse(self.profile(clause[:-1] + " until 2030.", kind=0, rate=None)["supported"])

    def inferred(self, clauses, reason="The same assignment applies without periodic adjustment."):
        schedule = dict(rate_type_id=1, escalation_type_id=0, backup_tax_flag=False,
                        facts=dict(complex_escalation=False, no_escalation_basis="inferred",
                                   no_escalation_reason=reason),
                        evidence=[dict(field_name="escalation_type_id", page=i, quote=q)
                                  for i, q in enumerate(clauses, 1)],
                        rates=[dict(facts={}, pattern={}, evidence=[], backup_tax_flag=False)])
        return link_schedules(dict(schedules=[schedule], issues=[]), "sample.pdf")

    def test_inferred_apn_and_annual_table_rules(self):
        for clauses in [
            ["The Administrator shall assign the Maximum Special Tax to the Original Parcels as provided on Attachment 1."],
            ["The Administrator shall assign the Maximum Annual Special Tax to the Taxable Original Parcels from Attachment 1."],
            ["Each Fiscal Year, each parcel shall be subject to an Assigned Annual Special Tax in accordance with Table 1.",
             "In each Fiscal Year, the Backup Annual Special Tax shall be calculated per Lot."],
        ]:
            with self.subTest(clauses=clauses):
                review = self.inferred(clauses)
                rows, context = normalize_review(review)
                self.assertEqual(context['issues'], [])
                self.assertEqual(context['schedule_facts'][0]['no_escalation_basis'], 'inferred')
                self.assertNotIn('no_escalation_basis', rows['cfd_schedules'][0])
                source = '\n'.join(f'<<<PAGE {i}>>>\n{q}' for i, q in enumerate(clauses, 1))
                profile = escalation_profile(review, rows, source)
                self.assertEqual((profile['type_id'], profile['status'], profile['supported']), (0, 'single', True))
                self.assertFalse(escalation_profile(review, rows, source.replace(clauses[-1], ''))['supported'])

    def test_inference_needs_governing_rule(self):
        for clause in ["Maximum Special Tax $1,234.", self.fixed,
                       "The Maximum Special Tax shall not increase during the first year.",
                       "Each fiscal year the Maximum Special Tax shall be adjusted annually by CPI."]:
            review = self.inferred([clause])
            self.assertIsNone(review['cfd_schedules'][0]['escalation_type_id'])
        review = self.inferred(["Each year the Maximum Special Tax shall be set by Table 1."], reason=None)
        self.assertIsNone(review['cfd_schedules'][0]['escalation_type_id'])

    def exception_profile(self, clause, *, kind=None, exception="discretionary", backup=False):
        schedule = dict(rate_type_id=2, escalation_type_id=kind, backup_tax_flag=backup,
                        facts=dict(complex_escalation=True, escalation_exception=exception),
                        evidence=[dict(field_name="escalation_type_id", page=1, quote=clause)],
                        rates=[dict(facts={}, pattern={}, evidence=[], backup_tax_flag=backup)])
        review = link_schedules(dict(schedules=[schedule], issues=[]), "test.pdf")
        rows, _ = normalize_review(review)
        profile = escalation_profile(review, rows, "<<<PAGE 1>>>\n" + clause)
        self.assertFalse(profile["supported"])
        self.assertNotIn("escalation_exception", rows["cfd_schedules"][0])
        return profile

    def test_discretionary_authority_and_conditional_stage(self):
        for clause in [
            "Tax Escalation Factor means a factor not to exceed 4 percent, determined by the Administrator.",
            "After ten mandatory increases the maximum may increase up to 2% only if necessary.",
            "The maximum may increase by $25 if needed to pay for maintenance.",
        ]:
            profile = self.exception_profile(clause, kind=1)
            self.assertEqual(profile["status"], "discretionary")
            self.assertIsNone(profile["type_id"])
        profile = self.exception_profile("The maximum may increase by the lesser of CPI or 5%.", kind=12)
        self.assertEqual((profile["status"], profile["type_id"]), ("discretionary", 12))

    def test_backup_and_levy_alone_never_establish_discretion(self):
        for clause in ["", "If necessary, the Backup Special Tax may increase by 2%.",
                       "The alternate tax may be increased if revenues fall short.",
                       "If needed, increase the levy up to the maximum.",
                       "The fallback tax may increase to cover a shortfall. " + self.fixed]:
            self.assertEqual(self.exception_profile(clause, backup=True)["status"], "unresolved")
        self.assertEqual(self.exception_profile("The backup applies on subdivision. "
            "The maximum may increase annually by up to 4%.", backup=True)["status"], "discretionary")

    def test_successive_mandatory_formulas_remain_staged(self):
        self.assertEqual(self.exception_profile("2% annually for ten years, then 3% annually.",
                                               exception="staged")["status"], "staged")

    def test_land_use_coverage_reset_is_not_discretionary_escalation(self):
        # CMFA 2019-3 (Milestone), sections C, D and H.
        reset = ("If a prepayment is not received, the Base Special Tax in the area affected "
                 "by the Land Use Change shall be increased proportionately until Required Coverage is restored.")
        for text in [reset, "The maximum cannot be increased because of Land Use Changes that may occur.",
                     "Public Facilities Requirements shall increase each January by 2% or as determined by the Board.",
                     "The prepayment amount may be adjusted to maintain required coverage."]:
            with self.subTest(text=text):
                self.assertEqual(self.exception_profile(text)["status"], "unresolved")
        self.assertEqual(self.exception_profile(reset + " The maximum may increase annually by up to 4%.")
                         ["status"], "discretionary")
        schedule = dict(rate_type_id=1, backup_tax_flag=False, escalation_type_id=1,
                        escalation_rate="0.02", escalation_start_date="2020-07-01",
                        facts=dict(complex_escalation=True, escalation_exception="discretionary"),
                        evidence=[dict(field_name="escalation_type_id", page=page, quote=q)
                                  for page, q in [(6, self.fixed), (8, reset)]],
                        rates=[dict(facts={}, pattern={}, evidence=[], backup_tax_flag=False)])
        review = link_schedules(dict(schedules=[schedule], issues=[]), "milestone.pdf")
        rows, _ = normalize_review(review)
        result = escalation_profile(review, rows, None)
        self.assertEqual((result["status"], result["type_id"]), ("single", 1))
        self.assertFalse(result["supported"])

    def test_unsplit_legacy_class_rules_require_correction(self):
        with self.assertRaisesRegex(ValueError, "separate Schedules"):
            self.exception_profile("Classes A and B increase at different rates.", exception="class_specific")

    def test_same_area_and_purpose_preserve_independent_class_rules(self):
        def schedule(kind, rate, clause, *classes):
            return dict(rate_type_id=2, cfd_area="districtwide", escalation_type_id=kind,
                        escalation_rate=rate, backup_tax_flag=False, facts=dict(complex_escalation=False),
                        evidence=[dict(field_name="escalation_type_id", page=1, quote=clause)],
                        rates=[dict(class_name=name, max_tax_rate=price, backup_tax_flag=False,
                                    facts={}, pattern={}, evidence=[]) for name, price in classes])

        schedules = [
            schedule(1, "0.02", "Classes A and B increase by 2% annually.", ("A", "200"), ("B", "300")),
            schedule(1, "0.03", "Class C increases by 3% annually.", ("C", "200")),
            schedule(10, None, "Class D increases by CPI annually.", ("D", "400")),
        ]
        review = link_schedules(dict(schedules=schedules, issues=[]), "same-area.pdf")
        rows, context = normalize_review(review)
        self.assertEqual([(s["escalation_type_id"], s["escalation_rate"]) for s in rows["cfd_schedules"]],
                         [(1, "0.02"), (1, "0.03"), (10, None)])
        self.assertEqual([(r["class_name"], r["cfd_schedule_id"]) for r in rows["cfd_rates"]],
                         [("A", -1), ("B", -1), ("C", -2), ("D", -3)])
        self.assertEqual([(a["record_key"], a["quote"]) for a in context["evidence"]],
                         [(f"S{i}", s["evidence"][0]["quote"]) for i, s in enumerate(schedules, 1)])
        self.assertEqual(escalation_profile(review, rows, None)["status"], "mixed")
