using MelloRoos.Models;

namespace MelloRoos;

/// <summary>
/// Fills <see cref="RateClass.MinSqft"/> / <see cref="RateClass.MaxSqft"/>.
/// The printed-band parser is the source of truth; model values are a hint
/// when the parser cannot read the band. Unparsed bands are flagged for review.
/// </summary>
public static class SqftBand
{
    public static void Apply(ExtractionResult extraction)
    {
        foreach (var row in extraction.RateClasses.Concat(extraction.OneTimeTaxes))
            Apply(row, extraction.Flags);
    }

    public static void Apply(RateClass row, List<string> flags)
    {
        var flag = SqftBandParser.UnparsedFlag(row.ClassName);
        if (row.SqftBoundsNotApplicable)
        {
            row.MinSqft = null;
            row.MaxSqft = null;
            flags.RemoveAll(existing => existing == flag
                || existing == $"sqft_bounds_from_context: {row.ClassName}");
            return;
        }

        var text = string.Join(' ', new[] { row.ClassName, row.ClassDescription, row.ClassOther }
            .Where(part => !string.IsNullOrWhiteSpace(part)));
        var (min, max) = SqftBandParser.Parse(text);
        var contextFlag = $"sqft_bounds_from_context: {row.ClassName}";
        flags.RemoveAll(existing => existing == flag || existing == contextFlag);

        if (min is not null || max is not null)
        {
            row.MinSqft = min;
            row.MaxSqft = max;
            return;
        }

        if (SqftBandParser.LooksLikeBand(text))
        {
            flags.Add(flag);
            return;
        }

        if (row.MinSqft is not null || row.MaxSqft is not null)
        {
            flags.Add(contextFlag);
            return;
        }

        row.MinSqft = null;
        row.MaxSqft = null;
    }
}
