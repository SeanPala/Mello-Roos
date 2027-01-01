using System.Diagnostics;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using MelloRoos;

namespace MelloRoos.Web;

public sealed record BamlCfdReviewResult(
    JsonElement RawReview,
    JsonElement SqlRows,
    JsonElement LegacyRows,
    JsonElement ReviewContext,
    JsonElement Manifest,
    string InsertsSql,
    string LegacyInsertsSql,
    int QuoteMismatchCount,
    int InvalidEvidencePageCount,
    int[] OcrPages){
        public string? ValidationError { get; init; }
        public ReviewStep[]? Steps { get; init; }
        public string? SourceHash { get; init; }
        public string? ExtractionModel { get; init; }
        public int? VerifiedDebtId { get; init; }
        public string? VerifiedSourcePath { get; init; }
        public int[]? CandidateDebtIds { get; init; }
        public int? AssignedDebtId { get; init; }
        public string? DebtPurpose { get; init; }
        public string? DebtWarning { get; init; }
        public BamlCfdReviewResult[]? AdditionalResults { get; init; }

    }

/// <summary>Runs the typed BAML extractor and the two-table review contract.</summary>
public static class BamlCfdReviewRunner
{
    private const int MaxSourceChars = 400_000;
    private static readonly TimeSpan ModelTimeout = TimeSpan.FromMinutes(15);
    private static readonly string ProjectDirectory = AppContext.BaseDirectory;

    internal static readonly string PreviousBaselineDirectory = Path.Combine(ProjectDirectory, "previous-baseline");
    private static readonly string PreviousBaseline = Path.Combine(PreviousBaselineDirectory, "cfd-review");

    internal static bool PreviousBaselineAvailable() =>
        AdminDiagnostics.Executable(PreviousBaseline) && new FileInfo(PreviousBaseline) is { LinkTarget:null, Length:>0 };

    public static async Task<object> NormalizeLegacyAsync(
        string legacyJson, string sourceRef, CancellationToken ct)
    {
        throw new InvalidOperationException("The legacy schema is archived for reference; new reviews use cfd_schedules and cfd_rates.");
    }

    public static async Task<BamlCfdReviewResult> BindDebtAsync(
        BamlCfdReviewResult result, int debtId, string? documentLink, CancellationToken ct, Action<string>? report = null)
    {
        report?.Invoke("Linking Debt ID and revalidating schedules");
        var review = JsonNode.Parse(result.RawReview.GetRawText()) as JsonObject
            ?? throw new InvalidOperationException("The CFD review is not an object.");
        var schedules = review["cfd_schedules"] as JsonArray
            ?? throw new InvalidOperationException("The CFD review has no schedules to bind.");
        foreach (var row in schedules)
        {
            if (row is not JsonObject schedule)
                throw new InvalidOperationException("The CFD review contains an invalid schedule.");
            schedule["debt_id"] = debtId;
        }
        if (result.ValidationError is not null)
            return result with
            {
                RawReview = JsonSerializer.SerializeToElement(review),
                VerifiedDebtId = documentLink == null ? null : debtId,
                VerifiedSourcePath = documentLink
            };
        var bound = await NormalizeAsync(review.ToJsonString(), ct);
        // Debt binding changes no escalation facts. Keep the check made against the prepared PDF.
        var manifest = JsonNode.Parse(bound.Manifest.GetRawText())!.AsObject();
        manifest["escalation_profile"] = JsonNode.Parse(result.Manifest.GetProperty("escalation_profile").GetRawText());
        return bound with
        {
            QuoteMismatchCount = result.QuoteMismatchCount,
            InvalidEvidencePageCount = result.InvalidEvidencePageCount,
            OcrPages = result.OcrPages,
            SourceHash = result.SourceHash,
            ExtractionModel = result.ExtractionModel,
            Manifest = JsonSerializer.SerializeToElement(manifest),
            VerifiedDebtId = documentLink == null ? null : debtId,
            VerifiedSourcePath = documentLink
        };
    }

    internal static async Task<BamlCfdReviewResult> ExtractAsync(
        string pdfPath, string sourceRef, string model, string? apiKey, CancellationToken cancellationToken,
        ReviewRun run, int[] ids, string? verifiedPath)
    {
        if (!Regex.IsMatch(model, @"^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$"))
            throw new ArgumentException("Choose a valid OpenAI model ID.");

        var directory = Directory.CreateTempSubdirectory("mr-cfd-review-");
        try
        {
            var textPath = Path.Combine(directory.FullName, "source.txt");
            var metadataPath = Path.Combine(directory.FullName, "source_meta.json");
            run.Report("Counting pages with pdfinfo");
            CfdReviewSourcePreparation.Prepare(pdfPath, textPath, metadataPath,
                onPageComplete: (page, total, method) =>
                    run.Report($"Read PDF page {page} of {total} ({method})"),
                report: run.Report, ct: cancellationToken);
            var sourceText = await File.ReadAllTextAsync(textPath, cancellationToken);
            var raw = await ExtractModelAsync(directory.FullName, textPath, sourceText, model, apiKey, cancellationToken, run, expectedSchedules:ids.Length);
            var reviewPath = Path.Combine(directory.FullName, "review.json");
            run.Begin("Validating schedules and rates and generating SQL", 60);
            await File.WriteAllTextAsync(reviewPath, DebtResults.WithoutModelIds(raw), cancellationToken);
            var result = await NormalizeAtAsync(reviewPath, directory.FullName, sourceRef, cancellationToken);
            var metadata = await File.ReadAllTextAsync(metadataPath, cancellationToken);
            result = CheckEvidence(result, sourceText, metadata, run.Report);
            run.Report("Computing PDF fingerprint for duplicate detection");
            await using var pdf = File.OpenRead(pdfPath);
            result = result with
            {
                SourceHash = Convert.ToHexString(await System.Security.Cryptography.SHA256.HashDataAsync(pdf, cancellationToken)),
                ExtractionModel = model
            };
            var results = await DebtResults.SplitAsync(result, ids, verifiedPath, cancellationToken, sourceText, metadata);
            return results[0] with { AdditionalResults = results.Length > 1 ? results[1..] : null };
        }
        finally
        {
            directory.Delete(recursive: true);
        }
    }

    internal static async Task<string> ExtractModelAsync(string directory, string textPath, string sourceText,
        string model, string? apiKey, CancellationToken cancellationToken, ReviewRun run, bool previousBaseline = false, int expectedSchedules = 0)
    {
        if (!Regex.IsMatch(model, @"^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$"))
            throw new ArgumentException("Choose a valid OpenAI model ID.");
        if (sourceText.Length > MaxSourceChars)
            throw new InvalidOperationException("The prepared RMA is too long for one model request.");

        run.Report($"Preparing {sourceText.Length:N0} characters for {model}");
        sourceText = DebtResults.WithScheduleHint(sourceText, expectedSchedules);
        string raw;
        // A pinned run must never fall back to today's CLI project, even if the binary disappears.
        if (previousBaseline && !PreviousBaselineAvailable())
            throw new InvalidOperationException("The pinned extraction version is unavailable.");
        var packed = previousBaseline ? PreviousBaseline : Path.Combine(ProjectDirectory, "cfd-review");
        if (previousBaseline || File.Exists(packed))
        {
            var argsPath = Path.Combine(directory, "args.json");
            await File.WriteAllTextAsync(argsPath, JsonSerializer.Serialize(new
            {
                rma_text = sourceText,
                model
            }), cancellationToken);
            run.Begin($"Waiting for {model} to extract schedules and rates", (int)ModelTimeout.TotalSeconds);
            raw = await RunAsync(packed, ["--json-args", $"@{argsPath}", "--output-format", "json"],
                directory, apiKey, ModelTimeout, cancellationToken);
        }
        else
        {
            CopyBamlProject(directory);
            if (expectedSchedules > 1)
            {
                textPath = Path.Combine(directory, "model-source.txt");
                await File.WriteAllTextAsync(textPath, sourceText, cancellationToken);
            }
            var expression = $"ExtractCfdRateReview(" +
                $"baml.fs.read({JsonSerializer.Serialize(textPath)}), " +
                $"model = {JsonSerializer.Serialize(model)})";
            run.Begin($"Waiting for {model} to extract schedules and rates", (int)ModelTimeout.TotalSeconds);
            raw = await RunAsync(ResolveBamlExecutable(),
                ["run", "-e", expression, "--agent-skill-check", "off", "--output-format", "json"],
                directory, apiKey, ModelTimeout, cancellationToken);
        }
        return raw;
    }

    internal static BamlCfdReviewResult CheckEvidence(BamlCfdReviewResult result, string sourceText,
        string metadataJson, Action<string>? report = null)
    {
        var mismatchCount = 0;
        using var metadata = JsonDocument.Parse(metadataJson);
        var pageCount = metadata.RootElement.GetProperty("pdf_page_count").GetInt32();
        var pages = TextAcquisition.SplitMarkedPages(sourceText);
        var invalidPageCount = 0;
        var anchors = result.ReviewContext.GetProperty("evidence").EnumerateArray().ToArray();
        if (result.ReviewContext.TryGetProperty("calculation_type_matches", out var matches) &&
            matches.ValueKind == JsonValueKind.Array)
            anchors = [.. anchors, .. matches.EnumerateArray()];
        if (result.ReviewContext.TryGetProperty("rate_pattern_facts", out var patterns) &&
            patterns.ValueKind == JsonValueKind.Array)
            anchors = [.. anchors, .. patterns.EnumerateArray()];
        report?.Invoke($"Checking {anchors.Length} evidence quotes and page references");
        foreach (var evidence in anchors)
        {
            var citedText = sourceText;
            if (evidence.TryGetProperty("page", out var page) && page.ValueKind == JsonValueKind.Number)
            {
                if (!page.TryGetInt32(out var number) || number < 1 || number > pageCount ||
                    pages.FirstOrDefault(p=>p.PageNumber == number) is not { } cited)
                    invalidPageCount++;
                else
                    citedText = cited.Text;
            }
            if (evidence.TryGetProperty("quote", out var quote) && quote.ValueKind == JsonValueKind.String &&
                quote.GetString() is { Length: > 0 } value && !citedText.Contains(value, StringComparison.Ordinal))
                mismatchCount++;
        }
        var ocrPages = metadata.RootElement.GetProperty("ocr_pages").EnumerateArray()
            .Select(page => page.GetInt32()).ToArray();
        return result with { QuoteMismatchCount = mismatchCount, InvalidEvidencePageCount = invalidPageCount, OcrPages = ocrPages };
    }

    public static async Task<BamlCfdReviewResult> NormalizeAsync(
        string reviewJson, CancellationToken cancellationToken, string? sourceText = null, string? sourceRef = null)
    {
        if (reviewJson.Length > 5_000_000)
            throw new ArgumentException("The review JSON is too large.");
        var directory = Directory.CreateTempSubdirectory("mr-cfd-validate-");
        try
        {
            var reviewPath = Path.Combine(directory.FullName, "review.json");
            await File.WriteAllTextAsync(reviewPath, reviewJson, cancellationToken);
            if (sourceRef != null)
                await File.WriteAllTextAsync(Path.Combine(directory.FullName, "source.txt"), sourceText ?? "", cancellationToken);
            return await NormalizeAtAsync(reviewPath, directory.FullName, sourceRef, cancellationToken);
        }
        finally
        {
            directory.Delete(recursive: true);
        }
    }

    internal static async Task<BamlCfdReviewResult> NormalizeAtAsync(
        string reviewPath, string directory, string? expectedSourceRef, CancellationToken cancellationToken)
    {
        var tablesDirectory = Path.Combine(directory, "tables");
        var script = Path.Combine(ProjectDirectory, "scripts", "export_cfd_rate_review.py");
        await RunAsync(Environment.GetEnvironmentVariable("MELLOROOS_PYTHON_PATH") ?? "python3",
            expectedSourceRef is null ? [script, reviewPath, tablesDirectory]
                : [script, reviewPath, tablesDirectory, "--draft-on-error", "--source-text", Path.Combine(directory, "source.txt"), $"--source-ref={expectedSourceRef}"],
            ProjectDirectory, null, TimeSpan.FromMinutes(1), cancellationToken,
            includeErrorDetail: true, offline: true);
        var draftPath = Path.Combine(tablesDirectory, "draft.json");
        if (expectedSourceRef is not null && File.Exists(draftPath))
        {
            var draft = Parse(await File.ReadAllTextAsync(draftPath, cancellationToken));
            var review = draft.GetProperty("review");
            var evidence = review.GetProperty("review_context");
            if (evidence.GetProperty("source_ref").GetString() != expectedSourceRef)
                throw new InvalidOperationException("The model returned a different source reference.");
            var empty = Parse("{}");
            return new BamlCfdReviewResult(review, empty, empty, evidence, empty, "", "", 0, 0, [])
            {
                ValidationError = draft.GetProperty("validation_error").GetString()
            };
        }
        var raw = Parse(await File.ReadAllTextAsync(Path.Combine(tablesDirectory, "linked_review.json"), cancellationToken));
        var rows = Parse(await File.ReadAllTextAsync(Path.Combine(tablesDirectory, "sql_rows.json"), cancellationToken));
        var legacyRows = Parse(await File.ReadAllTextAsync(Path.Combine(tablesDirectory, "legacy_rows.json"), cancellationToken));
        var context = Parse(await File.ReadAllTextAsync(Path.Combine(tablesDirectory, "review_context.json"), cancellationToken));
        var manifest = Parse(await File.ReadAllTextAsync(Path.Combine(tablesDirectory, "manifest.json"), cancellationToken));
        var insertsSql = await File.ReadAllTextAsync(Path.Combine(tablesDirectory, "inserts.sql"), cancellationToken);
        var legacyInsertsSql = await File.ReadAllTextAsync(Path.Combine(tablesDirectory, "legacy_inserts.sql"), cancellationToken);
        if (expectedSourceRef is not null && context.GetProperty("source_ref").GetString() != expectedSourceRef)
            throw new InvalidOperationException("The model returned a different source reference.");
        return new BamlCfdReviewResult(raw, rows, legacyRows, context, manifest, insertsSql, legacyInsertsSql, 0, 0, []);
    }

    internal static string ResolveBamlExecutable()
    {
        var configured = Environment.GetEnvironmentVariable("MELLOROOS_BAML_PATH");
        if (!string.IsNullOrWhiteSpace(configured))
            return configured;
        foreach (var candidate in new[] { "/usr/local/bin/baml", "/usr/local/bin/baml-cli" })
        {
            if (File.Exists(candidate))
                return candidate;
        }
        return "baml";
    }

    internal static void CopyBamlProject(string destination)
    {
        File.Copy(Path.Combine(ProjectDirectory, "baml.toml"), Path.Combine(destination, "baml.toml"), overwrite: true);
        var sourceRoot = Path.Combine(ProjectDirectory, "baml_src");
        foreach (var file in Directory.GetFiles(sourceRoot, "*.baml", SearchOption.AllDirectories))
        {
            var target = Path.Combine(destination, "baml_src", Path.GetRelativePath(sourceRoot, file));
            Directory.CreateDirectory(Path.GetDirectoryName(target)!);
            File.Copy(file, target, overwrite: true);
        }
    }

    private static JsonElement Parse(string json)
    {
        using var document = JsonDocument.Parse(json);
        return document.RootElement.Clone();
    }

    internal static async Task<string> RunAsync(string executable, IReadOnlyList<string> arguments,
        string workingDirectory, string? apiKey, TimeSpan timeout, CancellationToken cancellationToken,
        bool includeErrorDetail = false, bool offline = false)
    {
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        linked.CancelAfter(timeout);
        var start = new ProcessStartInfo(executable)
        {
            WorkingDirectory = workingDirectory,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false,
        };
        foreach (var argument in arguments)
            start.ArgumentList.Add(argument);
        // The exporter and local prompt operations do not need a model key.
        // Other connectors' credentials never belong to this child process.
        foreach (var name in new[] { "TYPESAFE_API_KEY", "CLOUDFLARE_AUTH_TOKEN", "CLOUDFLARE_ACCOUNT_ID" })
            start.Environment.Remove(name);
        if (offline)
            start.Environment.Remove("OPENAI_API_KEY");
        else if (apiKey is not null)
            start.Environment["OPENAI_API_KEY"] = apiKey;
        start.Environment["HOME"] = workingDirectory;
        start.Environment["TMPDIR"] = workingDirectory;
        start.Environment["XDG_CACHE_HOME"] = Path.Combine(workingDirectory, ".cache");
        using var process = Process.Start(start) ?? throw new InvalidOperationException($"Could not start {executable}.");
        var output = process.StandardOutput.ReadToEndAsync(linked.Token);
        var errors = process.StandardError.ReadToEndAsync(linked.Token);
        try
        {
            await process.WaitForExitAsync(linked.Token);
            var stdout = await output;
            var stderr = await errors;
            if (process.ExitCode == 0)
            {
                if (start.Environment.TryGetValue("OPENAI_API_KEY",out var key) && key is { Length: >= 8 } &&
                    stdout.Contains(key,StringComparison.Ordinal))
                    throw new InvalidOperationException("The response contains a credential and cannot be saved.");
                return stdout;
            }
            if (!includeErrorDetail)
            {
                if (stderr.Contains("expired_secret_key", StringComparison.Ordinal))
                    throw new InvalidOperationException("The OpenAI API key has expired.");
                if (stderr.Contains("invalid_api_key", StringComparison.Ordinal))
                    throw new InvalidOperationException("OpenAI rejected the API key.");
                if (stderr.Contains("model_not_found", StringComparison.Ordinal))
                    throw new InvalidOperationException("The selected OpenAI model is unavailable to this key.");
                if (stderr.Contains("insufficient_quota", StringComparison.OrdinalIgnoreCase))
                    throw new InvalidOperationException("OpenAI quota exhausted. Check billing or change the key.");
                if (stderr.Contains("rate_limit", StringComparison.OrdinalIgnoreCase))
                    throw new InvalidOperationException("OpenAI rate limit reached. Retry later.");
                if (stderr.Contains("context_length_exceeded", StringComparison.OrdinalIgnoreCase))
                    throw new InvalidOperationException("The PDF exceeds the model context limit.");
                if (stderr.Contains("timeout", StringComparison.OrdinalIgnoreCase))
                    throw new InvalidOperationException("The model connection timed out. Retry later.");
                throw new InvalidOperationException($"BAML exited with code {process.ExitCode}. Check the model and source PDF.");
            }
            var message = stderr.Split('\n', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)
                .LastOrDefault(line => line.Contains("Error", StringComparison.OrdinalIgnoreCase))
                ?? stderr.Split('\n', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries).LastOrDefault()
                ?? $"{executable} exited with code {process.ExitCode}.";
            message = Regex.Replace(message, @"sk-[A-Za-z0-9_-]+", "[REDACTED KEY]");
            throw new InvalidOperationException(message.Length > 500 ? message[..500] : message);
        }
        catch (OperationCanceledException)
        {
            if (!process.HasExited)
                process.Kill(entireProcessTree: true);
            await process.WaitForExitAsync();
            if (!cancellationToken.IsCancellationRequested)
                throw new TimeoutException($"{Path.GetFileName(executable)} timed out after {timeout.TotalMinutes:0} minutes.");
            throw;
        }
    }
}
