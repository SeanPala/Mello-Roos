using System.Text;
using System.Text.RegularExpressions;
using Microsoft.VisualBasic.FileIO;

namespace MelloRoos.Web.History;

internal sealed record IndexSeries(string SeriesId, string Family, string Name, string Publisher, string Geography,
    string Population, string Frequency);

internal sealed record IndexCatalog(IndexSeries[] Series, Dictionary<string, string[]> Coverage)
{
    private const string SeriesHeader = "series_id,family,name,publisher,geography,population,frequency";
    private const string CoverageHeader = "series_id,year,period";
    private static readonly Regex Id = new(@"^[A-Za-z0-9_.-]{1,50}$", RegexOptions.CultureInvariant);

    // Use an explicit, reviewed crosswalk. The field count is significant. Guessing
    // where an unquoted comma belongs could associate a series with another area.
    public static IndexCatalog Load(string seriesPath, string? coveragePath)
    {
        var rows = new Dictionary<string, IndexSeries>(StringComparer.OrdinalIgnoreCase);
        foreach (var row in Rows(seriesPath, SeriesHeader))
        {
            var series = new IndexSeries(row[0], row[1], row[2], row[3], row[4], row[5], row[6]);
            if (!Id.IsMatch(series.SeriesId) || series.Family is not ("cpi" or "enr_cci" or "enr_bci" or "other") ||
                series.Frequency is not ("monthly" or "quarterly" or "semiannual" or "annual" or "unknown") ||
                series.Name.Length == 0 || series.Publisher.Length == 0 ||
                series.Family == "cpi" && (series.Geography.Length == 0 || series.Population.Length == 0) ||
                !rows.TryAdd(series.SeriesId, series))
                throw HistoryError.Invalid("Check index catalog IDs, families, identity fields and frequencies. IDs must be unique.");
            if (rows.Count > 2000) throw HistoryError.Invalid("The index candidate catalog exceeds 2,000 series.");
        }
        if (rows.Count == 0) throw HistoryError.Invalid("The configured index catalog contains no series.");

        // Coverage is optional. Only period keys belong here, never readings,
        // calculations or inferred successor mappings.
        var coverage = new Dictionary<string, SortedSet<string>>();
        if (!string.IsNullOrWhiteSpace(coveragePath))
        {
            foreach (var row in Rows(coveragePath, CoverageHeader))
            {
                if (!rows.TryGetValue(row[0], out var series) || row[0] != series.SeriesId ||
                    !Regex.IsMatch(row[1], @"^[12][0-9]{3}$") || !ValidPeriod(row[2]))
                    throw HistoryError.Invalid("Check each coverage record's series ID, year and period.");
                var key = $"{series.SeriesId}/{row[1]}";
                if (!coverage.TryGetValue(key, out var periods))
                    coverage[key] = periods = new(StringComparer.Ordinal);
                if (!periods.Add(row[2]))
                    throw HistoryError.Invalid("Duplicate index coverage key. Resolve duplicates in the source first.");
            }
            if (coverage.Count == 0) throw HistoryError.Invalid("The configured index period file contains no coverage.");
        }
        return new(rows.Values.OrderBy(s => s.SeriesId, StringComparer.Ordinal).ToArray(),
            coverage.OrderBy(x => x.Key, StringComparer.Ordinal).ToDictionary(k => k.Key, v => v.Value.ToArray()));
    }

    private static IEnumerable<string[]> Rows(string path, string header)
    {
        if (new FileInfo(path).Length > 16 * 1024 * 1024)
            throw HistoryError.Invalid("The index catalog or coverage file exceeds 16 MiB.");
        using var csv = new TextFieldParser(path, new UTF8Encoding(false, true))
        {
            TextFieldType = FieldType.Delimited, HasFieldsEnclosedInQuotes = true, TrimWhiteSpace = true
        };
        csv.SetDelimiters(",");
        var names = header.Split(',');
        string[] Read()
        {
            try { return csv.ReadFields() ?? []; }
            catch (Exception ex) when (ex is MalformedLineException or DecoderFallbackException)
            {
                throw HistoryError.Invalid("Malformed index CSV. Supply UTF-8 with quotes around fields containing commas.");
            }
        }
        if (!Read().SequenceEqual(names, StringComparer.OrdinalIgnoreCase))
            throw HistoryError.Invalid($"Expected index CSV header {header}.");
        while (!csv.EndOfData)
        {
            var row = Read();
            if (row.Length != names.Length || row.SequenceEqual(names,StringComparer.OrdinalIgnoreCase) ||
                row.Any(v => v.Length > 300 || v.Any(char.IsControl)))
                throw HistoryError.Invalid("Malformed index CSV row. Check field count, embedded commas and repeated headers.");
            yield return row;
        }
    }

    public static bool ValidPeriod(string? period) => period != null &&
        Regex.IsMatch(period, @"^(M(0[1-9]|1[0-3])|Q0[1-5]|S0[1-3])$");

    public bool Supports(IndexSeries item, string? period, int? year)
    {
        if (period == null) return true;
        if (!ValidPeriod(period)) return false;
        // Keep the observation even when a proposed ID would cause the
        // exporter's frequency check to discard it.
        var id = item.SeriesId.ToUpperInvariant();
        if (Regex.IsMatch(id, "^(CU|CW|SU)[US]S") && period[0] != 'S' ||
            Regex.IsMatch(id, "^(CU|CW|SU)[US]R") && period[0] != 'M')
            return false;
        var compatible = item.Frequency switch
        {
            "monthly" => period[0] == 'M',
            "quarterly" => period[0] == 'Q',
            "semiannual" => period[0] == 'S',
            "annual" => period is "M13" or "Q05" or "S03",
            _ => true
        };
        if (!compatible) return false;
        if (year != null && Coverage.TryGetValue($"{item.SeriesId}/{year}", out var specific))
            return specific.Contains(period);
        var known = Coverage.Where(k => k.Key.StartsWith(item.SeriesId + "/", StringComparison.Ordinal));
        return !known.Any() || known.Any(k => k.Value.Contains(period));
    }
}
