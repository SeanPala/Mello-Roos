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
