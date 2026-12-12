using System.Globalization;
using System.Text;
using MelloRoos.Models;

namespace MelloRoos.Web;

internal static class ApprovedRateCsv
{
    public static readonly string[] TypeColumns =
    [
        "debt_id", "rate_type_id", "cfd_area", "display_order", "description", "description_short",
        "initial_roll_year", "final_roll_year", "final_roll_year_text", "term", "expiration_date",
        "escalation_type_id", "escalation_series_id", "escalation_index_year", "escalation_index_period",
        "escalation_rate", "escalation_rate_min", "escalation_rate_max", "escalation_start_date",
        "escalation_end_date", "escalation_description", "backup_tax_flag", "backup_tax_type_id",
        "backup_tax_type_text"
    ];

    public static readonly string[] RateColumns =
    [
        "debt_id", "cfd_type_id", "display_order", "class_id", "class_name", "class_description",
        "class_other", "land_use_type_id", "land_use", "initial_roll_year", "min_sqft", "max_sqft",
        "max_tax_rate", "max_tax_unit", "max_tax_qty", "max_tax_qty_source", "current_roll_year",
        "current_max_tax_rate", "max_tax_text", "backup_tax_flag", "backup_tax_rate", "backup_tax_unit",
        "backup_tax_qty", "backup_tax_amount", "current_backup_tax_rate", "backup_tax_text", "nost_type_id"
    ];

    public static string Types(SqlRun run) => WriteTypes(run.DebtId, LlmExtractor.Deserialize(run.ExtractionJson), run.RunDate);

    public static string Rates(SqlRun run) => WriteRates(run.DebtId, LlmExtractor.Deserialize(run.ExtractionJson), run.RunDate);

    public static void CheckColumns()
    {
        string[] typeOmitted = ["cfd_type_id", "created_by", "created_date", "modified_by", "modified_date", "verified_by", "verified_date", "is_verified", "row_version"];
        string[] rateOmitted = ["rate_id", "created_by", "created_date", "modified_by", "modified_date", "verified_by", "verified_date", "is_verified", "row_version"];
        string[] forbidden =
        [
            "Approval ID", "approval_id", "Original Path", "original_path", "Run Date", "run_date",
            "ID", "RecordCreatedBy", "RecordCreatedDate", "RecordModifiedBy", "RecordModifiedDate",
            "RecordLockedFlag", "RecordLockedBy", "RecordLockedDate"
        ];
        Reject(TypeColumns, typeOmitted, forbidden, "cfd_types");
        Reject(RateColumns, rateOmitted, forbidden, "cfd_rates");
        if (!RateColumns.Contains("cfd_type_id", StringComparer.Ordinal))
            throw new InvalidOperationException("cfd_rates CSV must include cfd_type_id to join to the types file.");
        if (TypeColumns.Length != 24 || RateColumns.Length != 27)
            throw new InvalidOperationException("CSV column counts no longer match dbo.cfd_types / dbo.cfd_rates insertable fields.");
    }

    private static void Reject(string[] columns, string[] omitted, string[] forbidden, string table)
    {
        foreach (var column in columns)
        {
            if (omitted.Contains(column, StringComparer.OrdinalIgnoreCase))
                throw new InvalidOperationException($"{table} CSV includes omitted column '{column}'.");
            if (forbidden.Contains(column, StringComparer.OrdinalIgnoreCase))
                throw new InvalidOperationException($"{table} CSV includes extra column '{column}'.");
        }
    }

    public static string WriteTypes(int debtId, ExtractionResult extraction, DateOnly runDate)
    {
        CfdExtractionProjection.Build(extraction, debtId, runDate);
        CheckColumns();
        var csv = new StringBuilder();
        AddRow(csv, TypeColumns.Cast<object?>().ToArray());
        foreach (var schedule in Schedules(extraction, runDate))
        {
            var source = extraction.Source;
            var escalation = schedule.Schedule.Escalation;
            var name = FirstNonEmpty(schedule.Schedule.CfdType, schedule.Schedule.Name, source.CfdName)
                ?? $"Schedule {schedule.Schedule.DisplayOrder}";
            AddRow(csv,
                debtId,
                schedule.RateTypeId,
                SpreadsheetText(schedule.Schedule.CfdArea),
                schedule.Schedule.ScheduleId,
                SpreadsheetText(name),
                SpreadsheetText(Clip(name, 200)),
                schedule.InitialRollYear,
                null,
                null,
                null,
                null,
                null,
                null,
                null,
                null,
                Decimal(escalation.Rate, 8),
                null,
                null,
                Date(escalation.Start),
                null,
                SpreadsheetText(EscalationDescription(escalation)),
                Bit(schedule.BackupTaxFlag),
                null,
                SpreadsheetText(schedule.BackupTaxText));
        }
        return csv.ToString();
    }

    public static string WriteRates(int debtId, ExtractionResult extraction, DateOnly runDate)
    {
        CfdExtractionProjection.Build(extraction, debtId, runDate);
        CheckColumns();
        var csv = new StringBuilder();
        AddRow(csv, RateColumns.Cast<object?>().ToArray());
        foreach (var schedule in Schedules(extraction, runDate))
        {
            foreach (var row in schedule.Rows)
            {
                var rate = row.RateClass;
                AddRow(csv,
                    debtId,
                    schedule.Schedule.ScheduleId,
                    rate.DisplayOrder,
                    rate.ClassId.ToString(CultureInfo.InvariantCulture),
                    SpreadsheetText(rate.ClassName),
                    SpreadsheetText(rate.ClassDescription),
                    SpreadsheetText(rate.ClassOther),
                    null,
                    SpreadsheetText(rate.LandUse),
                    row.InitialRollYear,
                    rate.MinSqft,
                    rate.MaxSqft,
                    Decimal(rate.MaxTaxRate, 5),
                    SpreadsheetText(rate.MaxTaxUnit),
                    Decimal(rate.MaxTaxQty, 5),
                    SpreadsheetText(rate.MaxTaxQtySource),
                    row.CurrentRollYear,
                    Decimal(row.CurrentMaxTaxRate, 5),
                    SpreadsheetText(MaxTaxText(rate, row.CurrentMaxTaxRate)),
                    Bit(rate.BackupTaxFlag),
                    Decimal(rate.BackupTaxRate, 5),
                    null,
                    null,
                    null,
                    Decimal(row.CurrentBackupTaxRate, 5),
                    SpreadsheetText(rate.BackupTaxText),
                    null);
            }
        }
        return csv.ToString();
    }

    private static IEnumerable<ScheduleCsv> Schedules(ExtractionResult extraction, DateOnly runDate)
    {
        var escalated = EscalationService.Apply(extraction, runDate);
        foreach (var schedule in extraction.Schedules.OrderBy(schedule => schedule.DisplayOrder))
        {
            var rows = escalated.Where(row => row.ScheduleId == schedule.ScheduleId).ToList();
            yield return new ScheduleCsv(schedule, rows);
        }
    }

    private static string? FirstNonEmpty(params string?[] values) =>
        values.FirstOrDefault(value => !string.IsNullOrWhiteSpace(value));

    private static string? EscalationDescription(Escalation escalation)
    {
        var type = escalation.Type?.Trim().ToLowerInvariant();
        var start = string.IsNullOrWhiteSpace(escalation.Start) ? "" : $" from {escalation.Start}";
        return type switch
        {
            "percent_annual" when escalation.Rate is { } rate =>
                $"{rate.ToString("0.########", CultureInfo.InvariantCulture)} annually{start}",
            "multiplier_annual" when escalation.Multiplier is { } multiplier =>
                $"×{multiplier.ToString("0.########", CultureInfo.InvariantCulture)} annually{start}",
            "none" => "None",
            _ => string.IsNullOrWhiteSpace(escalation.Type) ? null : escalation.Type
        };
    }

    private static string? MaxTaxText(RateClass rate, double? current)
    {
        if (current is null)
            return rate.MaximumRuleText ?? $"Stated {rate.StatedRateRole} rate; maximum rule: {rate.MaximumRule}.";
        var amount = current.Value.ToString("N2", CultureInfo.InvariantCulture);
        var unit = rate.MaxTaxUnit ?? "per unit";
        return string.IsNullOrWhiteSpace(rate.ClassDescription)
            ? $"${amount} {unit} — {rate.ClassName}"
            : $"${amount} {unit} — {rate.ClassDescription}";
    }

    private static string? Date(string? value) =>
        DateOnly.TryParse(value, CultureInfo.InvariantCulture, DateTimeStyles.None, out var date)
            ? date.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture)
            : null;

    private static string? Decimal(double? value, int digits) =>
        value is null ? null : Math.Round(value.Value, digits, MidpointRounding.AwayFromZero)
            .ToString("0.########", CultureInfo.InvariantCulture);

    private static int Bit(bool value) => value ? 1 : 0;

    private static string Clip(string value, int max) =>
        value.Length <= max ? value : value[..(max - 3)].TrimEnd() + "...";

    private static string? SpreadsheetText(string? value) =>
        value?.TrimStart().FirstOrDefault() is '=' or '+' or '-' or '@' || value?.FirstOrDefault() is '\t' or '\r' or '\n'
            ? "'" + value
            : value;

    private static void AddRow(StringBuilder csv, params object?[] cells)
    {
        csv.AppendJoin(',', cells.Select(cell =>
            "\"" + (Convert.ToString(cell, CultureInfo.InvariantCulture) ?? "").Replace("\"", "\"\"") + "\""));
        csv.Append("\r\n");
    }

    private sealed record ScheduleCsv(ExtractionSchedule Schedule, List<EscalatedRateClass> Rows)
    {
        public int? RateTypeId => Schedule.RateType
            ?? Rows.Select(row => row.RateClass.RateType).FirstOrDefault(id => id is > 0);

        public bool BackupTaxFlag => !string.IsNullOrWhiteSpace(Schedule.BackupRule)
            || Rows.Any(row => row.RateClass.BackupTaxFlag);

        public string? BackupTaxText => Schedule.BackupRule ?? Rows.Select(row => row.RateClass.BackupTaxText)
            .FirstOrDefault(text => !string.IsNullOrWhiteSpace(text));

        public int InitialRollYear => Schedule.InitialRollYear
            ?? EscalationService.ParseInitialRollYear(Schedule.BaseFiscalYear);
    }
}
