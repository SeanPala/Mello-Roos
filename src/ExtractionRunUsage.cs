using System.Text.RegularExpressions;

namespace MelloRoos;

public sealed record TokenUsage(int InputTokens, int OutputTokens, int CachedInputTokens = 0, int CacheWriteTokens = 0);

public sealed record ModelCallUsage(string Stage, string Provider, string Model, TokenUsage? Tokens, decimal? EstimatedCostUsd);
// Some successful HTTP responses are billed even when they contain no usable output.
internal sealed class EmptyModelOutputException(ModelResponse response) : Exception($"{response.Provider} returned no text content.")
{
    public ModelResponse Response { get; } = response;
}

public sealed record ProviderIssue(string Stage, string Provider, string Kind, string Message);
public sealed record ExtractionUsage(IReadOnlyList<ModelCallUsage> Calls, long? InputTokens, long? OutputTokens,
    decimal? EstimatedCostUsd, bool IsPartial);

public sealed class ExtractionRunUsage
{
    private readonly List<ModelCallUsage> calls = [];
    private readonly List<ProviderIssue> issues = [];
    public IReadOnlyList<ProviderIssue> Issues => issues;

    public void Record(string stage, ModelResponse response)
    {
        var model = response.ReturnedModel ?? response.RequestedModel;
        var estimate = response.Usage is { } tokens
            ? ModelPricing.Estimate(response.Provider, model, tokens, DateOnly.FromDateTime(DateTime.UtcNow))
            : null;
        calls.Add(new ModelCallUsage(stage, response.Provider, model, response.Usage, estimate));
    }

    public void RecordFailure(string stage, Exception error)
    {
        if (error is EmptyModelOutputException empty) Record(stage, empty.Response);
        if (error is ModelProviderException providerError)
        {
            var issue = new ProviderIssue(stage, providerError.Provider, providerError.Kind, providerError.Message);
            if (!issues.Contains(issue)) issues.Add(issue);
        }
    }

    public ExtractionUsage Snapshot()
    {
        var measured = calls.Where(call => call.Tokens is not null).ToArray();
        var priced = calls.Where(call => call.EstimatedCostUsd.HasValue).ToArray();
        return new ExtractionUsage(calls.ToArray(),
            measured.Length == 0 ? null : measured.Sum(call => (long)call.Tokens!.InputTokens),
            measured.Length == 0 ? null : measured.Sum(call => (long)call.Tokens!.OutputTokens),
            priced.Length == 0 ? null : priced.Sum(call => call.EstimatedCostUsd!.Value),
            priced.Length != calls.Count);
    }
}

public static partial class ModelPricing
{
    // Public standard per-million-token USD rates. Prefer the resolved model ID and
    // match only known model families and their dated snapshots.
    private sealed record Rates(decimal Input, decimal Output, decimal Cached, decimal CacheWrite = 0);

    [GeneratedRegex(@"-(?:20\d{2}-\d{2}-\d{2}|20\d{6})$")]
    private static partial Regex SnapshotSuffix();

    public static decimal? Estimate(string provider, string model, TokenUsage usage, DateOnly date)
    {
        var family = SnapshotSuffix().Replace(model, "");
        var rates = (provider, family) switch
        {
            // https://developers.openai.com/api/docs/pricing
            ("OpenAI", "gpt-6.3-astra") => new Rates(8m, 40m, .40m, 10m),
            ("OpenAI", "gpt-6.2-astra") => new Rates(4m, 20m, .20m, 5m),
            ("OpenAI", "gpt-6.2-sol") => new Rates(2m, 10m, .10m, 2.50m),
            ("OpenAI", "gpt-6.1-terra") => new Rates(1m, 5m, .05m, 1.25m),
            ("OpenAI", "gpt-6-luna") => new Rates(.05m, .50m, .005m, .0625m),
            ("OpenAI", "gpt-5" or "gpt-5.1") => new Rates(1.25m, 10m, .125m),
            ("OpenAI", "gpt-5-mini") => new Rates(.25m, 2m, .025m),
            ("OpenAI", "gpt-5-nano") => new Rates(.05m, .40m, .005m),
            ("OpenAI", "gpt-5.2") => new Rates(1.75m, 14m, .175m),
            ("OpenAI", "gpt-5.4") => new Rates(2.50m, 15m, .25m),
            ("OpenAI", "gpt-5.4-mini") => new Rates(.75m, 4.50m, .075m),
            ("OpenAI", "gpt-5.5") => new Rates(5m, 30m, .50m),
            ("OpenAI", "gpt-4o") => new Rates(2.50m, 10m, 1.25m),
            ("OpenAI", "gpt-4o-mini") => new Rates(.15m, .60m, .075m),
            ("OpenAI", "gpt-4.1") => new Rates(2m, 8m, .50m),
            ("OpenAI", "gpt-4.1-mini") => new Rates(.40m, 1.60m, .10m),
            // https://platform.claude.com/docs/en/about-claude/pricing
            ("Claude", "claude-sonnet-4" or "claude-sonnet-4-5" or "claude-sonnet-4-6") => new Rates(3m, 15m, .30m, 3.75m),
            ("Claude", "claude-haiku-4-5") => new Rates(1m, 5m, .10m, 1.25m),
            ("Claude", "claude-opus-4-5" or "claude-opus-4-6") => new Rates(5m, 25m, .50m, 6.25m),
            // https://ai.google.dev/gemini-api/docs/pricing
            ("Gemini", "gemini-3.6-flash") when date < new DateOnly(2027, 1, 1) => new Rates(.75m, 3.75m, .075m),
            ("Gemini", "gemini-3.6-flash") => new Rates(1.50m, 7.50m, .15m),
            ("Gemini", "gemini-2.5-flash") => new Rates(.30m, 2.50m, .03m),
            _ => null
        };

        if (rates is null) return null;
        // Long-context OpenAI rates for these models differ from their standard rates.
        if (provider == "OpenAI" && (family is "gpt-5.4" or "gpt-5.5") && usage.InputTokens > 272_000)
            return null;
        var uncached = Math.Max(0, usage.InputTokens - usage.CachedInputTokens - usage.CacheWriteTokens);
        return (uncached * rates.Input + usage.OutputTokens * rates.Output
            + usage.CachedInputTokens * rates.Cached + usage.CacheWriteTokens * rates.CacheWrite) / 1_000_000m;
    }
}

public sealed class ModelProviderException(string provider, string kind, string message) : Exception(message)
{
    public string Provider { get; } = provider;
    public string Kind { get; } = kind;

    public static ModelProviderException? FromStatus(string provider, int status, bool quotaExhausted = false)
    {
        if (quotaExhausted)
            return new(provider, "quota", $"{provider} API quota is exhausted for this credential. Check billing or the provider's quota settings.");
        if (status == 429)
            return new(provider, "rate_limit", $"{provider} rate-limited this request. Wait before retrying and check the provider's rate limits.");
        return null;
    }
}
