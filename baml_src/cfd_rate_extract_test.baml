test "CFD review parses the two-table contract" {
    let review = ExtractCfdRateReview@spec("RMA v2", "sample").parse(`
        {
          "cfd_schedules": [{
            "schedule_key": "S1", "rate_type_id": 1, "cfd_area": "districtwide",
            "display_order": 1, "initial_roll_year": 1995,
            "escalation_type_id": 1, "escalation_rate": "0.02",
            "backup_tax_flag": false
          }],
          "cfd_rates": [{
            "rate_key": "R1", "schedule_key": "S1", "display_order": 1,
            "class_id": null, "class_name": "Maximum Building Tax Per Square Foot",
            "initial_roll_year": 1995, "max_tax_rate": "0.60",
            "max_tax_unit": "per building square foot", "max_tax_qty": "1",
            "backup_tax_flag": false
          }],
          "review_context": {
            "source_ref": "RMA v2", "evidence": [{
              "record_key": "R1", "field_name": "max_tax_rate",
              "page": 2, "quote": "$0.60 per building square foot"
            }], "issues": [],
            "rate_facts": [{"rate_key":"R1", "stated_rate_role":"maximum",
              "source_rate_text":"$0.60 per building square foot"}],
            "schedule_facts": [{"schedule_key":"S1", "first_levy_year":null,
              "base_year_evidence":"FY 1995-96", "area_scope":"districtwide"}],
            "calculation_type_matches": [{"scope":"schedule", "schedule_keys":["S1"],
              "code":"1", "reason":"Residential floor area selects the rate",
              "page":2, "quote":"per building square foot"}]
          }
        }
    `);
    assert.equal(review.cfd_schedules[0].initial_roll_year, 1995);
    assert.equal(review.cfd_schedules[0].cfd_area, "districtwide");
    assert.equal(review.cfd_rates[0].max_tax_rate, "0.60");
    assert.equal(review.cfd_rates[0].class_id, null);
    assert.equal(review.review_context.calculation_type_matches[0].code, "1");
    assert.equal(review.review_context.issues.length(), 0)
}
