test "Schedule discovery has its own guidance, evidence and output schema" {
    let prompt = IdentifySchedules@spec("Check exceptions", "Sample text", "offline")
        .prompt()
        .text();
    assert.contains(prompt, "Check exceptions");
    assert.contains(prompt, "Sample text");
    assert.contains(prompt, "coverage");
    assert.equal(prompt.index_of("max_tax_rate"), null)
}

test "Mapped Rates receive both the Schedule evidence and the entire source" {
    let plan = IdentifySchedules@parse(
        `{"schedules":[{"levy":"Facilities","area":"North","escalation":null,"coverage":"All parcels","page":2,"quote":"Original provision"}],"uncertainties":[]}`,
    );
    let prompt = ExtractMappedRates@spec("Read", "Assignment rules", plan, "Full text", "offline")
        .prompt()
        .text();
    assert.contains(prompt, "Original provision");
    assert.contains(prompt, "Assignment rules");
    assert.contains(prompt, "Full text");
    assert.contains(prompt, "max_tax_rate")
}
