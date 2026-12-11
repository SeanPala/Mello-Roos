using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;

namespace MelloRoos;

public static class GeminiClient
{
    private const string BaseUrl = "https://generativelanguage.googleapis.com/v1beta/models";

    public static Task<ModelResponse> GenerateJsonAsync(
        string systemPrompt,
        string userPrompt,
        string model,
        string apiKey,
        CancellationToken ct = default) =>
        GenerateContentAsync(systemPrompt, userPrompt, model, apiKey, jsonMode: true, imageParts: null, ct);

    public static async Task<string> GenerateTextAsync(
        string systemPrompt,
        string userPrompt,
        string model,
        string apiKey,
        CancellationToken ct = default) =>
        (await GenerateContentAsync(systemPrompt, userPrompt, model, apiKey, jsonMode: false, imageParts: null, ct)).Text;

    public static Task<ModelResponse> GenerateVisionJsonAsync(
        string systemPrompt,
        string userPrompt,
        IReadOnlyList<(byte[] bytes, string mimeType)> images,
        string model,
        string apiKey,
        CancellationToken ct = default)
    {
        var imageParts = images
            .Select(img => new GeminiPart
            {
                InlineData = new GeminiInlineData
                {
                    MimeType = img.mimeType,
                    Data = Convert.ToBase64String(img.bytes)
                }
            })
            .ToList();

        return GenerateContentAsync(systemPrompt, userPrompt, model, apiKey, jsonMode: true, imageParts, ct);
    }

    private static async Task<ModelResponse> GenerateContentAsync(
        string systemPrompt,
        string userPrompt,
        string model,
        string apiKey,
        bool jsonMode,
        List<GeminiPart>? imageParts,
        CancellationToken ct = default)
    {
        // Large RMA pdftotext payloads (~50k+ chars) can exceed the default 100s HttpClient limit.
        using var http = new HttpClient(new HttpClientHandler { AllowAutoRedirect = false }) { Timeout = TimeSpan.FromMinutes(5) };
        http.DefaultRequestHeaders.Add("x-goog-api-key", apiKey);
        var url = $"{BaseUrl}/{Uri.EscapeDataString(model)}:generateContent";

        var userParts = new List<GeminiPart>();
        if (imageParts is not null)
            userParts.AddRange(imageParts);
        userParts.Add(new GeminiPart { Text = userPrompt });

        var request = new GeminiRequest
        {
            SystemInstruction = new GeminiContent
            {
                Parts = [new GeminiPart { Text = systemPrompt }]
            },
            Contents =
            [
                new GeminiContent
                {
                    Parts = userParts
                }
            ],
            GenerationConfig = new GeminiGenerationConfig
            {
                Temperature = 0f,
                ResponseMimeType = jsonMode ? "application/json" : null
            }
        };

        var callKind = imageParts is { Count: > 0 } ? $"vision ({imageParts.Count} images)" : "text";
        Console.Error.WriteLine($"Gemini API: {callKind}, model={model}...");

        const int maxAttempts = 5;
        var maxRetryDelay = TimeSpan.FromSeconds(60);
        for (var attempt = 1; attempt <= maxAttempts; attempt++)
        {
            try
            {
                using var response = await http.PostAsJsonAsync(url, request, cancellationToken: ct);
                var body = await response.Content.ReadAsStringAsync(ct);

                if (response.IsSuccessStatusCode)
                {
                    Console.Error.WriteLine($"Gemini API: {model} OK.");
                    return ParseResponse(body, model);
                }

                if ((int)response.StatusCode is 429 or 503)
                {
                    if (IsUnavailableOnPlan(body))
                        throw ModelProviderException.FromStatus("Gemini", (int)response.StatusCode, quotaExhausted: true)!;

                    if (attempt < maxAttempts)
                    {
                        var delay = ParseRetryDelay(body) ?? TimeSpan.FromSeconds(10 * attempt);
                        if (delay > maxRetryDelay)
                        {
                            Console.Error.WriteLine(
                                $"Gemini requested a {delay.TotalSeconds:F0}s retry delay; skipping this provider and continuing fallback.");
                            throw ModelProviderException.FromStatus("Gemini", (int)response.StatusCode)!;
                        }

                        Console.Error.WriteLine(
                            $"Gemini unavailable ({(int)response.StatusCode}, attempt {attempt}/{maxAttempts}); retrying in {delay.TotalSeconds:F0}s...");
                        await Task.Delay(delay, ct);
                        continue;
                    }
                }

                if (ModelProviderException.FromStatus("Gemini", (int)response.StatusCode) is { } limit) throw limit;
                throw new InvalidOperationException($"Gemini API error ({(int)response.StatusCode}): {SummarizeApiError(body)}");
            }
            catch (HttpRequestException) when (attempt < maxAttempts)
            {
                Console.Error.WriteLine($"Gemini network error (attempt {attempt}/{maxAttempts}), retrying...");
                await Task.Delay(TimeSpan.FromSeconds(10 * attempt), ct);
            }
        }

        throw new InvalidOperationException("Gemini API failed after retries.");
    }

    private static bool IsUnavailableOnPlan(string body) =>
        body.Contains("limit: 0", StringComparison.Ordinal);

    private static string SummarizeApiError(string body)
    {
        try
        {
            using var doc = JsonDocument.Parse(body);
            if (doc.RootElement.TryGetProperty("error", out var error)
                && error.TryGetProperty("message", out var message))
            {
                var text = message.GetString() ?? body;
                var firstLine = text.Split('\n')[0];
                return firstLine.Length > 240 ? firstLine[..240] + "..." : firstLine;
            }
        }
        catch
        {
            // fall through
        }

        return body.Length > 240 ? body[..240] + "..." : body;
    }

    private static TimeSpan? ParseRetryDelay(string body)
    {
        var retryInfoMatch = Regex.Match(body, @"""retryDelay""\s*:\s*""(?<value>\d+(?:\.\d+)?)s""");
        if (retryInfoMatch.Success
            && double.TryParse(retryInfoMatch.Groups["value"].Value, out var retryInfoSeconds))
        {
            return TimeSpan.FromSeconds(Math.Ceiling(retryInfoSeconds) + 1);
        }

        var messageMatch = Regex.Match(body, @"Please retry in (?<value>\d+(?:\.\d+)?)s", RegexOptions.IgnoreCase);
        if (messageMatch.Success
            && double.TryParse(messageMatch.Groups["value"].Value, out var messageSeconds))
        {
            return TimeSpan.FromSeconds(Math.Ceiling(messageSeconds) + 1);
        }

        return null;
    }

    private static ModelResponse ParseResponse(string body, string model)
    {
        var parsed = JsonSerializer.Deserialize<GeminiResponse>(body)
            ?? throw new InvalidOperationException("Gemini returned empty response.");

        var text = parsed.Candidates?
            .FirstOrDefault()?.Content?.Parts?
            .FirstOrDefault()?.Text;

        var usage = parsed.Usage is { Input: int input } counts
            ? new TokenUsage(input, counts.Output + counts.Thoughts, counts.Cached)
            : null;
        var result = new ModelResponse(text ?? "", "Gemini", model, parsed.Model, usage);
        return string.IsNullOrWhiteSpace(text) ? throw new EmptyModelOutputException(result) : result;
    }

    public static string? ResolveApiKey()
    {
        return Environment.GetEnvironmentVariable("GEMINI_API_KEY")
            ?? Environment.GetEnvironmentVariable("GOOGLE_API_KEY");
    }

    private sealed class GeminiRequest
    {
        [JsonPropertyName("systemInstruction")]
        public GeminiContent? SystemInstruction { get; set; }

        [JsonPropertyName("contents")]
        public List<GeminiContent> Contents { get; set; } = [];

        [JsonPropertyName("generationConfig")]
        public GeminiGenerationConfig? GenerationConfig { get; set; }
    }

    private sealed class GeminiContent
    {
        [JsonPropertyName("parts")]
        public List<GeminiPart> Parts { get; set; } = [];
    }

    private sealed class GeminiPart
    {
        [JsonPropertyName("text")]
        [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
        public string? Text { get; set; }

        [JsonPropertyName("inline_data")]
        [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
        public GeminiInlineData? InlineData { get; set; }
    }

    private sealed class GeminiInlineData
    {
        [JsonPropertyName("mime_type")]
        public string MimeType { get; set; } = "";

        [JsonPropertyName("data")]
        public string Data { get; set; } = "";
    }

    private sealed class GeminiGenerationConfig
    {
        [JsonPropertyName("temperature")]
        public float Temperature { get; set; }

        [JsonPropertyName("responseMimeType")]
        [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
        public string? ResponseMimeType { get; set; }
    }

    private sealed class GeminiResponse
    {
        [JsonPropertyName("modelVersion")]
        public string? Model { get; set; }

        [JsonPropertyName("usageMetadata")]
        public GeminiTokenCounts? Usage { get; set; }

        [JsonPropertyName("candidates")]
        public List<GeminiCandidate>? Candidates { get; set; }
    }

    private sealed class GeminiTokenCounts
    {
        [JsonPropertyName("promptTokenCount")]
        public int? Input { get; set; }

        [JsonPropertyName("candidatesTokenCount")]
        public int Output { get; set; }

        [JsonPropertyName("thoughtsTokenCount")]
        public int Thoughts { get; set; }

        [JsonPropertyName("cachedContentTokenCount")]
        public int Cached { get; set; }
    }

    private sealed class GeminiCandidate
    {
        [JsonPropertyName("content")]
        public GeminiContent? Content { get; set; }
    }
}
