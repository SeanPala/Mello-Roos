using MelloRoos.Models;

namespace MelloRoos;

public static class ExtractionCompleteness
{
    private const string MissingBaseMaximumPrefix = "partial_max_tax_rate:";
    private const string MissingCurrentMaximumPrefix = "partial_current_max_tax_rate:";

    public static bool UpdateCurrentMaximumFlags(
        ExtractionResult extraction,
        IReadOnlyList<EscalatedRateClass> computed)
    {
        extraction.Flags.RemoveAll(flag => flag.StartsWith(MissingBaseMaximumPrefix, StringComparison.Ordinal)
            || flag.StartsWith(MissingCurrentMaximumPrefix, StringComparison.Ordinal));
        foreach (var row in computed.Where(row => row.RateClass.MaxTaxRate is null))
        {
            extraction.Flags.Add(
                $"{MissingBaseMaximumPrefix} {row.RateClass.ClassName} (class {row.RateClass.ClassId})");
        }

        foreach (var row in computed.Where(row => row.CurrentMaxTaxRate is null
            && !HasConditionalMaximum(row.RateClass)))
        {
            extraction.Flags.Add(
                $"{MissingCurrentMaximumPrefix} {row.RateClass.ClassName} (class {row.RateClass.ClassId})");
        }

        return computed.Any(row => row.RateClass.MaxTaxRate is null
            || row.CurrentMaxTaxRate is null && !HasConditionalMaximum(row.RateClass));
    }

    private static bool HasConditionalMaximum(RateClass rate) =>
        rate.MaximumRule is "greater_of_backup" or "phase_adjusted"
            or "annexation_reduction" or "administrative_reduction";
}
