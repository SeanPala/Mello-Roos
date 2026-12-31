test "Index proposals retain independent observations and scope decisions" {
    let report = RefineIndexEscalation@spec("sample", "{}", "[]", "offline").parse(`
        {"schedules":[
           {"schedule_key":"S1","status":"governing_index","reason":"Two quoted components.",
            "escalation_type_id":40,
            "evidence":[{"field_name":"escalation_type_id","page":3,
            "quote":"Adjust the maximum by the average of the two indexes."}],
            "indices":[
              {"family":"cpi","name":"CPI","period":"M12","candidate_series_ids":[],
               "evidence":[{"field_name":"period","page":5,"quote":"December CPI"}]},
              {"family":"enr_bci","name":"Building Cost Index","period":"M06",
               "candidate_series_ids":[],"evidence":[{"field_name":"period","page":6,
               "quote":"June Building Cost Index"}]}]},
           {"schedule_key":"S2","status":"non_index","reason":"Prepayment only.","evidence":[]},
           {"schedule_key":"S3","status":"unresolved","reason":"Missing attachment.","evidence":[]}
        ]}
    `);
    let first = report.schedules[0];
    assert.is_type<GoverningIndex>(first);
    if let rule: GoverningIndex = first {
        assert.equal(rule.escalation_type_id, 40);
        assert.equal(rule.indices[0].period, "M12");
        assert.equal(rule.indices[1].period, "M06");
    }
    let others = report.schedules.filter_map((schedule) -> {
        match (schedule) {
            let decision: NoIndexProposal => decision.status,
            _ => null,
        }
    });
    assert.equal(others, ["non_index", "unresolved"])
}

test "Index prompt includes the source, parent and frozen catalog without calling a model" {
    let preview =
        RefineIndexEscalation@spec("SOURCE_TEXT", "PARENT_REVIEW", "FROZEN_CATALOG", "offline");
    let text = preview.prompt().text();
    assert.contains(text, "SOURCE_TEXT");
    assert.contains(text, "PARENT_REVIEW");
    assert.contains(text, "FROZEN_CATALOG");
    assert.contains(text, "candidate_series_ids")
}
