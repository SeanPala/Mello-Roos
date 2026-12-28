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

    }

/// <summary>Runs the typed BAML extractor and the two-table review contract.</summary>
public static class BamlCfdReviewRunner
{
    private const int MaxSourceChars = 400_000;
    private static readonly TimeSpan ModelTimeout = TimeSpan.FromMinutes(15);
    private static readonly string ProjectDirectory = AppContext.BaseDirectory;

    public static async Task<object> NormalizeLegacyAsync(
        string legacyJson, string sourceRef, CancellationToken ct)
    {
        throw new InvalidOperationException("The legacy schema is archived for reference; new reviews use cfd_schedules and cfd_rates.");
    }

    public static async Task<BamlCfdReviewResult> BindDebtAsync(
        BamlCfdReviewResult result, int debtId, string documentLink, CancellationToken ct, Action<string>? report = null)
    {
        report?.Invoke("Linking verified Debt ID and revalidating schedules");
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
                VerifiedDebtId = debtId,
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
            VerifiedDebtId = debtId,
            VerifiedSourcePath = documentLink
        };
    }

    internal static async Task<BamlCfdReviewResult> ExtractAsync(
        string pdfPath, string sourceRef, string model, string? apiKey, CancellationToken cancellationToken,
        ReviewRun run)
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
            if (sourceText.Length > MaxSourceChars)
                throw new InvalidOperationException("The prepared RMA is too long for one model request.");

            run.Report($"Preparing {sourceText.Length:N0} characters for {model}");
            string raw;
            var packed = Path.Combine(ProjectDirectory, "cfd-review");
            if (File.Exists(packed))
            {
                var argsPath = Path.Combine(directory.FullName, "args.json");
                await File.WriteAllTextAsync(argsPath, JsonSerializer.Serialize(new
                {
                    rma_text = sourceText,
                    model
                }), cancellationToken);
                run.Begin($"Waiting for {model} to extract schedules and rates", (int)ModelTimeout.TotalSeconds);
                raw = await RunAsync(packed, ["--json-args", $"@{argsPath}", "--output-format", "json"],
                    directory.FullName, apiKey, ModelTimeout, cancellationToken);
            }
            else
            {
                CopyBamlProject(directory.FullName);
                var expression = $"ExtractCfdRateReview(" +
                    $"baml.fs.read({JsonSerializer.Serialize(textPath)}), " +
                    $"model = {JsonSerializer.Serialize(model)})";
                run.Begin($"Waiting for {model} to extract schedules and rates", (int)ModelTimeout.TotalSeconds);
                raw = await RunAsync(ResolveBamlExecutable(),
                    ["run", "-e", expression, "--output-format", "json"], directory.FullName, apiKey, ModelTimeout, cancellationToken);
            }
            var reviewPath = Path.Combine(directory.FullName, "review.json");
            run.Begin("Validating schedules and rates and generating SQL", 60);
            await File.WriteAllTextAsync(reviewPath, raw, cancellationToken);
            var result = await NormalizeAtAsync(reviewPath, directory.FullName, sourceRef, cancellationToken);
            var mismatchCount = 0;
            using var metadata = JsonDocument.Parse(await File.ReadAllTextAsync(metadataPath, cancellationToken));
            var pageCount = metadata.RootElement.GetProperty("pdf_page_count").GetInt32();
            var invalidPageCount = 0;
            var anchors = result.ReviewContext.GetProperty("evidence").EnumerateArray().ToArray();
            if (result.ReviewContext.TryGetProperty("calculation_type_matches", out var matches) &&
                matches.ValueKind == JsonValueKind.Array)
                anchors = [.. anchors, .. matches.EnumerateArray()];
            if (result.ReviewContext.TryGetProperty("rate_pattern_facts", out var patterns) &&
                patterns.ValueKind == JsonValueKind.Array)
                anchors = [.. anchors, .. patterns.EnumerateArray()];
            run.Report($"Checking {anchors.Length} evidence quotes and page references");
            foreach (var evidence in anchors)
            {
                if (evidence.TryGetProperty("quote", out var quote) && quote.ValueKind == JsonValueKind.String &&
                    quote.GetString() is { Length: > 0 } value && !sourceText.Contains(value, StringComparison.Ordinal))
                    mismatchCount++;
                if (evidence.TryGetProperty("page", out var page) && page.ValueKind == JsonValueKind.Number &&
                    (page.GetInt32() < 1 || page.GetInt32() > pageCount))
                    invalidPageCount++;
            }
            var ocrPages = metadata.RootElement.GetProperty("ocr_pages").EnumerateArray()
                .Select(page => page.GetInt32()).ToArray();
            run.Report("Computing PDF fingerprint for duplicate detection");
            await using var pdf = File.OpenRead(pdfPath);
            return result with
            {
                SourceHash = Convert.ToHexString(await System.Security.Cryptography.SHA256.HashDataAsync(pdf, cancellationToken)),
                ExtractionModel = model,
                QuoteMismatchCount = mismatchCount,
                InvalidEvidencePageCount = invalidPageCount,
                OcrPages = ocrPages
            };
        }
        finally
        {
            directory.Delete(recursive: true);
        }
    }

    public static async Task<BamlCfdReviewResult> NormalizeAsync(
        string reviewJson, CancellationToken cancellationToken)
    {
        if (reviewJson.Length > 5_000_000)
            throw new ArgumentException("The review JSON is too large.");
        var directory = Directory.CreateTempSubdirectory("mr-cfd-validate-");
        try
        {
            var reviewPath = Path.Combine(directory.FullName, "review.json");
            await File.WriteAllTextAsync(reviewPath, reviewJson, cancellationToken);
            return await NormalizeAtAsync(reviewPath, directory.FullName, null, cancellationToken);
        }
        finally
        {
            directory.Delete(recursive: true);
        }
    }

    private static async Task<BamlCfdReviewResult> NormalizeAtAsync(
        string reviewPath, string directory, string? expectedSourceRef, CancellationToken cancellationToken)
    {
        var tablesDirectory = Path.Combine(directory, "tables");
        var script = Path.Combine(ProjectDirectory, "scripts", "export_cfd_rate_review.py");
        await RunAsync(Environment.GetEnvironmentVariable("MELLOROOS_PYTHON_PATH") ?? "python3",
            expectedSourceRef is null ? [script, reviewPath, tablesDirectory]
                : [script, reviewPath, tablesDirectory, "--draft-on-error", "--source-text", Path.Combine(directory, "source.txt"), $"--source-ref={expectedSourceRef}"],
            ProjectDirectory, null, TimeSpan.FromMinutes(1), cancellationToken,
            includeErrorDetail: true);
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

    private static string ResolveBamlExecutable()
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

    private static void CopyBamlProject(string destination)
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

    private static async Task<string> RunAsync(string executable, IReadOnlyList<string> arguments,
        string workingDirectory, string? apiKey, TimeSpan timeout, CancellationToken cancellationToken,
        bool includeErrorDetail = false)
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
        if (apiKey is not null)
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
                return stdout;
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
