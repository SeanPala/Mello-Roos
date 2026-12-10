namespace MelloRoos;

/// <summary>Routes Table 1 vision and structure calls to Gemini, OpenAI, or Claude.</summary>
public static class VisionLlmClient
{
    public static async Task<ModelResponse> GenerateVisionJsonAsync(
        LlmProvider provider,
        string systemPrompt,
        string userPrompt,
        IReadOnlyList<(byte[] bytes, string mimeType)> images,
        string model,
        CancellationToken ct = default,
        PersonalExtractionModel? personalModel = null,
        ExtractionRunUsage? usage = null,
        string stage = "Table extraction")
    {
        if (personalModel is not null)
            return await WithPersonalKeyAsync(personalModel, systemPrompt, userPrompt, images, ct, usage, stage);

        Exception? lastError = null;
        foreach (var (attemptProvider, attemptModel) in LlmProviderFallback.Attempts(
                     provider, model, LlmExtractor.DefaultVisionModelFor))
        {
            try
            {
                return await GenerateVisionJsonOnceAsync(
                    attemptProvider, systemPrompt, userPrompt, images, attemptModel, ct);
            }
            catch (Exception ex) when (!ct.IsCancellationRequested)
            {
                usage?.RecordFailure(stage, ex);
                lastError = ex;
                if (HasMoreAttempts(provider, model, attemptProvider))
                {
                    Console.Error.WriteLine(
                        $"Vision LLM: {ProviderLabel(attemptProvider)} failed ({LlmProviderFallback.SummarizeError(ex)}); trying fallback...");
                }
            }
        }

        throw lastError ?? new InvalidOperationException("Vision LLM failed with no configured providers.");
    }

    public static async Task<ModelResponse> GenerateJsonAsync(
        LlmProvider provider,
        string systemPrompt,
        string userPrompt,
        string model,
        CancellationToken ct = default,
        PersonalExtractionModel? personalModel = null,
        ExtractionRunUsage? usage = null,
        string stage = "Table extraction")
    {
        if (personalModel is not null)
            return await WithPersonalKeyAsync(personalModel, systemPrompt, userPrompt, null, ct, usage, stage);

        Exception? lastError = null;
        foreach (var (attemptProvider, attemptModel) in LlmProviderFallback.Attempts(
                     provider, model, LlmExtractor.DefaultVisionModelFor))
        {
            try
            {
                return await GenerateJsonOnceAsync(
                    attemptProvider, systemPrompt, userPrompt, attemptModel, ct);
            }
            catch (Exception ex) when (!ct.IsCancellationRequested)
            {
                usage?.RecordFailure(stage, ex);
                lastError = ex;
                if (HasMoreAttempts(provider, model, attemptProvider))
                {
                    Console.Error.WriteLine(
                        $"Structure LLM: {ProviderLabel(attemptProvider)} failed ({LlmProviderFallback.SummarizeError(ex)}); trying fallback...");
                }
            }
        }

        throw lastError ?? new InvalidOperationException("Structure LLM failed with no configured providers.");
    }

    private static async Task<ModelResponse> WithPersonalKeyAsync(
        PersonalExtractionModel selection,
        string systemPrompt,
        string userPrompt,
        IReadOnlyList<(byte[] bytes, string mimeType)>? images,
        CancellationToken ct,
        ExtractionRunUsage? usage,
        string stage)
    {
        try
        {
            return images is null
                ? await GenerateJsonOnceAsync(selection.Provider, systemPrompt, userPrompt, selection.Model, ct, selection.ApiKey)
                : await GenerateVisionJsonOnceAsync(selection.Provider, systemPrompt, userPrompt, images, selection.Model, ct, selection.ApiKey);
        }
        catch (ModelProviderException ex)
        {
            usage?.RecordFailure(stage, ex);
            throw;
        }
        catch (Exception ex) when (ex is not OperationCanceledException || !ct.IsCancellationRequested)
        {
            usage?.RecordFailure(stage, ex);
            // Provider errors can echo credentials, so expose only the selected provider and model.
            throw new PersonalModelRequestException(selection.Provider, selection.Model);
        }
    }

    private static async Task<ModelResponse> GenerateVisionJsonOnceAsync(
        LlmProvider provider,
        string systemPrompt,
        string userPrompt,
        IReadOnlyList<(byte[] bytes, string mimeType)> images,
        string model,
        CancellationToken ct,
        string? personalKey = null)
    {
        var apiKey = personalKey ?? ResolveApiKey(provider)
            ?? throw new InvalidOperationException(ApiKeyError(provider));

        return provider switch
        {
            LlmProvider.Gemini => await GeminiClient.GenerateVisionJsonAsync(
                systemPrompt, userPrompt, images, model, apiKey, ct),
            LlmProvider.OpenAi => await OpenAiClient.GenerateVisionJsonAsync(
                systemPrompt, userPrompt, images, model, apiKey, ct, useConfiguredFallbacks: personalKey is null),
            LlmProvider.Claude => await ClaudeClient.GenerateVisionJsonAsync(
                systemPrompt, userPrompt, images, model, apiKey, ct, configureSampling: personalKey is null),
            _ => throw new ArgumentOutOfRangeException(nameof(provider))
        };
    }

    private static async Task<ModelResponse> GenerateJsonOnceAsync(
        LlmProvider provider,
        string systemPrompt,
        string userPrompt,
        string model,
        CancellationToken ct,
        string? personalKey = null)
    {
        var apiKey = personalKey ?? ResolveApiKey(provider)
            ?? throw new InvalidOperationException(ApiKeyError(provider));

        return provider switch
        {
            LlmProvider.Gemini => await GeminiClient.GenerateJsonAsync(
                systemPrompt, userPrompt, model, apiKey, ct),
            LlmProvider.OpenAi => await OpenAiClient.GenerateJsonAsync(
                systemPrompt, userPrompt, model, apiKey, ct, useConfiguredFallbacks: personalKey is null),
            LlmProvider.Claude => await ClaudeClient.GenerateJsonAsync(
                systemPrompt, userPrompt, model, apiKey, ct, configureSampling: personalKey is null),
            _ => throw new ArgumentOutOfRangeException(nameof(provider))
        };
    }

    private static bool HasMoreAttempts(LlmProvider primary, string? model, LlmProvider current)
    {
        var attempts = LlmProviderFallback.Attempts(primary, model, LlmExtractor.DefaultVisionModelFor).ToList();
        return attempts.FindIndex(a => a.Provider == current) < attempts.Count - 1;
    }

    public static string? ResolveApiKey(LlmProvider provider) => provider switch
    {
        LlmProvider.Gemini => GeminiClient.ResolveApiKey(),
        LlmProvider.OpenAi => OpenAiClient.ResolveApiKey(),
        LlmProvider.Claude => ClaudeClient.ResolveApiKey(),
        _ => null
    };

    public static string ProviderLabel(LlmProvider provider) => provider switch
    {
        LlmProvider.Gemini => "gemini",
        LlmProvider.OpenAi => "openai",
        LlmProvider.Claude => "claude",
        _ => provider.ToString().ToLowerInvariant()
    };

    private static string ApiKeyError(LlmProvider provider) => provider switch
    {
        LlmProvider.Gemini => "GEMINI_API_KEY (or GOOGLE_API_KEY) is required for Gemini.",
        LlmProvider.OpenAi => "OPENAI_API_KEY is required for OpenAI.",
        LlmProvider.Claude => "ANTHROPIC_API_KEY is required for Claude.",
        _ => $"API key required for {provider}."
    };
}
