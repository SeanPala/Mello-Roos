using System.Globalization;
using System.Text.RegularExpressions;
using MelloRoos.Models;

namespace MelloRoos;

public sealed record SourcePageAnchor(string Field, string Value, int Page, string? Schedule = null,
    int? ClassId = null, int? DisplayOrder = null);

public sealed record SourcePageLog(int? SuggestedPage, IReadOnlyList<SourcePageAnchor> Anchors)
{
    public static SourcePageLog Locate(ExtractionResult extraction, string? text, int firstPage = 1,
        int? suggestedPage = null)
    {
        if (string.IsNullOrWhiteSpace(text))
            return new SourcePageLog(suggestedPage, []);

        var pages = TextAcquisition.SplitMarkedPages(text, firstPage);
        var normalized = pages.Select(page => (page.PageNumber, Text: Normalize(page.Text))).ToArray();
        var anchors = new List<SourcePageAnchor>();
        var source = extraction.Source;

        foreach (var (field, value) in new (string, string?)[]
        {
            ("cfd_name", source.CfdName), ("agency", source.Agency), ("base_fiscal_year", source.BaseFiscalYear)
        })
        {
            if (!string.IsNullOrWhiteSpace(value) && UniquePage(normalized
                .Where(page => ContainsPhrase(page.Text, Normalize(value))).Select(page => page.PageNumber)) is int page)
                anchors.Add(new SourcePageAnchor(field, value, page));
        }

        if (source.Escalation.Rate is { } rate)
        {
            var percent = (rate * 100).ToString("0.######", CultureInfo.InvariantCulture);
            var percentage = new Regex($@"(?<![\d.]){Regex.Escape(percent)}(?:\.0+)?\s*(?:%|percent\b)",
                RegexOptions.IgnoreCase);
            if (UniquePage(pages.Where(page => page.Text.Split('\n').Any(line => percentage.IsMatch(line)
                && Regex.IsMatch(line, @"\b(annual(?:ly)?|increase[ds]?|each fiscal year)\b", RegexOptions.IgnoreCase)))
                .Select(page => page.PageNumber)) is int page)
                anchors.Add(new SourcePageAnchor("escalation.rate", percent + "%", page));
        }

        var lines = pages.SelectMany(page => page.Text.Split('\n')
            .Select(line => (page.PageNumber, Text: Normalize(line)))).ToArray();
        foreach (var (schedule, rows) in new[]
        {
            ("rate_classes", extraction.RateClasses), ("one_time_taxes", extraction.OneTimeTaxes)
        })
        {
            foreach (var row in rows)
            {
                var name = Normalize(row.ClassName);
                if (name.Length == 0) continue;
                var classNumber = Regex.Match(name, @"^(?:(?:land use class|class)\s+)?([0-9]+)$");
                if (!classNumber.Success && !name.Any(char.IsLetter)) continue;
                var labelPattern = classNumber.Success
                    ? $@"^(?:(?:land use class|class)\s+)?{classNumber.Groups[1].Value}(?=\s)"
                    : $@"(?<!\w){Regex.Escape(name)}(?!\w)";
                var label = new Regex(labelPattern);
                var rowLines = lines.Select(line => (line, match: label.Match(line.Text)))
                    .Where(item => item.match.Success)
                    .Select(item => (item.line.PageNumber, Text: item.line.Text[(item.match.Index + item.match.Length)..]))
                    .ToArray();
                var amountLines = Array.Empty<(int PageNumber, string Text)>();
                if (row.MaxTaxRate is { } amount)
                {
                    amountLines = rowLines.Where(line => ContainsAmount(line.Text, amount)).ToArray();
                    AddRateAnchor("max_tax_rate", amount.ToString(CultureInfo.InvariantCulture), amountLines);
                    AddRateAnchor("class_name", row.ClassName, amountLines);
                }
                if (row.BackupTaxRate is { } backup)
                {
                    var backupLines = rowLines.Where(line => ContainsAmount(line.Text, backup)
                        && (row.MaxTaxRate != backup || line.Text.Contains("backup", StringComparison.Ordinal))).ToArray();
                    AddRateAnchor("backup_tax_rate", backup.ToString(CultureInfo.InvariantCulture), backupLines);
                }
                foreach (var (field, value) in new[] { ("land_use", row.LandUse), ("max_tax_unit", row.MaxTaxUnit) })
                {
                    if (!string.IsNullOrWhiteSpace(value))
                        AddRateAnchor(field, value, amountLines.Where(line => ContainsPhrase(line.Text, Normalize(value))));
                }

                void AddRateAnchor(string field, string value, IEnumerable<(int PageNumber, string Text)> matches)
                {
                    if (UniquePage(matches.Select(line => line.PageNumber)) is int page)
                        anchors.Add(new SourcePageAnchor(field, value, page,
                            $"{schedule}:{row.ScheduleId}", row.ClassId, row.DisplayOrder));
                }
            }
        }

        var firstMatchedRatePage = anchors
            .Where(anchor => anchor.Schedule?.StartsWith("rate_classes:", StringComparison.Ordinal) == true
                && anchor.Field == "max_tax_rate")
            .Select(anchor => (int?)anchor.Page).Min();
        return new SourcePageLog(firstMatchedRatePage ?? suggestedPage
            ?? TableExtractionService.DetectTable1Page(text, firstPage), anchors);
    }

    private static int? UniquePage(IEnumerable<int> pages)
    {
        var distinct = pages.Distinct().Take(2).ToArray();
        return distinct.Length == 1 ? distinct[0] : null;
    }

    private static string Normalize(string text) =>
        Regex.Replace(text.Replace('–', '-').Replace('—', '-').Trim(), @"\s+", " ").ToLowerInvariant();

    private static bool ContainsPhrase(string text, string phrase) =>
        phrase.Length > 0 && Regex.IsMatch(text, $@"(?<!\w){Regex.Escape(phrase)}(?!\w)");

    private static bool ContainsAmount(string text, double amount) =>
        Regex.Matches(text, @"(?<![\w.,-])-?\d[\d,]*(?:\.\d+)?(?![\w.,%])").Any(match =>
            double.TryParse(match.Value, NumberStyles.Number, CultureInfo.InvariantCulture, out var value)
            && Math.Abs(value - amount) <= 0.000001);
}
