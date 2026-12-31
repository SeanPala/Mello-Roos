class WorkflowAnswer<T> {
    value: T,
    usage: ai.events.ModelUsage[],
}

// Keep reported usage separate from the candidate sent to normalization.
// Never emit the HTTP journal, request headers or credentials.
function run_metered<T>(spec: ai.FunctionSpec<T>, client: ai.Client?) -> WorkflowAnswer<T> {
    let result = ai.Agent.new(client = client).run(spec);
    WorkflowAnswer<T> {
        value: result.value,
        usage: result.usage,
    }
}

function PreviewConfigured(instructions: string, rules: string, rma_text: string) -> string
    throws reflect.errors.CompilationError
        | ai.errors.PromptRenderError
        | baml.errors.InvalidArgument
        | baml.errors.Io
        | baml.errors.ParseError
        | ai.errors.InvalidRequest
{
    ExtractConfigured@spec(instructions, rules, rma_text, "preview")
        .prompt()
        .text()
}

function ReplayConfigured(reply: string) -> CfdRateTableReview throws baml.errors.ParseError {
    ExtractConfigured@parse(reply)
}

function RunConfigured(
    instructions: string,
    rules: string,
    rma_text: string,
    model: string,
) -> WorkflowAnswer<CfdRateTableReview> {
    run_metered(
        ExtractConfigured@spec(instructions, rules, rma_text, model),
        null,
    )
}

function RunProposal(
    instructions: string,
    rules: string,
    rma_text: string,
    candidates: string,
    task: "refinement" | "reconciliation",
    model: string,
) -> WorkflowAnswer<WorkflowProposal> {
    run_metered(
        ProposeReview@spec(instructions, rules, rma_text, candidates, task, model),
        null,
    )
}

function RunChargeCheck(context: string, model: string) -> WorkflowAnswer<ChargeCheck[]> {
    run_metered(CheckChargeBasis@spec(context, model), null)
}

function RunTableReader(base64: string, model: string) -> WorkflowAnswer<PrintedAssignment[]> {
    let document = pdf.from_base64(base64, "application/pdf");
    run_metered(ReadPrintedTable@spec(document, model), null)
}

function RunSuggestion(
    instructions: string,
    rules: string,
    request: string,
    example: string,
    model: string,
) -> WorkflowAnswer<InstructionProposal[]> {
    run_metered(
        SuggestInstructionChange@spec(instructions, rules, request, example, model),
        null,
    )
}

function RunInventory(rma_text: string, model: string) -> WorkflowAnswer<SourceInventory> {
    run_metered(InventoryComparison@spec(rma_text, model = model), null)
}

function RunIndex(
    rma_text: string,
    review_json: string,
    catalog_json: string,
    model: string,
) -> WorkflowAnswer<IndexRefinementReport> {
    run_metered(
        RefineIndexEscalation@spec(rma_text, review_json, catalog_json, model),
        null,
    )
}
