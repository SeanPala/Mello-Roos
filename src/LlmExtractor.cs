using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using MelloRoos.Models;
namespace MelloRoos;

public enum LlmProvider
{
    Gemini,
    OpenAi,
    Claude
}

public sealed class LlmExtractor
{
    public const string DefaultGeminiModel = "gemini-3.6-flash";
    /// <summary>Matches text model; supports vision on current Gemini API keys.</summary>
    public const string DefaultGeminiVisionModel = DefaultGeminiModel;
    public const string DefaultOpenAiVisionModel = "gpt-5";
    public const string DefaultClaudeVisionModel = "claude-sonnet-4-20250514";

    public const string DefaultOpenAiModel = "gpt-5";
    public const string DefaultClaudeModel = "claude-sonnet-4-20250514";

    public const LlmProvider DefaultProvider = LlmProvider.OpenAi;
    public const string DefaultVisionModel = DefaultOpenAiVisionModel;

    private const int MaxPromptChars = 120_000;

    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNameCaseInsensitive = true,
        ReadCommentHandling = JsonCommentHandling.Skip,
        AllowTrailingCommas = true
    };

    private static readonly string SystemPrompt = """
        You extract Mello-Roos RMA rate tables into structured JSON for SQL loading.

        Return ONLY valid JSON matching this schema (no markdown fences):
        {
          "source": {
            "cfd_name": string,
            "agency": string,
            "variant": "A"|"B"|"C"|"D"|"E"|"unknown"
          },
          "schedules": [
            {
              "schedule_id": number,
              "display_order": number,
              "name": string (the schedule heading or distinguishing name in the RMA),
              "cfd_type": string|null (the schedule's CFD tax type, as stated in the RMA),
              "base_fiscal_year": string (e.g. "2008-09"),
              "escalation": {
                "type": "percent_annual"|"multiplier_annual"|"none",
                "rate": number|null,
                "multiplier": number|null,
                "start": "YYYY-MM-DD"|null
              },
              "rate_type": number|null
            }
          },
          "rate_classes": [
            {
              "schedule_id": number,
              "class_id": number,
              "class_name": string,
              "class_description": string|null,
              "class_other": string|null,
              "land_use": string|null,
              "min_sqft": number|null,
              "max_sqft": number|null,
              "sqft_bounds_not_applicable": boolean,
              "max_tax_rate": number|null,
              "current_max_tax_rate": null (reserved for a reviewer override; do not calculate),
              "max_tax_unit": string|null,
              "max_tax_qty": number|null,
              "max_tax_qty_source": string|null,
              "backup_tax_flag": boolean,
              "backup_tax_rate": number|null,
              "backup_tax_text": string|null,
              "display_order": number,
              "rate_type": number|null
            }
          ],
          "one_time_taxes": [],
          "extraction_confidence": "high"|"medium"|"low",
          "flags": string[]
        }

        Rules:
        - Identify each separately delineated tax regime as a schedule. A schedule has its own CFD Type, base fiscal year, escalation, and rate rows. Preserve the RMA's headings/names; do not invent schedules based on whether a tax is recurring or one-time.
        - Put every rate row's schedule_id on the schedule it belongs to. One-time taxes remain rows under their owning schedule and do not create a schedule by themselves.
        - Keep source-level cfd_name, agency, and variant in source; put base fiscal year and escalation on each schedule.
        - Extract every discrete rate-class row from the RMA rate table(s).
        - Put recurring annual max tax rows in rate_classes; one-time annexation levies in one_time_taxes.
        - Do NOT compute escalated/current rates — only base-year amounts from the document.
        - escalation.type=percent_annual when doc says X% annual increase; multiplier_annual when doc says 102% of prior year.
        - For percent_annual, escalation.rate is a decimal fraction, not percent points: a stated 2.00% increase is 0.02, and 0.5% is 0.005. Divide the stated percentage by 100; never store 2.00 for 2.00%.
        - For multiplier_annual, escalation.multiplier is the full multiplier: "102% of the prior year's amount" is 1.02. Do not confuse a 2% increase (rate=0.02) with 200% growth (rate=2.0) or a 102% multiplier (multiplier=1.02).
        - Sanity-check the scale before returning JSON: a $100 base with a 2% annual increase must become $102 after one year, not $300. If the source wording does not distinguish an increase from a full multiplier, add a flag instead of guessing.
        - When a class is a building-square-footage (BSF / floor area) band, set min_sqft and max_sqft as inclusive integers:
          "< 2,400 sq. ft." → min_sqft 0, max_sqft 2399;
          "2,401 – 2,600 sq. ft." → 2401 and 2600;
          "> 3,200 sq. ft." → min_sqft 3201, max_sqft null; "3,200 or greater" → min_sqft 3200, max_sqft null.
        - Leave min_sqft and max_sqft null when the class has no floor-area band (per acre, undeveloped, etc.).
        - Set sqft_bounds_not_applicable=false and current_max_tax_rate=null; sqft bounds are normalized by code and current maxima are calculated after extraction.
        - For every rate row, extract its base-year maximum special tax from the RMA. Leave max_tax_rate null only if the source does not state it or it cannot be read; add a flag so it is reviewed. Never substitute the tax actually levied.
        - Add flags for ambiguous OCR, missing units, unclear table cells, or a size band you could not convert to min_sqft/max_sqft.
        - Use numeric amounts without currency symbols or commas.
        """;

    public static LlmProvider ParseProvider(string? value)
    {
        if (string.IsNullOrWhiteSpace(value) || value.Equals("gemini", StringComparison.OrdinalIgnoreCase))
            return LlmProvider.Gemini;

        if (value.Equals("openai", StringComparison.OrdinalIgnoreCase))
            return LlmProvider.OpenAi;

        if (value.Equals("claude", StringComparison.OrdinalIgnoreCase)
            || value.Equals("anthropic", StringComparison.OrdinalIgnoreCase))
            return LlmProvider.Claude;

        throw new ArgumentException($"Unknown --provider: {value}. Use gemini, openai, or claude.");
    }

    public static string DefaultModel(LlmProvider provider) => provider switch
    {
        LlmProvider.Gemini => DefaultGeminiModel,
        LlmProvider.OpenAi => DefaultOpenAiModel,
        LlmProvider.Claude => DefaultClaudeModel,
        _ => DefaultGeminiModel
    };

    public static string DefaultVisionModelFor(LlmProvider provider) => provider switch
    {
        LlmProvider.Gemini => DefaultGeminiVisionModel,
        LlmProvider.OpenAi => DefaultOpenAiVisionModel,
        LlmProvider.Claude => DefaultClaudeVisionModel,
        _ => DefaultGeminiVisionModel
    };

    public static ExtractionResult LoadFromJsonFile(string path)
    {
        var json = File.ReadAllText(path);
        return Deserialize(json);
    }

    public static ExtractionResult Deserialize(string json)
    {
        var result = JsonSerializer.Deserialize<ExtractionResult>(json, JsonOptions)
            ?? throw new InvalidOperationException("JSON deserialized to null.");

        NormalizeSchedules(result);
        Validate(result);
        SqftBand.Apply(result);
        return result;
    }

    private static void NormalizeSchedules(ExtractionResult result)
    {
        result.Source ??= new Source();
        result.Schedules ??= [];
        result.RateClasses ??= [];
        result.OneTimeTaxes ??= [];

        if (result.Schedules.Count == 0)
        {
            // Existing approved runs used one source-level fiscal year and
            // escalation. Read them as one explicit schedule going forward.
            var rows = result.RateClasses.Concat(result.OneTimeTaxes).ToArray();
            if (rows.Length == 0) return;
            result.Schedules.Add(new ExtractionSchedule
            {
                ScheduleId = 1,
                DisplayOrder = 1,
                Name = "Schedule 1",
                CfdType = result.Source.CfdName,
                BaseFiscalYear = result.Source.BaseFiscalYear,
                Escalation = result.Source.Escalation ?? new Escalation()
            });
        }

        foreach (var schedule in result.Schedules)
        {
            if (schedule.ScheduleId <= 0)
                schedule.ScheduleId = schedule.DisplayOrder > 0 ? schedule.DisplayOrder : 1;
            if (schedule.DisplayOrder <= 0)
                schedule.DisplayOrder = schedule.ScheduleId;
            schedule.Escalation ??= new Escalation();
            if (string.IsNullOrWhiteSpace(schedule.BaseFiscalYear))
                schedule.BaseFiscalYear = result.Source.BaseFiscalYear;
        }

        var first = result.Schedules.OrderBy(schedule => schedule.DisplayOrder).First();
        if (string.IsNullOrWhiteSpace(result.Source.BaseFiscalYear))
            result.Source.BaseFiscalYear = first.BaseFiscalYear;
        if (result.Source.Escalation is null || result.Source.Escalation.Type == "none")
            result.Source.Escalation = first.Escalation;

        var knownIds = result.Schedules.Select(schedule => schedule.ScheduleId).ToHashSet();
        if (knownIds.Count != result.Schedules.Count)
            throw new InvalidOperationException("Extraction contains duplicate schedule_id values.");
        foreach (var row in result.RateClasses.Concat(result.OneTimeTaxes))
            if (!knownIds.Contains(row.ScheduleId))
                row.ScheduleId = first.ScheduleId;
    }

    public async Task<ExtractionResult> ExtractAsync(
        string documentText,
        LlmProvider provider = LlmProvider.OpenAi,
        string? model = null,
        CancellationToken ct = default,
        PersonalExtractionModel? personalModel = null,
        ExtractionRunUsage? usage = null)
    {
        var promptText = PrepareText(documentText);
        var userPrompt = $"Extract rate table data from this RMA document text:\n\n{promptText}";

        if (personalModel is not null)
        {
            var response = await VisionLlmClient.GenerateJsonAsync(personalModel.Provider, SystemPrompt,
                userPrompt, personalModel.Model, ct, personalModel, usage, "Text extraction");
            return ReadExtraction(response, usage);
        }

        Exception? lastError = null;
        foreach (var (attemptProvider, attemptModel) in LlmProviderFallback.Attempts(
                     provider, model, DefaultModel))
        {
            Console.Error.WriteLine(
                $"Text LLM: {attemptProvider}/{attemptModel} ({promptText.Length:N0} chars)...");

            try
            {
                var response = await ExtractJsonAsync(attemptProvider, userPrompt, attemptModel, ct);
                Console.Error.WriteLine(
                    $"Text LLM: {attemptProvider}/{attemptModel} response received ({response.Text.Length:N0} chars).");
                return ReadExtraction(response, usage);
            }
            catch (Exception ex) when (!ct.IsCancellationRequested)
            {
                usage?.RecordFailure("Text extraction", ex);
                lastError = ex;
                if (HasMoreAttempts(provider, model, attemptProvider))
                {
                    Console.Error.WriteLine(
                        $"Text LLM: {attemptProvider} failed ({LlmProviderFallback.SummarizeError(ex)}); trying fallback...");
                }
            }
        }

        throw lastError ?? new InvalidOperationException("Text LLM failed with no configured providers.");
    }

    private static ExtractionResult ReadExtraction(ModelResponse response, ExtractionRunUsage? usage)
    {
        usage?.Record("Text extraction", response);
        var extraction = Deserialize(StripMarkdownFences(response.Text));
        extraction.Models.Add(response.ForStage("Text extraction"));
        return extraction;
    }

    /// <summary>Minimal extraction shell so table/LlamaParse can still run after text LLM failure.</summary>
    public static ExtractionResult CreateTextFailureShell(string reason) => new()
    {
        Source = new Source { BaseFiscalYear = "unknown", Variant = "unknown" },
        RateClasses = [],
        OneTimeTaxes = [],
        ExtractionConfidence = "low",
        Flags = ["text_llm_failed", reason]
    };

    private static bool HasMoreAttempts(LlmProvider primary, string? model, LlmProvider current)
    {
        var attempts = LlmProviderFallback.Attempts(primary, model, DefaultModel).ToList();
        return attempts.FindIndex(a => a.Provider == current) < attempts.Count - 1;
    }

    private static Task<ModelResponse> ExtractJsonAsync(
        LlmProvider provider,
        string userPrompt,
        string model,
        CancellationToken ct) =>
        provider switch
        {
            LlmProvider.Gemini => ExtractWithGeminiAsync(userPrompt, model, ct),
            LlmProvider.OpenAi => ExtractWithOpenAiAsync(userPrompt, model, ct),
            LlmProvider.Claude => ExtractWithClaudeAsync(userPrompt, model, ct),
            _ => throw new ArgumentOutOfRangeException(nameof(provider))
        };

    private static async Task<ModelResponse> ExtractWithGeminiAsync(string userPrompt, string model, CancellationToken ct)
    {
        var apiKey = GeminiClient.ResolveApiKey();
        if (string.IsNullOrWhiteSpace(apiKey))
            throw new InvalidOperationException("GEMINI_API_KEY (or GOOGLE_API_KEY) is required for Gemini extraction.");

        return await GeminiClient.GenerateJsonAsync(SystemPrompt, userPrompt, model, apiKey, ct);
    }

    private static async Task<ModelResponse> ExtractWithOpenAiAsync(string userPrompt, string model, CancellationToken ct)
    {
        var apiKey = Environment.GetEnvironmentVariable("OPENAI_API_KEY");
        if (string.IsNullOrWhiteSpace(apiKey))
            throw new InvalidOperationException("OPENAI_API_KEY is required for OpenAI extraction.");

        return await OpenAiClient.GenerateJsonAsync(SystemPrompt, userPrompt, model, apiKey, ct);
    }

    private static async Task<ModelResponse> ExtractWithClaudeAsync(string userPrompt, string model, CancellationToken ct)
    {
        var apiKey = ClaudeClient.ResolveApiKey();
        if (string.IsNullOrWhiteSpace(apiKey))
            throw new InvalidOperationException("ANTHROPIC_API_KEY is required for Claude extraction.");

        return await ClaudeClient.GenerateJsonAsync(SystemPrompt, userPrompt, model, apiKey, ct);
    }

    private static string PrepareText(string text)
    {
        if (text.Length <= MaxPromptChars)
            return text;

        var sb = new StringBuilder();
        sb.AppendLine("=== DOCUMENT START (truncated) ===");
        sb.AppendLine(text[..30_000]);

        var sectionMatch = Regex.Match(
            text,
            @"(Section\s+C[^\n]{0,80}|MAXIMUM\s+SPECIAL\s+TAX|Rate\s+Table|Special\s+Tax)",
            RegexOptions.IgnoreCase);

        if (sectionMatch.Success)
        {
            var start = Math.Max(0, sectionMatch.Index - 5_000);
            var length = Math.Min(40_000, text.Length - start);
            sb.AppendLine();
            sb.AppendLine("=== RATE TABLE REGION ===");
            sb.AppendLine(text.Substring(start, length));
        }

        sb.AppendLine();
        sb.AppendLine("=== DOCUMENT END ===");
        sb.AppendLine(text[^20_000..]);
        return sb.ToString();
    }

    private static string StripMarkdownFences(string content)
    {
        var trimmed = content.Trim();
        if (trimmed.StartsWith("```", StringComparison.Ordinal))
        {
            var lines = trimmed.Split('\n');
            return string.Join('\n', lines.Skip(1).TakeWhile(l => !l.TrimStart().StartsWith("```")));
        }

        return trimmed;
    }

    private static void Validate(ExtractionResult result)
    {
        if (result.Source is null)
            throw new InvalidOperationException("Extraction missing source.");

        if (result.RateClasses is null || result.OneTimeTaxes is null
            || result.RateClasses.Any(row => row?.ClassName is null)
            || result.OneTimeTaxes.Any(row => row?.ClassName is null))
            throw new InvalidOperationException("Extraction contains invalid rate rows.");

        if (result.RateClasses.Count == 0 && result.OneTimeTaxes.Count == 0)
            throw new InvalidOperationException("Extraction has no rate_classes or one_time_taxes rows.");

        if (result.Schedules.Count == 0)
            throw new InvalidOperationException("Extraction has rates but no schedules.");
        if (result.Schedules.Any(schedule => schedule.Escalation is null || schedule.Escalation.Type is null))
            throw new InvalidOperationException("Extraction contains a schedule without escalation metadata.");
        if (result.Schedules.Any(schedule => string.IsNullOrWhiteSpace(schedule.BaseFiscalYear)))
            throw new InvalidOperationException("Extraction missing schedule.base_fiscal_year.");
        var scheduleIds = result.Schedules.Select(schedule => schedule.ScheduleId).ToHashSet();
        if (result.RateClasses.Concat(result.OneTimeTaxes).Any(row => !scheduleIds.Contains(row.ScheduleId)))
            throw new InvalidOperationException("Extraction contains a rate row with an unknown schedule_id.");
    }
}
