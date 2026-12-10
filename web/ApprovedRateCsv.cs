using System.Globalization;
using System.Text;

namespace MelloRoos.Web;

internal static class ApprovedRateCsv
{
    public static string Write(SqlRun run)
    {
        var extraction = LlmExtractor.Deserialize(run.ExtractionJson);
        var rows = EscalationService.Apply(extraction, run.RunDate);
        var oneTime = extraction.OneTimeTaxes.ToHashSet();
        var csv = new StringBuilder();
        AddRow(csv, "Original Path", "Debt ID", "Run Date", "Approval ID", "Rate Schedule", "Display Order",
            "Class ID", "Class Name", "Class Description", "Class Other", "Land Use", "Min Sq Ft", "Max Sq Ft",
            "Initial Roll Year",
            "Current Roll Year", "Base Maximum", "Current Maximum", "Unit", "Quantity", "Quantity Source",
            "Backup Tax Applies", "Base Backup Tax", "Current Backup Tax", "Backup Tax Text", "Rate Type");

        foreach (var row in rows)
        {
            var rate = row.RateClass;
            AddRow(csv, SpreadsheetText(run.OriginalPath), run.DebtId, run.RunDate.ToString("yyyy-MM-dd"),
                run.Id, oneTime.Contains(rate) ? "One-time" : "Recurring",
                rate.DisplayOrder, rate.ClassId, SpreadsheetText(rate.ClassName), SpreadsheetText(rate.ClassDescription),
                SpreadsheetText(rate.ClassOther), SpreadsheetText(rate.LandUse), rate.MinSqft, rate.MaxSqft,
                row.InitialRollYear,
                row.CurrentRollYear, rate.MaxTaxRate, row.CurrentMaxTaxRate, SpreadsheetText(rate.MaxTaxUnit),
                rate.MaxTaxQty, SpreadsheetText(rate.MaxTaxQtySource), rate.BackupTaxFlag, rate.BackupTaxRate,
                row.CurrentBackupTaxRate, SpreadsheetText(rate.BackupTaxText), rate.RateType);
        }
        return csv.ToString();
    }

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
}
