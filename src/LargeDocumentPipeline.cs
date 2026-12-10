using System.Text.Json;
using MelloRoos.Models;

namespace MelloRoos;

/// <summary>
/// Large bond-package flow: discover section (TOC + offset → keyword scan) → text LLM → vision/IDP table merge.
/// </summary>
public static class LargeDocumentPipeline
{
    public static async Task<(RmaDiscoveryResult Discovery, TextAcquisitionResult Text, ExtractionResult Extraction)>
        ExtractAsync(PipelineOptions options, CancellationToken ct = default)
    {
        options.ReportProgress?.Invoke("Locating the RMA section");
        var discovery = RmaDiscoveryService.Discover(new RmaDiscoveryOptions
        {
            PdfPath = options.PdfPath,
            ForceOcr = options.ForceOcr,
            Dpi = options.Dpi,
            TesseractPsm = options.TesseractPsm
        });

        options.ReportProgress?.Invoke("Reading RMA section text");
        var textResult = discovery.PrefetchedSectionText
            ?? TextAcquisition.Acquire(options.PdfPath, new TextAcquisitionOptions
            {
                ForceOcr = options.ForceOcr,
                FirstPage = discovery.ExtractFirst,
                LastPage = discovery.ExtractLast,
                Dpi = options.Dpi,
                TesseractPsm = options.TesseractPsm,
                ReportProgress = options.ReportProgress
            });

        Console.Error.WriteLine(
            $"Discovery complete. Section text: {textResult.CharCount:N0} chars ({textResult.Method}).");

        if (!string.IsNullOrWhiteSpace(options.SaveTextPath))
            await File.WriteAllTextAsync(options.SaveTextPath!, textResult.Text, ct);

        options.ReportProgress?.Invoke("Extracting rates from text");
        var extractor = new LlmExtractor();
        ExtractionResult extraction;
        try
        {
            extraction = await extractor.ExtractAsync(
                textResult.Text, options.LlmProvider, options.LlmModel, ct, options.PersonalModel, options.Usage);
        }
        catch (Exception ex) when (options.PersonalModel is null && ex is not OperationCanceledException)
        {
            Console.Error.WriteLine(
                $"Text LLM: all providers failed ({LlmProviderFallback.SummarizeError(ex)}); continuing with table extraction...");
            extraction = LlmExtractor.CreateTextFailureShell(LlmProviderFallback.SummarizeError(ex));
        }

        Console.Error.WriteLine(
            $"Text LLM done: {extraction.RateClasses.Count} rate classes, confidence={extraction.ExtractionConfidence}.");

        ApplyDiscoveryFlags(extraction, discovery);

        var tableFirst = discovery.TableFirst ?? discovery.ExtractFirst;
        var tableLast = discovery.TableLast ?? Math.Min(discovery.ExtractLast, tableFirst + 6);

        Console.Error.WriteLine(
            $"Table extraction: {VisionLlmClient.ProviderLabel(options.VisionProvider)}/{options.VisionModel} on pages {tableFirst}-{tableLast}...");
        options.ReportProgress?.Invoke("Extracting rate table from PDF pages");
        var tableResult = await TableExtractionService.ExtractAsync(new TableExtractionOptions
        {
            PdfPath = options.PdfPath,
            FirstPage = tableFirst,
            LastPage = tableLast,
            Dpi = options.TableDpi,
            VisionProvider = options.VisionProvider,
            Model = options.VisionModel,
            PersonalModel = options.PersonalModel,
            Usage = options.Usage,
            UseVision = true,
            UseLlamaParse = options.PersonalModel is null && options.LlamaParseFallback,
            UseTextract = options.PersonalModel is null && options.TextractFallback,
            SupplementalText = textResult.Text
        }, ct);

        RateClassMerger.Merge(extraction, tableResult);
        Console.Error.WriteLine($"Table merge: method={tableResult.Method}, classes={tableResult.RateClasses.Count}");

        return (discovery, textResult, extraction);
    }

    public static void ApplyDiscoveryFlags(ExtractionResult extraction, RmaDiscoveryResult discovery)
    {
        extraction.Flags.Add("auto_located_pages");
        extraction.Flags.Add($"discovery_method:{discovery.Method}");
        if (discovery.LowConfidence)
            extraction.Flags.Add("page_discovery_low_confidence");
    }
}
