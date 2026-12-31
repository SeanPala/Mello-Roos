function RunSchedules(
    guidance: string,
    rma_text: string,
    model: string,
    client: ai.Client? = null,
) -> WorkflowAnswer<ScheduleMap> {
    run_metered(IdentifySchedules@spec(guidance, rma_text, model), client)
}

function RunRates(
    instructions: string,
    rules: string,
    schedule_map: ScheduleMap,
    rma_text: string,
    model: string,
    client: ai.Client? = null,
) -> WorkflowAnswer<CfdRateTableReview> {
    run_metered(
        ExtractMappedRates@spec(instructions, rules, schedule_map, rma_text, model),
        client,
    )
}
