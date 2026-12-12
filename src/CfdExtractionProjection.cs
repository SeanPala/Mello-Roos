using System.Globalization;
using MelloRoos.Models;

namespace MelloRoos;

/// <summary>Maps reviewed extraction semantics to the supplied CFD table columns.</summary>
public static class CfdExtractionProjection
{
    public static CfdTableOutput Build(ExtractionResult extraction, int debtId, DateOnly runDate)
    {
        var draft = new MethodologyDraft();
        foreach (var schedule in extraction.Schedules.OrderBy(s => s.DisplayOrder))
        {
            var year = schedule.InitialRollYear ?? ParseYear(schedule.BaseFiscalYear);
            var escalation = schedule.Escalation;
            var kind = escalation.Type?.ToLowerInvariant() switch
            {
                "none" => "none",
                "percent_annual" => "fixed_percent",
                "multiplier_annual" when escalation.Multiplier is { } => "fixed_percent",
                "index" => "index",
                _ => "other"
            };
            var annualRate = kind == "fixed_percent"
                ? escalation.Type == "multiplier_annual"
                    ? (decimal?)Convert.ToDecimal(escalation.Multiplier, CultureInfo.InvariantCulture) - 1m
                    : escalation.Rate is { } rate ? Convert.ToDecimal(rate, CultureInfo.InvariantCulture) : null
                : null;
            draft.Schedules.Add(new MethodologySchedule
            {
                Key = schedule.ScheduleId.ToString(CultureInfo.InvariantCulture),
                RateTypeId = schedule.RateType,
                CfdArea = schedule.CfdArea,
                Description = schedule.Name,
                InitialRollYear = year,
                Escalation = new MethodologyEscalation
                {
                    Kind = kind,
                    AnnualRate = annualRate,
                    FirstIncreaseDate = escalation.Start,
                    Description = escalation.RuleText ?? escalation.Type
                },
                BackupRule = schedule.BackupRule,
                OtherMaximumRule = schedule.OtherMaximumRule
            });
        }
        foreach (var row in extraction.RateClasses.OrderBy(r => r.DisplayOrder))
        {
            draft.Rates.Add(new MethodologyRate
            {
                ScheduleKey = row.ScheduleId.ToString(CultureInfo.InvariantCulture),
                ClassId = row.ClassId.ToString(CultureInfo.InvariantCulture),
                ClassName = row.ClassName,
                ClassDescription = row.ClassDescription,
                ClassOther = row.ClassOther,
                LandUse = row.LandUse,
                MinSqft = row.MinSqft,
                MaxSqft = row.MaxSqft,
                StatedRate = row.MaxTaxRate is { } amount ? Convert.ToDecimal(amount, CultureInfo.InvariantCulture) : null,
                RateUnit = row.MaxTaxUnit,
                StatedRateRole = row.StatedRateRole,
                MaximumRule = row.MaximumRule,
                MaximumRuleText = row.MaximumRuleText,
                CurrentMaxTaxRateOverride = row.CurrentMaxTaxRateOverride is { } current
                    ? Convert.ToDecimal(current, CultureInfo.InvariantCulture) : null,
                BackupRate = row.BackupTaxRate is { } backup ? Convert.ToDecimal(backup, CultureInfo.InvariantCulture) : null,
                BackupText = row.BackupTaxText,
                BackupEscalatesWithSchedule = row.BackupEscalatesWithSchedule
            });
        }
        return CfdTableProjection.Build(draft, debtId, runDate);
    }

    public static string GenerateSql(ExtractionResult extraction, int debtId, DateOnly runDate) =>
        CfdSqlGenerator.Generate(Build(extraction, debtId, runDate));

    private static int? ParseYear(string? fiscalYear) =>
        fiscalYear is not null && fiscalYear.Length >= 4 &&
        int.TryParse(fiscalYear[..4], NumberStyles.None, CultureInfo.InvariantCulture, out var year)
            ? year : null;
}
