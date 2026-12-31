test "Literal prompt edits preserve the generated output schema" {
    let instructions = "Inspect the footnote";
    let rules = "Keep $100 and \`A\` literal";
    let rendered = PreviewConfigured(instructions, rules, "Synthetic document");
    assert.contains(rendered, instructions);
    assert.contains(rendered, rules);
    assert.contains(rendered, "RMA text: Synthetic document");
    assert.contains(rendered, "max_tax_rate")
}

test "Configured replay accepts saved answers without using an inference client" {
    let result = ReplayConfigured(`{"schedules":[],"issues":[]}`);
    assert.equal(result.schedules.length(), 0)
}

test "Proposal can abstain while retaining its explanation" {
    let proposal = ProposeReview@parse(
        `{"review":null,"reason":"No class assignment","changes":[]}`,
    );
    assert.equal(proposal.review, null);
    assert.equal(proposal.reason, "No class assignment")
}

test "Table reader can render a PDF input without sending it" {
    let page = pdf.from_base64("JVBERi0xLjQK", "application/pdf");
    let request = ReadPrintedTable@spec(page, "offline").build_request();
    assert.contains(request.body, "JVBERi0xLjQK")
}
