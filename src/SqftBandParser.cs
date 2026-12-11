using System.Globalization;
using System.Text.RegularExpressions;

namespace MelloRoos;

/// <summary>
/// Printed BSF / floor-area band → inclusive <c>min_sqft</c> / <c>max_sqft</c>.
/// Port of the classify-extract spike parser.
/// </summary>
public static class SqftBandParser
{
    public const string UnparsedFlagPrefix = "sqft_band_unparsed:";

    private static readonly Regex SqftHint = new(
        @"sq\.?\s*ft|square\s+feet|square\s+footage|s\.f\.|floor\s+area|building\s+square|\bbsf\b",
        RegexOptions.IgnoreCase | RegexOptions.Compiled);

    private const string Num = @"(\d{1,3}(?:,\d{3})+|\d+)";

    private static readonly (Regex Pattern, Func<Match, (int? Min, int? Max)> Build)[] Patterns =
    [
        (Rx($@"(?:<=|less than or equal to)\s*{Num}"), m => (0, Nint(m, 1))),
        (Rx($@"(?:>=|greater than or equal to)\s*{Num}"), m => (Nint(m, 1), null)),
        (Rx($@"{Num}\s*(?:sq\.?\s*ft\.?|s\.f\.|square feet)?\s*or (?:greater|more)"), m => (Nint(m, 1), null)),
        (Rx($@"{Num}\s*(?:sq\.?\s*ft\.?|s\.f\.|square feet)?\s*or (?:less|fewer)"), m => (0, Nint(m, 1))),
        (Rx($@"{Num}\s+to\s+less than\s*{Num}"), m => (Nint(m, 1), ExclusiveUpper(m, 2))),
        (Rx($@"{Num}\s+sq\.?\s*ft\.?\s+to\s*{Num}"), m => (Nint(m, 1), Nint(m, 2))),
        (Rx($@"(?:less than|<)\s*{Num}"), m => (0, ExclusiveUpper(m, 1))),
        (Rx($@"(?:greater than|more than|>)\s*{Num}"), m => (ExclusiveLower(m, 1), null)),
        (Rx($@"{Num}\s*(?:-|to|~)\s*{Num}"), m => (Nint(m, 1), Nint(m, 2))),
    ];

    public static bool LooksLikeBand(string? text) =>
        !string.IsNullOrWhiteSpace(text) && SqftHint.IsMatch(text);

    public static (int? Min, int? Max) Parse(string? text)
    {
        if (string.IsNullOrWhiteSpace(text) || !LooksLikeBand(text))
            return (null, null);

        var raw = text
            .Replace('\u2013', '-')
            .Replace('\u2014', '-')
            .Replace('\u2212', '-')
            .Replace('\u00a0', ' ')
            .Replace("\u2264", "<=")
            .Replace("\u2265", ">=");

        var hints = SqftHint.Matches(raw).Select(m => m.Index).ToList();
        if (hints.Count == 0)
            return (null, null);

        foreach (var (pattern, build) in Patterns)
        {
            var found = new List<(int Dist, int? Min, int? Max)>();
            foreach (Match match in pattern.Matches(raw))
            {
                var mid = (match.Index + match.Index + match.Length) / 2;
                var dist = hints.Min(hint => Math.Abs(mid - hint));
                if (dist > 90)
                    continue;

                var (lo, hi) = build(match);
                if (lo is not null && hi is not null && hi < lo)
                    continue;
                if ((lo ?? 0) > 5_000_000 || (hi ?? 0) > 5_000_000)
                    continue;

                found.Add((dist, lo, hi));
            }

            if (found.Count == 0)
                continue;

            found.Sort((a, b) => a.Dist.CompareTo(b.Dist));
            return (found[0].Min, found[0].Max);
        }

        return (null, null);
    }

    public static string UnparsedFlag(string? className)
    {
        var name = string.IsNullOrWhiteSpace(className) ? "unnamed class" : className.Trim();
        return $"{UnparsedFlagPrefix} {name}";
    }

    private static Regex Rx(string pattern) =>
        new(pattern, RegexOptions.IgnoreCase | RegexOptions.Compiled);

    private static int Nint(Match match, int group) =>
        int.Parse(match.Groups[group].Value.Replace(",", "", StringComparison.Ordinal),
            CultureInfo.InvariantCulture);

    private static int ExclusiveUpper(Match match, int group) => Nint(match, group) - 1;

    private static int ExclusiveLower(Match match, int group)
    {
        var value = Nint(match, group);
        return value == int.MaxValue ? value : value + 1;
    }
}
