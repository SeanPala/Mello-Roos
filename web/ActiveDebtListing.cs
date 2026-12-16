using System.Globalization;
using System.IO.Compression;
using System.Text;
using System.Xml.Linq;
using MelloRoos.Finder;

namespace MelloRoos.Web;

internal sealed class ActiveDebtListing
{
    private readonly Dictionary<string, SortedDictionary<int, string>> candidates = new(StringComparer.OrdinalIgnoreCase);

    public static ActiveDebtListing Load(string path)
    {
        using var workbook = ZipFile.OpenRead(path);
        var strings = workbook.GetEntry("xl/sharedStrings.xml") is { } shared
            ? ReadXml(shared).Root!.Elements().Select(ReadText).ToArray()
            : [];
        var sheet = workbook.GetEntry("xl/worksheets/sheet1.xml")
            ?? throw new InvalidDataException("The debt listing needs its first worksheet.");
        XNamespace ns = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
        var data = ReadXml(sheet).Root?.Element(ns + "sheetData")
            ?? throw new InvalidDataException("The first worksheet has no data.");
        var rows = data.Elements(ns + "row");

        string? ReadCell(XElement row, string column)
        {
            var reference = column + (string?)row.Attribute("r");
            var cell = row.Elements(ns + "c").FirstOrDefault(c => (string?)c.Attribute("r") == reference);
            if (cell?.Element(ns + "f") is not null)
                throw new InvalidDataException("The debt listing must contain exported values.");
            var value = cell?.Element(ns + "v")?.Value;
            return (string?)cell?.Attribute("t") switch
            {
                "s" when int.TryParse(value, out var index) && index >= 0 && index < strings.Length => strings[index],
                "inlineStr" when cell.Element(ns + "is") is { } inline => ReadText(inline),
                null or "n" or "str" => value,
                _ => throw new InvalidDataException("Unexpected debt listing cell type.")
            };
        }

        using var records = rows.GetEnumerator();
        if (!records.MoveNext() || ReadCell(records.Current, "A") != "DebtId"
            || ReadCell(records.Current, "B") != "DocumentLink")
            throw new InvalidDataException("Expected DebtId and DocumentLink in columns A and B.");

        var listing = new ActiveDebtListing();
        while (records.MoveNext())
        {
            var id = ReadCell(records.Current, "A");
            var link = ReadCell(records.Current, "B");
            if (string.IsNullOrEmpty(id) && string.IsNullOrEmpty(link))
                continue;
            if (!int.TryParse(id, NumberStyles.None, CultureInfo.InvariantCulture, out var debtId)
                || debtId <= 0 || string.IsNullOrWhiteSpace(link))
                throw new InvalidDataException($"Invalid debt listing row {(string?)records.Current.Attribute("r")}.");
            var parts = link.Split(['/', '\\'], StringSplitOptions.RemoveEmptyEntries);
            if (!IsRmaPath(parts))
                continue;
            var key = LibraryKey(parts);
            if (!listing.candidates.TryGetValue(key, out var ids))
                listing.candidates[key] = ids = new();
            ids.TryAdd(debtId, link);
        }
        if (listing.candidates.Count == 0)
            throw new InvalidDataException("The debt listing has no eligible RMA paths.");
        return listing;
    }

    public FolderRma? Find(string relativePath)
    {
        var parts = SplitPath(relativePath);
        if (!IsRmaPath(parts))
            return null;

        var key = LibraryKey(parts);
        IEnumerable<SortedDictionary<int, string>> matches = candidates.TryGetValue(key, out var exact)
            ? [exact]
            : candidates.Where(candidate => IsSuffix(candidate.Key, key)).Select(candidate => candidate.Value).ToArray();
        var paths = matches.SelectMany(match => match)
            .GroupBy(candidate => candidate.Key)
            .ToDictionary(group => group.Key, group => group.Select(candidate => candidate.Value)
                .OrderBy(path => path, StringComparer.OrdinalIgnoreCase).ThenBy(path => path, StringComparer.Ordinal).First());
        int[] ids = paths.Keys.Order().ToArray();
        return new FolderRma(relativePath, ids.Length == 1 ? ids[0] : null, ids)
        {
            WorkbookPaths = paths,
            MatchPaths = paths
        };
    }

    // Server-side library paths always include the county and Docs folder. A suffix
    // match could bind a PDF from a different issuer or county, so use only this route.
    public FolderRma? FindExact(string relativePath)
    {
        var parts = SplitPath(relativePath);
        if (!IsRmaPath(parts)) return null;
        var key = LibraryKey(parts);
        if (!candidates.TryGetValue(key, out var ids))
            ids = new SortedDictionary<int, string>();
        return new FolderRma(relativePath, ids.Count == 1 ? ids.Keys.First() : null, ids.Keys.ToArray())
        {
            WorkbookPaths = ids,
            MatchPaths = ids
        };
    }

    public string? OriginalPath(string relativePath, int debtId) =>
        Find(relativePath)?.WorkbookPaths.GetValueOrDefault(debtId);

    private static bool IsRmaPath(string[] parts)
    {
        return parts.Length > 1
            && parts.SkipLast(1).Any(ActiveRmaFinder.IsActiveCfdFolderName)
            && parts.All(part => part.Length > 0 && part is not ("." or "..")
                && !part.StartsWith('_') && !part.Contains('\\') && !part.Any(char.IsControl))
            && ActiveRmaFinder.IsActiveRmaFileName(parts[^1]);
    }

    private static string[] SplitPath(string path) =>
        path.Split(['/', '\\'], StringSplitOptions.RemoveEmptyEntries);

    private static bool IsSuffix(string fullPath, string selectedPath) =>
        fullPath.Equals(selectedPath, StringComparison.OrdinalIgnoreCase)
        || fullPath.EndsWith('/' + selectedPath, StringComparison.OrdinalIgnoreCase);

    private static string LibraryKey(string[] parts)
    {
        var start = parts[0].Equals("office", StringComparison.OrdinalIgnoreCase) ? 1 : 0;
        if (parts[start].Equals("ca", StringComparison.OrdinalIgnoreCase))
            start++;
        return string.Join('/', parts[start..]).Normalize(NormalizationForm.FormC);
    }

    private static XDocument ReadXml(ZipArchiveEntry entry)
    {
        using var input = entry.Open();
        return XDocument.Load(input);
    }

    private static string ReadText(XElement element)
    {
        var ns = element.Name.Namespace;
        return string.Concat(element.Elements(ns + "t").Concat(element.Elements(ns + "r")
            .SelectMany(run => run.Elements(ns + "t"))).Select(text => text.Value));
    }
}

internal sealed record FolderRma(string RelativePath, int? ProposedDebtId, int[] CandidateDebtIds)
{
    public IReadOnlyDictionary<int, string> MatchPaths { get; init; } = new Dictionary<int, string>();
    public IReadOnlyDictionary<int, string> WorkbookPaths { get; init; } = new Dictionary<int, string>();
    public ExcludedDebt[] ExcludedDebtIds { get; init; } = [];

    public FolderRma WithVerifiedStatuses(IReadOnlyDictionary<int, DebtStatus> statuses)
    {
        var active = CandidateDebtIds.Where(id => statuses[id] == DebtStatus.Active).ToArray();
        var excluded = CandidateDebtIds.Except(active)
            .Select(id => new ExcludedDebt(id, statuses[id] switch
            {
                DebtStatus.Missing => "missing",
                DebtStatus.Unknown => "unknown status",
                _ => "non-active"
            })).ToArray();
        return this with
        {
            CandidateDebtIds = active,
            ProposedDebtId = active.Length == 1 ? active[0] : null,
            ExcludedDebtIds = excluded
        };
    }
}

internal sealed record ExcludedDebt(int DebtId, string Status);
