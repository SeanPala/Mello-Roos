using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;

namespace MelloRoos.Web;

public sealed record ModelDiscoveryRequest(string? ApiKey, string? Provider);
public sealed record CatalogModel(string Id, string Label);
public sealed record ModelCatalog(string Provider, bool SupportsExtraction, IReadOnlyList<CatalogModel> Models);

public sealed class ProviderModelCatalog(HttpClient http)
{
    public static string? Identify(string key) => key switch
    {
        _ when key.StartsWith("grok_", StringComparison.Ordinal) => "cursor",
        _ when key.StartsWith("sk-ant-", StringComparison.Ordinal) => "anthropic",
        _ when key.StartsWith("AIza", StringComparison.Ordinal) => "gemini",
        _ when key.StartsWith("sk-or-", StringComparison.Ordinal) => null,
        _ when key.StartsWith("sk-", StringComparison.Ordinal) => "openai",
        _ => null
    };

    public static bool IsValidKey(string key) =>
        key.Length is > 0 and <= 1024 && key.All(c => c is >= '!' and <= '~');

    public static bool IsValidModel(string model) => model.Length is > 0 and <= 200
        && char.IsAsciiLetterOrDigit(model[0])
        && model.All(c => char.IsAsciiLetterOrDigit(c) || c is '.' or '-' or '_' or ':');

    public static LlmProvider? ExtractionProvider(string? provider) => provider switch
    {
        "openai" => LlmProvider.OpenAi,
        "anthropic" => LlmProvider.Claude,
        "gemini" => LlmProvider.Gemini,
        _ => null
    };

    public async Task<ModelCatalog> DiscoverAsync(string provider, string key, CancellationToken ct)
    {
        var (endpoint, property) = provider switch
        {
            "openai" => ("https://api.openai.com/v1/models", "data"),
            "anthropic" => ("https://api.anthropic.com/v1/models?limit=1000", "data"),
            "gemini" => ("https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000", "models"),
            "cursor" => ("https://api.cursor.com/v1/models", "items"),
            _ => throw new ArgumentOutOfRangeException(nameof(provider))
        };
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(TimeSpan.FromSeconds(15));
        var models = new Dictionary<string, CatalogModel>(StringComparer.Ordinal);
        string? suffix = null;
        do
        {
            using var request = new HttpRequestMessage(HttpMethod.Get, endpoint + suffix);
            switch (provider)
            {
                case "anthropic":
                    request.Headers.Add("x-api-key", key);
                    request.Headers.Add("anthropic-version", "2023-06-01");
                    break;
                case "gemini":
                    request.Headers.Add("x-goog-api-key", key);
                    break;
                case "cursor":
                    request.Headers.Authorization = new AuthenticationHeaderValue("Basic",
                        Convert.ToBase64String(Encoding.ASCII.GetBytes(key + ":")));
                    break;
                default:
                    request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", key);
                    break;
            }
            using var response = await http.SendAsync(request, timeout.Token);
            response.EnsureSuccessStatusCode();
            await using var content = await response.Content.ReadAsStreamAsync(timeout.Token);
            using var doc = await JsonDocument.ParseAsync(content, cancellationToken: timeout.Token);
            var root = doc.RootElement;
            foreach (var row in root.GetProperty(property).EnumerateArray())
            {
                var model = ReadModel(provider, row);
                if (model is not null) models.TryAdd(model.Id, model);
            }

            suffix = provider switch
            {
                "anthropic" when root.TryGetProperty("has_more", out var more) && more.GetBoolean()
                    => PageSuffix(root, "last_id", "after_id"),
                "gemini" => PageSuffix(root, "nextPageToken", "pageToken"),
                _ => null
            };
        } while (suffix is not null);

        return new ModelCatalog(provider, ExtractionProvider(provider).HasValue,
            models.Values.OrderBy(m => m.Label, StringComparer.OrdinalIgnoreCase).ToArray());
    }

    private static string? PageSuffix(JsonElement root, string field, string parameter) =>
        ReadString(root, field) is { Length: > 0 } token ? $"&{parameter}={Uri.EscapeDataString(token)}" : null;

    private static CatalogModel? ReadModel(string provider, JsonElement row)
    {
        var id = ReadString(row, provider == "gemini" ? "name" : "id");
        if (id is null) return null;
        if (provider == "gemini")
        {
            if (!id.StartsWith("models/", StringComparison.Ordinal)
                || !row.TryGetProperty("supportedGenerationMethods", out var methods)
                || !methods.EnumerateArray().Any(method => method.GetString() == "generateContent"))
                return null;
            id = id["models/".Length..];
        }
        if (!IsValidModel(id)) return null;
        if (provider == "openai" && !IsOpenAiChatModel(id)) return null;
        var label = ReadString(row, provider == "anthropic" ? "display_name" : "displayName");
        return new CatalogModel(id, string.IsNullOrWhiteSpace(label) ? id : label);
    }

    private static bool IsOpenAiChatModel(string id) =>
        (id.StartsWith("gpt-", StringComparison.Ordinal) || id.StartsWith("chatgpt-", StringComparison.Ordinal)
            || (id.Length > 1 && id[0] == 'o' && char.IsAsciiDigit(id[1])) || id.StartsWith("ft:", StringComparison.Ordinal))
        && !new[] { "-audio", "-realtime", "-tts", "-transcribe", "-image", "-search", "-codex", "gpt-oss" }
            .Any(fragment => id.Contains(fragment, StringComparison.Ordinal));

    private static string? ReadString(JsonElement row, string property) =>
        row.TryGetProperty(property, out var value) && value.ValueKind == JsonValueKind.String
            ? value.GetString()
            : null;
}
