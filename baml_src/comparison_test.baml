test "Comparison inventory retains independent source scopes" {
    let inventory = InventoryComparison@spec("offline").parse(`
        {
                "reliable": false,
                "gaps": ["Zone 2 table unreadable"],
                "facts": [
                    { "kind":"rate", "area":"Zone 1", "levy":1, "class_name":"B",
                      "basis":"per unit", "min_sqft":1201, "max_sqft":1600,
                      "field":"max_tax_rate", "value":"1574", "page":4,
                      "quote":"Class B $1,574 per unit", "importance":"critical" }
                ]
            }
    `);
    assert.equal(inventory.reliable, false);
    assert.equal(inventory.facts.at(0)?.class_name, "B");
    assert.equal(inventory.facts.at(0)?.min_sqft, 1201);
    assert.equal(inventory.facts.at(0)?.basis, "per unit");
    assert.equal(inventory.gaps.length(), 1)
}
