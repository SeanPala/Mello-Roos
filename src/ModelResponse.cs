namespace MelloRoos;

public sealed record ModelResponse(string Text, string Provider, string RequestedModel, string? ReturnedModel, TokenUsage? Usage = null)
{
    public ExtractionModel ForStage(string stage) => new(stage, Provider, RequestedModel, ReturnedModel);
}

public sealed record ExtractionModel(string Stage, string Provider, string RequestedModel, string? ReturnedModel);
