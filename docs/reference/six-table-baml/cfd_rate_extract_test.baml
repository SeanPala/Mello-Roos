test "CFD review parses table rows and keeps examples optional" {
    let review = ExtractCfdRateReview@spec("RMA v2", "sample").parse(`
        {
          "cfd_rate_schedules": [
            {
              "schedule_key": "S1", "debt_id": null, "cfd_rate_type_id": 1,
              "area_scope": "districtwide", "cfd_area": null,
              "initial_roll_year": 1995, "escalation_kind": "fixed_percentage",
              "escalation_rate": "0.02", "termination_kind": null
            },
            {
              "schedule_key": "S2", "debt_id": null, "cfd_rate_type_id": 5,
              "other_purpose_text": "Open Space Special Tax",
              "area_scope": "districtwide", "cfd_area": null
            }
          ],
          "cfd_rates": [{
            "rate_key": "R1", "schedule_key": "S1", "display_order": 1,
            "class_designation": null, "class_name": "Maximum Building Tax Per Square Foot",
            "selector_text": null,
            "stated_rate_role": "maximum",
            "stated_rate_text": "$0.60 per building square foot through FY 1995-96",
            "maximum_rule_kind": "direct",
            "maximum_rule_text": null
          }],
          "cfd_rate_terms": [{
            "rate_key": "R1", "term_order": 1, "operation": "add",
            "amount": "0.60", "charge_basis": "per_building_square_foot",
            "quantity_definition": "Floor Area of Building"
          }],
          "cfd_backup_rules": [],
          "cfd_backup_rule_terms": [],
          "cfd_governing_provisions": [{
            "provision_key": "P0", "schedule_key": "S1", "rate_key": null,
            "provision_kind": "other",
            "applicability_text": "Annual Applied levy",
            "source_text": "Annual Tax on Buildings is the lesser of 87 percent of Annual Special Tax or the building maximum times Total Building Floor Area.",
            "calculation_status": "out_of_scope"
          }, {
            "provision_key": "P1", "schedule_key": "S1", "rate_key": null,
            "provision_kind": "exemption",
            "applicability_text": "UNOCAL Parcel",
            "source_text": "The UNOCAL Parcel shall be wholly exempt.",
            "calculation_status": "manual_review"
          }],
          "review_context": {
            "source_ref": "RMA v2", "review_status": "needs_review",
            "purposes": [
              {"schedule_key": "S1", "cfd_rate_type": "Facilities"},
              {"schedule_key": "S2", "cfd_rate_type": "Other",
               "source_text": "Open Space Special Tax"}
            ],
            "evidence": [{
              "table_name": "cfd_rate_terms", "record_key": "R1:1",
              "page": 2, "quote": "$0.60 per building square foot"
            }],
            "issues": [
              {"path": "cfd_rate_schedules[S1].termination_kind",
               "kind": "missing", "detail": "No end condition is stated."},
              {"path": "cfd_rate_schedules[S2].initial_roll_year",
               "kind": "missing", "detail": "Base fiscal period is not supplied in this fixture."}
            ],
            "example_checks": [],
            "calculation_type_matches": [
              {"schedule_key": "S1", "code": null,
               "reason": "No approved catalog was supplied."},
              {"schedule_key": "S2", "code": null,
               "reason": "No approved catalog was supplied."}
            ]
          }
        }
    `);
    assert.equal(review.cfd_rate_schedules[0].initial_roll_year, 1995);
    assert.equal(review.cfd_rate_terms[0].amount, "0.60");
    assert.equal(review.cfd_rates[0].selector_text, null);
    assert.equal(review.cfd_rates[0].stated_rate_role, "maximum");
    assert.equal(review.cfd_rates[0].maximum_rule_kind, "direct");
    assert.equal(
        review.cfd_governing_provisions[0].calculation_status,
        "out_of_scope",
    );
    assert.equal(review.review_context.purposes[1].cfd_rate_type, "Other");
    assert.equal(review.cfd_rate_schedules[1].cfd_rate_type_id, 5);
    assert.equal(
        review.cfd_rate_schedules[1].other_purpose_text,
        "Open Space Special Tax",
    );
    assert.equal(review.review_context.example_checks.length(), 0)
    assert.equal(review.review_context.calculation_type_matches.length(), 2)
}
