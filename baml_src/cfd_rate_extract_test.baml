test "Schedules own their Rates and evidence" {
    let review = ExtractCfdRateReview@spec("sample").parse(`
        {"schedules":[{
            "rate_type_id":1,"cfd_area":"districtwide","initial_roll_year":1995,
            "escalation_type_id":1,"escalation_rate":"0.02","backup_tax_flag":false,
            "facts":{"complex_escalation":false,"area_scope":"districtwide"},
            "evidence":[{"field_name":"escalation_type_id","page":2,
              "quote":"The Maximum Special Tax shall increase annually by 2%."}],
            "rates":[{"min_sqft":">1500","max_sqft":"unlimited","max_tax_rate":"0.60","max_tax_unit":"per building square foot",
              "backup_tax_flag":false,"facts":{"stated_rate_role":"maximum"},
              "pattern":{"selectors":["building_square_footage"],"charge_basis":"square_foot","page":2,
                "quote":"per building square foot"},"evidence":[]}]
        }],"issues":[]}
    `);
    assert.equal(review.schedules[0].rates[0].max_tax_rate, "0.60");
    assert.equal(review.schedules[0].rates[0].min_sqft, ">1500");
    assert.equal(review.schedules[0].rates[0].max_sqft, "unlimited");
    assert.equal(review.schedules[0].evidence[0].page, 2);
    assert.equal(review.schedules[0].facts.complex_escalation, false)
}

test "No escalation keeps its basis outside SQL" {
    let review = ExtractCfdRateReview@spec("sample").parse(`
        {"schedules":[{
            "rate_type_id":1,"escalation_type_id":0,"backup_tax_flag":false,
            "facts":{"complex_escalation":false,"no_escalation_basis":"inferred",
                     "no_escalation_reason":"The same assignment applies each year."},
            "evidence":[{"field_name":"escalation_type_id","page":4,
              "quote":"Each fiscal year the Maximum Special Tax shall be set by Table 1."}],
            "rates":[]
        }],"issues":[]}
    `);
    assert.equal(review.schedules[0].escalation_type_id, 0);
    assert.equal(review.schedules[0].facts.no_escalation_basis, "inferred")
}
