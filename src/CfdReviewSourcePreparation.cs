using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using MelloRoos.Models;

namespace MelloRoos;

/// <summary>Prepares page-labeled RMA text for the typed BAML review extractor.</summary>
public static class CfdReviewSourcePreparation
{
    // A partial text layer can contain several section headings but omit the rate table.
    public const int DefaultOcrBelowChars = 300;
    public const int MaxRmaPages = 75;

    public static void Prepare(
        string pdfPath,
        string textPath,
        string metadataPath,
        bool forceOcr = false,
        int dpi = 200,
        string psm = "1",
        int ocrBelowChars = DefaultOcrBelowChars,
        Action<int, int, string>? onPageComplete = null,
        Action<string>? report = null, CancellationToken ct = default)
    {
        if (ocrBelowChars < 0)
            throw new ArgumentOutOfRangeException(nameof(ocrBelowChars));

        var pdf = Path.GetFullPath(pdfPath);
        var pageCount = TextAcquisition.GetPageCount(pdf, ct, required: true)
            ?? throw new InvalidOperationException("Could not determine PDF page count.");
        if (pageCount > MaxRmaPages)
            throw new InvalidOperationException(
                $"PDF has {pageCount} pages (limit {MaxRmaPages}); expected an individual RMA. Supply the RMA PDF itself.");
        var first = 1;
        var last = pageCount;
        var pages = TextAcquisition.AcquirePages(pdf, first, last,
            new TextAcquisitionOptions
            {
                ReportProgress = report,
                ForceOcr = forceOcr,
                Dpi = dpi,
                TesseractPsm = psm
            }, ocrBelowChars, onPageComplete, ct);

        report?.Invoke("Checking page text for RMA language");

        var text = new StringBuilder();
        foreach (var page in pages)
        {
            text.AppendLine($"<<<PAGE {page.PageNumber}>>>");
            var pageBody = Regex.Replace(page.Text.Trim(), @"^<<<PAGE\s+\d+>>>\s*", "");
            text.AppendLine(pageBody);
            text.AppendLine();
        }

        var body = text.ToString();
        if (body.Length < 300 || !Regex.IsMatch(body,
                @"special\s+tax|rate\s+and\s+method|apportionment|community\s+facilities\s+district|maximum\s+tax",
                RegexOptions.IgnoreCase))
            throw new InvalidOperationException(
                "PDF text does not appear to contain an RMA. Check the PDF and OCR result.");

        Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(textPath))!);
        Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(metadataPath))!);
        File.WriteAllText(textPath, body);
        var metadata = new
        {
            pdf_path = pdf,
            pdf_page_count = pageCount,
            extracted_first_page = first,
            extracted_last_page = last,
            discovery_method = "assumed-entire-rma",
            text_char_count = text.Length,
            ocr_pages = pages.Where(p => p.Method?.StartsWith("ocr", StringComparison.Ordinal) == true)
                .Select(p => p.PageNumber).ToArray(),
            empty_pages = pages.Where(p => string.IsNullOrWhiteSpace(p.Text))
                .Select(p => p.PageNumber).ToArray(),
        };
        File.WriteAllText(metadataPath, JsonSerializer.Serialize(metadata,
            new JsonSerializerOptions { WriteIndented = true }) + "\n");
    }
}
