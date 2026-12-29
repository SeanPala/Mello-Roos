"""Run the paired prompt test with CFD_LIVE_SCHEDULE_TESTS=1 and a configured API key."""
import json
import os
import subprocess
import unittest
from decimal import Decimal
from pathlib import Path

from scripts.export_cfd_rate_review import escalation_profile, link_schedules, normalize_review


# Condensed Val Verde School District CFD 87-1 p. 2, Table B-1.
CLASSES = [
    ("Single Family Detached", "363", "unit"),
    ("Single Family Attached", "164", "unit"),
    ("Multifamily", "138", "unit"),
    ("Commercial", "0.37", "square foot"),
    ("Industrial", "0.19", "square foot"),
    ("Undeveloped", "2750", "acre"),
]


def clauses(split):
    # The control changes only which classes receive the annual increase.
    yield (f"The Maximum Tax for Classes 1 to {5 if split else 6} increases by 2% "
           "on July 1, 1989 and each July 1 thereafter.")
    if split:
        yield "The Maximum Tax for Class 6 shall remain fixed at $2,750 per acre."


class ScheduleBoundaryTests(unittest.TestCase):
    def check_groups(self, model, split):
        review = link_schedules(model, "classes.pdf")
        rows, _ = normalize_review(review)
        schedules = rows["cfd_schedules"]
        self.assertEqual(len(schedules), 2 if split else 1)
        groups = {}
        for s in schedules:
            kind = s["escalation_type_id"]
            self.assertNotIn(kind, groups)
            groups[kind] = sorted(Decimal(r["max_tax_rate"]) for r in rows["cfd_rates"]
                                  if r["cfd_schedule_id"] == s["cfd_schedule_id"])
            if kind == 1:
                self.assertEqual(Decimal(s["escalation_rate"]), Decimal("0.02"))
        self.assertEqual(groups[1], sorted(Decimal(c[1]) for c in (CLASSES[:5] if split else CLASSES)))
        if split:
            self.assertEqual(groups[0], [Decimal("2750")])
        self.assertEqual(escalation_profile(review, rows, None)["status"], "mixed" if split else "single")

    def test_export_preserves_grouping_across_charge_bases(self):
        for split in (False, True):
            with self.subTest(split=split):
                schedules = []
                for i, quote in enumerate(clauses(split)):
                    classes = (CLASSES[:5] if i == 0 else CLASSES[5:]) if split else CLASSES
                    schedules.append(dict(rate_type_id=1, cfd_area="districtwide", backup_tax_flag=False,
                        escalation_type_id=0 if i else 1, escalation_rate=None if i else "0.02",
                        facts=dict(complex_escalation=False, no_escalation_basis="explicit" if i else None),
                        evidence=[dict(field_name="escalation_type_id", page=1, quote=quote)],
                        rates=[dict(class_name=name, max_tax_rate=price, max_tax_unit=unit,
                                    backup_tax_flag=False, facts={}, pattern={}, evidence=[])
                               for name, price, unit in classes]))
                self.check_groups(dict(schedules=schedules, issues=[]), split)

    @unittest.skipUnless(os.getenv("CFD_LIVE_SCHEDULE_TESTS") == "1", "Opt-in model calls")
    def test_live_shared_rule_and_explicit_exception(self):
        table = "\n".join(f"Class {n} {name} ${price} per {unit}"
                          for n, (name, price, unit) in enumerate(CLASSES, 1))
        for split in (False, True):
            with self.subTest(split=split):
                source = ("<<<PAGE 1>>>\nOne districtwide school facilities special tax. "
                          f"FY 1988-89 maximum rates.\n{table}\n" + " ".join(clauses(split)))
                expression = f"ExtractCfdRateReview({json.dumps(source)})"
                response = subprocess.check_output(
                    ["baml", "run", "-e", expression, "--output-format", "json"],
                    cwd=Path(__file__).resolve().parents[1], timeout=180)
                self.check_groups(json.loads(response), split)
