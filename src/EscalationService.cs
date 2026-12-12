using System.Globalization;
using System.Text.RegularExpressions;
using MelloRoos.Models;

namespace MelloRoos;

public static class EscalationService
{
    public static int ParseInitialRollYear(string baseFiscalYear)
    {
        var match = Regex.Match(baseFiscalYear.Trim(), @"(\d{4})");
        if (!match.Success)
            throw new ArgumentException($"Cannot parse base fiscal year: {baseFiscalYear}");

        return int.Parse(match.Groups[1].Value, CultureInfo.InvariantCulture);
    }

    public static int CurrentRollYear(DateOnly runDate)
    {
        // Fiscal year starts July 1: on/after July 1 → FY = calendar year + 1 start label uses calendar year of July
        return runDate.Month >= 7 ? runDate.Year : runDate.Year - 1;
    }

    public static int CountEscalationYears(Escalation escalation, DateOnly runDate, string? baseFiscalYear = null)
    {
        if (string.Equals(escalation.Type, "none", StringComparison.OrdinalIgnoreCase))
            return 0;

        if (string.IsNullOrWhiteSpace(escalation.Start))
            return 0;

        if (!DateOnly.TryParse(escalation.Start, CultureInfo.InvariantCulture, DateTimeStyles.None, out var start))
            return 0;

        var anniversary = start;
        if (!string.IsNullOrWhiteSpace(baseFiscalYear))
        {
            var baseYear = ParseInitialRollYear(baseFiscalYear);
            var firstEligibleIncrease = new DateOnly(baseYear + 1, 7, 1);
            if (anniversary < firstEligibleIncrease)
                anniversary = firstEligibleIncrease;
        }

        var years = 0;
        while (anniversary <= runDate)
        {
            years++;
            anniversary = anniversary.AddYears(1);
        }

        return years;
    }

    public static double? Escalate(double baseRate, Escalation escalation, int years)
    {
        var type = escalation.Type.ToLowerInvariant();
        if (type is not ("percent_annual" or "multiplier_annual" or "none"))
            return null;

        if (years <= 0)
            return baseRate;

        return type switch
        {
            "percent_annual" => baseRate * Math.Pow(1.0 + (escalation.Rate ?? 0.0), years),
            "multiplier_annual" => baseRate * Math.Pow(escalation.Multiplier ?? 1.0, years),
            "none" => baseRate,
            _ => null
        };
    }

    public static List<EscalatedRateClass> Apply(ExtractionResult extraction, DateOnly runDate)
    {
        var currentRollYear = CurrentRollYear(runDate);
        var schedules = extraction.Schedules.ToDictionary(schedule => schedule.ScheduleId);
        var oneTimeRows = extraction.OneTimeTaxes.ToHashSet();
        var all = extraction.RateClasses.Concat(extraction.OneTimeTaxes)
            .OrderBy(r => schedules.TryGetValue(r.ScheduleId, out var schedule) ? schedule.DisplayOrder : int.MaxValue)
            .ThenBy(r => r.DisplayOrder)
            .ThenBy(r => r.ClassId)
            .ToList();

        var result = new List<EscalatedRateClass>();
        for (var i = 0; i < all.Count; i++)
        {
            var rc = all[i];
            if (rc.DisplayOrder <= 0)
                rc.DisplayOrder = i + 1;

            if (!schedules.TryGetValue(rc.ScheduleId, out var schedule))
                throw new InvalidOperationException($"Rate row references unknown schedule_id {rc.ScheduleId}.");
            var isOneTime = oneTimeRows.Contains(rc);
            var rowBaseFiscalYear = string.IsNullOrWhiteSpace(rc.BaseFiscalYear)
                ? string.IsNullOrWhiteSpace(schedule.BaseFiscalYear) && schedule.InitialRollYear is { } year
                    ? $"{year}-{(year + 1) % 100:00}"
                    : schedule.BaseFiscalYear
                : rc.BaseFiscalYear;
            var years = CountEscalationYears(schedule.Escalation, runDate, rowBaseFiscalYear);
            double? currentMax = rc.CurrentMaxTaxRateOverride;
            double? currentBackup = rc.BackupTaxRate;

            if (rc.CurrentMaxTaxRateOverride is null && rc.MaxTaxRate is not null
                && rc.StatedRateRole == "maximum" && rc.MaximumRule == "direct")
                currentMax = isOneTime
                    ? rc.MaxTaxRate
                    : Escalate(rc.MaxTaxRate.Value, schedule.Escalation, years);

            if (rc.BackupTaxFlag && rc.BackupTaxRate is not null && rc.BackupEscalatesWithSchedule)
                currentBackup = Escalate(rc.BackupTaxRate.Value, schedule.Escalation, years);

            result.Add(new EscalatedRateClass
            {
                RateClass = rc,
                ScheduleId = schedule.ScheduleId,
                BaseFiscalYear = rowBaseFiscalYear,
                Escalation = schedule.Escalation,
                InitialRollYear = ParseInitialRollYear(rowBaseFiscalYear),
                CurrentRollYear = currentRollYear,
                CurrentMaxTaxRate = currentMax,
                CurrentBackupTaxRate = currentBackup
            });
        }

        return result;
    }
}
