namespace MelloRoos;

public sealed class PersonalExtractionModel(LlmProvider provider, string model, string apiKey)
{
    public LlmProvider Provider { get; } = provider;
    public string Model { get; } = model;
    internal string ApiKey { get; } = apiKey;
}

public sealed class PersonalModelRequestException(LlmProvider provider, string model) : Exception(
    $"The request to {VisionLlmClient.ProviderLabel(provider)} for {model} failed. Check your API key, model access, and quota.");
