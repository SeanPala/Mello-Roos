test "Rate readers limit class labels and allow null for repeated property uses" {
    let direct = ExtractCfdRateReview@spec("sample").prompt().text();
    let plan = ScheduleMap {
        schedules: [],
        uncertainties: [],
    };
    let staged = ExtractMappedRates@spec("Read", "Rules", plan, "sample", "offline")
        .prompt()
        .text();
    for (let prompt in [direct, PreviewConfigured("Read", "Rules", "sample"), staged]) {
        assert.contains(prompt, "Printed class designation (100 characters maximum)");
        assert.contains(prompt, "eligibility criteria (500 characters maximum)");
        assert.contains(prompt, "Use null when the label only repeats land_use");
        assert.contains(prompt, "the source gives no distinct designation");
    }
    assert.contains(direct, "grouped property uses");
    assert.contains(direct, "designation such as \"Class B\"")
}

test "Schedules own their Rates and evidence" {
    let review = ExtractCfdRateReview@spec("sample").parse(`
        {"schedules":[{
            "rate_type_id":1,"cfd_area":"districtwide","initial_roll_year":1995,
            "escalation_type_id":1,"escalation_rate":"0.02","backup_tax_flag":false,
            "facts":{"complex_escalation":false,"area_scope":"districtwide"},
            "evidence":[{"field_name":"escalation_type_id","page":2,
              "quote":"The Maximum Special Tax shall increase annually by 2%."}],
            "rates":[{"class_name":"Class A","land_use":"Detached","min_sqft":">1500","max_sqft":"unlimited","max_tax_rate":"0.60","max_tax_unit":"per building square foot",
              "backup_tax_flag":false,"facts":{"stated_rate_role":"maximum"},
              "pattern":{"selectors":["building_square_footage"],"charge_basis":"square_foot","page":2,
                "quote":"per building square foot"},"evidence":[]}]
        }],"issues":[]}
    `);
    assert.equal(review.schedules[0].rates[0].land_use, "Detached");
    assert.equal(review.schedules[0].rates[0].class_name, "Class A");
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

test "Index observation differs from the adjustment date" {
    let review = ExtractCfdRateReview@spec("sample").parse(`
        {"schedules":[{
            "rate_type_id":1,"escalation_type_id":12,"backup_tax_flag":false,
            "escalation_index_period":"M12","escalation_start_date":"2025-07-01",
            "facts":{"complex_escalation":false},
            "evidence":[{"field_name":"escalation_index_period","page":3,
                "quote":"the preceding December CPI"}],"rates":[]
        }],"issues":[]}
    `);
    assert.equal(review.schedules[0].escalation_index_period, "M12");
    assert.equal(review.schedules[0].escalation_index_year, null)
}

test "Allocation can vary within a single escalation rule" {
    let review = ExtractCfdRateReview@spec("sample").parse(`
        {"schedules":[{
            "rate_type_id":1,"escalation_type_id":1,"escalation_rate":"0.02","backup_tax_flag":false,
            "facts":{"complex_escalation":false},"evidence":[],
            "rates":[{"backup_tax_flag":false,"facts":{"allocation_required":true},
                "pattern":{"selectors":[],"charge_basis":"parcel"},
                "evidence":[{"field_name":"allocation_required","page":5,
                "quote":"The parent parcel maximum is divided equally among the units."}]},
                {"backup_tax_flag":false,"facts":{"allocation_required":false},
                "pattern":{"selectors":["property_status"],"charge_basis":"acre"},"evidence":[]}]
        }],"issues":[]}
    `);
    assert.equal(review.schedules[0].rates[0].facts.allocation_required, true);
    assert.equal(review.schedules[0].rates[1].facts.allocation_required, false);
    assert.equal(review.schedules[0].escalation_type_id, 1)
}

test "Conditional maximum increases are review facts" {
    let review = ExtractCfdRateReview@spec("sample").parse(`
        {"schedules":[{
            "rate_type_id":2,"escalation_type_id":null,"escalation_rate_max":"0.04",
            "backup_tax_flag":false,"facts":{"complex_escalation":true,
            "escalation_exception":"discretionary"},
            "evidence":[{"field_name":"escalation_type_id","page":2,
              "quote":"The Administrator may increase the maximum by up to 4% annually."}],
            "rates":[]
        }],"issues":[]}
    `);
    assert.equal(review.schedules[0].facts.escalation_exception, "discretionary");
    assert.equal(review.schedules[0].escalation_type_id, null)
}

test "A conditional alternative belongs only to the affected rate" {
    let review = ExtractCfdRateReview@spec("sample").parse(`
        {"schedules":[{
            "rate_type_id":1,"escalation_type_id":1,"escalation_rate":"0.02","backup_tax_flag":true,
            "facts":{"complex_escalation":false},"evidence":[],
            "rates":[
                {"backup_tax_flag":true,"backup_tax_text":"max(base, alternate)",
                 "facts":{"backup_basis":"inferred"},"pattern":{"selectors":["property_status"],"charge_basis":"unit"},
                 "evidence":[{"field_name":"backup_tax_flag","page":2,"quote":"The maximum is the higher of the base and the alternate tax."},
                             {"field_name":"backup_trigger","page":3,"quote":"If the development density decreases, apply the alternate tax."},
                             {"field_name":"backup_tax_text","page":3,"quote":"The alternate tax rate is $600 per acre."}]},
                {"backup_tax_flag":false,"facts":{},"pattern":{"selectors":["property_status"],"charge_basis":"acre"},"evidence":[]}
            ]
        }],"issues":[]}
    `);
    assert.equal(review.schedules[0].rates[0].facts.backup_basis, "inferred");
    assert.equal(review.schedules[0].rates[1].backup_tax_flag, false);
    assert.equal(review.schedules[0].backup_tax_flag, true);
    assert.equal(review.schedules[0].escalation_type_id, 1)
}
