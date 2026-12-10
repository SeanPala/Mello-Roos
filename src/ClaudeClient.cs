using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;

namespace MelloRoos;

public static class ClaudeClient
{
    private const string MessagesUrl = "https://api.anthropic.com/v1/messages";
    private const string ApiVersion = "2023-06-01";

    public static Task<ModelResponse> GenerateJsonAsync(
        string systemPrompt,
        string userPrompt,
        string model,
        string apiKey,
        CancellationToken ct = default,
        bool configureSampling = true) =>
        PostMessagesAsync(systemPrompt, userPrompt, model, apiKey, images: null, ct, configureSampling);

    public static async Task<string> GenerateTextAsync(
        string systemPrompt,
        string userPrompt,
        string model,
        string apiKey,
        CancellationToken ct = default) =>
        (await PostMessagesAsync(systemPrompt, userPrompt, model, apiKey, images: null, ct)).Text;

    public static Task<ModelResponse> GenerateVisionJsonAsync(
        string systemPrompt,
        string userPrompt,
        IReadOnlyList<(byte[] bytes, string mimeType)> images,
        string model,
        string apiKey,
        CancellationToken ct = default,
        bool configureSampling = true) =>
        PostMessagesAsync(systemPrompt, userPrompt, model, apiKey, images, ct, configureSampling);

    private static async Task<ModelResponse> PostMessagesAsync(
        string systemPrompt,
        string userPrompt,
        string model,
        string apiKey,
        IReadOnlyList<(byte[] bytes, string mimeType)>? images,
        CancellationToken ct,
        bool configureSampling = true)
    {
        using var http = new HttpClient(new HttpClientHandler { AllowAutoRedirect = false });
        http.DefaultRequestHeaders.Add("x-api-key", apiKey);
        http.DefaultRequestHeaders.Add("anthropic-version", ApiVersion);
        http.DefaultRequestHeaders.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));

        JsonNode userContent = images is { Count: > 0 }
            ? BuildVisionContent(userPrompt, images)
            : JsonValue.Create(userPrompt)!;

        var request = new JsonObject
        {
            ["model"] = model,
            ["max_tokens"] = 8192,
            ["system"] = systemPrompt,
            ["messages"] = new JsonArray
            {
                new JsonObject
                {
                    ["role"] = "user",
                    ["content"] = userContent
                }
            }
        };

        if (configureSampling) request["temperature"] = 0;

        var callKind = images is { Count: > 0 } ? $"vision ({images.Count} images)" : "text";
        Console.Error.WriteLine($"Claude API: {callKind}, model={model}...");

        const int maxAttempts = 3;
        for (var attempt = 1; attempt <= maxAttempts; attempt++)
        {
            using var response = await http.PostAsJsonAsync(MessagesUrl, request, cancellationToken: ct);
            var body = await response.Content.ReadAsStringAsync(ct);

            if (response.IsSuccessStatusCode)
            {
                Console.Error.WriteLine($"Claude API: {model} OK.");
                return ParseResponse(body, model);
            }

            var status = (int)response.StatusCode;
            var quota = status is 400 or 402 or 429
                && (body.Contains("credit balance is too low", StringComparison.OrdinalIgnoreCase)
                    || body.Contains("insufficient_quota", StringComparison.OrdinalIgnoreCase)
                    || body.Contains("spend limit", StringComparison.OrdinalIgnoreCase));
            if (quota) throw ModelProviderException.FromStatus("Claude", status, quotaExhausted: true)!;

            if (attempt < maxAttempts && (status is 429 or 503 or 529))
            {
                Console.Error.WriteLine(
                    $"Claude rate limit ({(int)response.StatusCode}, attempt {attempt}/{maxAttempts}); retrying...");
                await Task.Delay(TimeSpan.FromSeconds(5 * attempt), ct);
                continue;
            }

            if (ModelProviderException.FromStatus("Claude", status) is { } limit) throw limit;
            throw new InvalidOperationException($"Claude API error ({(int)response.StatusCode}): {body}");
        }

        throw new InvalidOperationException("Claude API failed after retries.");
    }

    private static JsonArray BuildVisionContent(
        string userPrompt,
        IReadOnlyList<(byte[] bytes, string mimeType)> images)
    {
        var blocks = new JsonArray();
        foreach (var (bytes, mimeType) in images)
        {
            blocks.Add(new JsonObject
            {
                ["type"] = "image",
                ["source"] = new JsonObject
                {
                    ["type"] = "base64",
                    ["media_type"] = mimeType,
                    ["data"] = Convert.ToBase64String(bytes)
                }
            });
        }

        blocks.Add(new JsonObject
        {
            ["type"] = "text",
            ["text"] = userPrompt
        });

        return blocks;
    }

    public static string? ResolveApiKey() =>
        Environment.GetEnvironmentVariable("ANTHROPIC_API_KEY");

    private static ModelResponse ParseResponse(string body, string model)
    {
        var parsed = JsonSerializer.Deserialize<ClaudeResponse>(body)
            ?? throw new InvalidOperationException("Claude returned empty response.");

        var text = parsed.Content?
            .FirstOrDefault(b => b.Type == "text")?.Text;

        var usage = parsed.Usage is { Input: int input, Output: int output } counts
            ? new TokenUsage(input + counts.Cached + counts.Created, output, counts.Cached, counts.Created)
            : null;
        var result = new ModelResponse(text ?? "", "Claude", model, parsed.Model, usage);
        return string.IsNullOrWhiteSpace(text) ? throw new EmptyModelOutputException(result) : result;
    }

    private sealed class ClaudeResponse
    {
        [JsonPropertyName("model")]
        public string? Model { get; set; }

        [JsonPropertyName("usage")]
        public ClaudeTokenCounts? Usage { get; set; }

        [JsonPropertyName("content")]
        public List<ClaudeContentBlock>? Content { get; set; }
    }

    private sealed class ClaudeTokenCounts
    {
        [JsonPropertyName("input_tokens")]
        public int? Input { get; set; }

        [JsonPropertyName("output_tokens")]
        public int? Output { get; set; }

        [JsonPropertyName("cache_read_input_tokens")]
        public int Cached { get; set; }

        [JsonPropertyName("cache_creation_input_tokens")]
        public int Created { get; set; }
    }

    private sealed class ClaudeContentBlock
    {
        [JsonPropertyName("type")]
        public string Type { get; set; } = "";

        [JsonPropertyName("text")]
        public string? Text { get; set; }
    }
}
