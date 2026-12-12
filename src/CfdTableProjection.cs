using System.Globalization;
using System.Text.Json;

namespace MelloRoos;

/// <summary>Only columns in the supplied 2026-12-10 cfd_types/cfd_rates DDL.</summary>
public sealed class CfdTableOutput
{
    public List<Dictionary<string, object?>> CfdTypes { get; set; } = [];
    public List<Dictionary<string, object?>> CfdRates { get; set; } = [];
}

public static class CfdTableProjection
{
    public static readonly string[] TypeColumns =
    [
        "cfd_type_id", "debt_id", "rate_type_id", "cfd_area", "display_order",
        "description", "description_short", "initial_roll_year", "final_roll_year",
        "final_roll_year_text", "term", "expiration_date", "escalation_type_id",
        "escalation_series_id", "escalation_index_year", "escalation_index_period",
        "escalation_rate", "escalation_rate_min", "escalation_rate_max",
        "escalation_start_date", "escalation_end_date", "escalation_description",
        "backup_tax_flag", "backup_tax_type_id", "backup_tax_type_text",
        "created_by", "created_date", "modified_by", "modified_date",
        "verified_by", "verified_date", "is_verified", "row_version"
    ];

    public static readonly string[] RateColumns =
    [
        "rate_id", "debt_id", "cfd_type_id", "display_order", "class_id",
        "class_name", "class_description", "class_other", "land_use_type_id",
        "land_use", "initial_roll_year", "min_sqft", "max_sqft", "max_tax_rate",
        "max_tax_unit", "max_tax_qty", "max_tax_qty_source", "current_roll_year",
        "current_max_tax_rate", "max_tax_text", "backup_tax_flag", "backup_tax_rate",
        "backup_tax_unit", "backup_tax_qty", "backup_tax_amount",
        "current_backup_tax_rate", "backup_tax_text", "nost_type_id",
        "created_by", "created_date", "modified_by", "modified_date",
        "verified_by", "verified_date", "is_verified", "row_version"
    ];

    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.SnakeCaseLower,
        PropertyNameCaseInsensitive = true,
        WriteIndented = true
    };

    public static CfdTableOutput Build(MethodologyDraft draft, int debtId, DateOnly runDate)
    {
        if (debtId <= 0)
            throw new ArgumentOutOfRangeException(nameof(debtId));
        if (draft.Schedules.Count == 0 || draft.Rates.Count == 0)
            throw new InvalidOperationException("No CFD schedules or rate rows were extracted.");

        var output = new CfdTableOutput();
        var ids = new Dictionary<string, int>(StringComparer.Ordinal);
        var rollYear = runDate.Month >= 7 ? runDate.Year : runDate.Year - 1;

        for (var i = 0; i < draft.Schedules.Count; i++)
        {
            var s = draft.Schedules[i];
            if (s.InitialRollYear is null or < 1800 or > 2200)
                throw new InvalidOperationException($"initial_roll_year must be verified for schedule {s.Key}.");
            if (s.RateTypeId is null or < 1 or > 4)
                throw new InvalidOperationException($"rate_type_id must be resolved for schedule {s.Key}.");
            if (!ids.TryAdd(s.Key, -i - 1))
                throw new InvalidOperationException($"Duplicate schedule key: {s.Key}.");

            var row = Blank(TypeColumns);
            row["cfd_type_id"] = -i - 1; // preview-only key; SQL uses the generated IDENTITY
            row["debt_id"] = debtId;
            row["rate_type_id"] = s.RateTypeId;
            row["cfd_area"] = Limit(s.CfdArea, 100);
            row["display_order"] = i + 1;
            row["description"] = Limit(Join(s.Description, s.OtherMaximumRule), 2000);
            row["description_short"] = Shorten(s.Description, 200);
            row["initial_roll_year"] = s.InitialRollYear;
            row["final_roll_year"] = s.FinalRollYear;
            row["final_roll_year_text"] = Limit(s.FinalRollYearText, 2000);
            row["term"] = s.Term;
            row["expiration_date"] = s.ExpirationDate;
            row["escalation_rate"] = s.Escalation.Kind == "fixed_percent" ? s.Escalation.AnnualRate : null;
            row["escalation_start_date"] = s.Escalation.FirstIncreaseDate;
            row["escalation_description"] = s.Escalation.Description;
            row["backup_tax_flag"] = !string.IsNullOrWhiteSpace(s.BackupRule);
            row["backup_tax_type_text"] = Limit(s.BackupRule, 2000);
            row["is_verified"] = false;
            output.CfdTypes.Add(row);
        }

        foreach (var (r, index) in draft.Rates.Select((rate, index) => (rate, index)))
        {
            if (!ids.TryGetValue(r.ScheduleKey, out var typeId))
                throw new InvalidOperationException($"Rate {index + 1} references an unknown schedule.");
            var s = draft.Schedules[-typeId - 1];
            if (r.StatedRate is null || r.StatedRate < 0)
                throw new InvalidOperationException($"Rate {index + 1} has no verified amount.");
            if (decimal.Round(r.StatedRate.Value, 5) != r.StatedRate.Value ||
                r.BackupRate is decimal backup && decimal.Round(backup, 5) != backup)
                throw new InvalidOperationException($"Rate {index + 1} exceeds the five-decimal SQL rate precision.");

            var row = Blank(RateColumns);
            row["debt_id"] = debtId;
            row["cfd_type_id"] = typeId;
            row["display_order"] = index + 1;
            row["class_id"] = Limit(r.ClassId, 50);
            row["class_name"] = Limit(r.ClassName, 100);
            row["class_description"] = Limit(r.ClassDescription, 250);
            row["class_other"] = Limit(r.ClassOther, 100);
            row["land_use"] = Limit(r.LandUse, 100);
            row["initial_roll_year"] = s.InitialRollYear;
            row["min_sqft"] = r.MinSqft;
            row["max_sqft"] = r.MaxSqft;
            // The stated table rate is kept as the original numerical basis. The text
            // discloses when it is assigned rather than the complete legal maximum.
            row["max_tax_rate"] = r.StatedRate;
            row["max_tax_unit"] = Limit(r.RateUnit, 100);
            row["current_roll_year"] = rollYear;
            row["current_max_tax_rate"] = r.CurrentMaxTaxRateOverride
                ?? (r.StatedRateRole == "maximum" && r.MaximumRule == "direct"
                    ? Escalate(r.StatedRate.Value, s.Escalation, runDate)
                    : null);
            row["max_tax_text"] = Limit(Join(
                r.StatedRateRole == "maximum" ? null : $"Table amount is {r.StatedRateRole} special tax; legal maximum may differ.",
                r.MaximumRuleText ?? MaximumRuleDescription(r.MaximumRule)), 500);
            row["backup_tax_flag"] = r.MaximumRule == "greater_of_backup" ||
                r.BackupRate is not null || !string.IsNullOrWhiteSpace(r.BackupText);
            row["backup_tax_rate"] = r.BackupRate;
            row["backup_tax_unit"] = Limit(r.BackupUnit, 100);
            row["current_backup_tax_rate"] = r.BackupRate is not null && r.BackupEscalatesWithSchedule
                ? Escalate(r.BackupRate.Value, s.Escalation, runDate)
                : null;
            row["backup_tax_text"] = Limit(r.BackupText, 1000);
            row["is_verified"] = false;
            output.CfdRates.Add(row);
        }

        return output;
    }

    public static CfdTableOutput Deserialize(string json)
    {
        var output = JsonSerializer.Deserialize<CfdTableOutput>(json, JsonOptions)
            ?? throw new InvalidOperationException("Normalized JSON is empty.");
        if (output.CfdTypes.Count == 0 || output.CfdRates.Count == 0)
            throw new InvalidOperationException("Normalized JSON must contain cfd_types and cfd_rates.");
        ValidateColumns(output.CfdTypes, TypeColumns, "cfd_types");
        ValidateColumns(output.CfdRates, RateColumns, "cfd_rates");
        foreach (var row in output.CfdTypes.Concat(output.CfdRates))
            if (GetInt(row, "initial_roll_year") is null)
                throw new InvalidOperationException("Every output row requires initial_roll_year.");
        return output;
    }

    public static bool IsTableShape(string json)
    {
        using var document = JsonDocument.Parse(json);
        return document.RootElement.ValueKind == JsonValueKind.Object &&
            document.RootElement.TryGetProperty("cfd_types", out _) &&
            document.RootElement.TryGetProperty("cfd_rates", out _);
    }

    public static string Serialize(CfdTableOutput output) => JsonSerializer.Serialize(output, JsonOptions);

    public static void ValidateContext(CfdTableOutput output, int debtId, DateOnly runDate)
    {
        var currentRollYear = runDate.Month >= 7 ? runDate.Year : runDate.Year - 1;
        var parents = output.CfdTypes.ToDictionary(
            row => GetInt(row, "cfd_type_id")
                ?? throw new InvalidOperationException("A parent cfd_type_id placeholder is required."));
        foreach (var parent in output.CfdTypes)
        {
            if (GetInt(parent, "debt_id") != debtId)
                throw new InvalidOperationException("Parent debt_id does not match this review.");
            if (GetInt(parent, "initial_roll_year") is null)
                throw new InvalidOperationException("Every parent requires initial_roll_year.");
        }
        foreach (var rate in output.CfdRates)
        {
            if (GetInt(rate, "debt_id") != debtId)
                throw new InvalidOperationException("Rate debt_id does not match this review.");
            if (GetInt(rate, "current_roll_year") != currentRollYear)
                throw new InvalidOperationException($"current_roll_year must be {currentRollYear} for this review.");
            if (GetInt(rate, "cfd_type_id") is not int id || !parents.TryGetValue(id, out var parent))
                throw new InvalidOperationException("Every rate must link to a parent cfd_type_id.");
            if (GetInt(rate, "initial_roll_year") != GetInt(parent, "initial_roll_year"))
                throw new InvalidOperationException("Rate initial_roll_year must match its parent.");
        }
    }

    public static int? GetInt(Dictionary<string, object?> row, string key)
    {
        if (!row.TryGetValue(key, out var value) || value is null) return null;
        if (value is int i) return i;
        if (value is JsonElement { ValueKind: JsonValueKind.Number } el && el.TryGetInt32(out var n)) return n;
        return int.TryParse(value.ToString(), NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsed) ? parsed : null;
    }

    public static string? GetText(Dictionary<string, object?> row, string key) =>
        !row.TryGetValue(key, out var value) || value is null ? null :
        value is JsonElement { ValueKind: JsonValueKind.Null } ? null : value.ToString();

    private static Dictionary<string, object?> Blank(IEnumerable<string> columns) =>
        columns.ToDictionary(column => column, _ => (object?)null, StringComparer.Ordinal);

    private static void ValidateColumns(IEnumerable<Dictionary<string, object?>> rows, string[] columns, string table)
    {
        var allowed = columns.ToHashSet(StringComparer.Ordinal);
        foreach (var row in rows)
        {
            var extra = row.Keys.FirstOrDefault(key => !allowed.Contains(key));
            if (extra is not null)
                throw new InvalidOperationException($"{table} has a column not in the supplied DDL: {extra}.");
        }
    }

    private static decimal? Escalate(decimal original, MethodologyEscalation escalation, DateOnly runDate)
    {
        if (escalation.Kind == "none") return original;
        if (escalation.Kind != "fixed_percent" || escalation.AnnualRate is null ||
            !DateOnly.TryParseExact(escalation.FirstIncreaseDate, "yyyy-MM-dd", CultureInfo.InvariantCulture,
                DateTimeStyles.None, out var start)) return null;
        var amount = original;
        for (var date = start; date <= runDate; date = date.AddYears(1))
            amount *= 1 + escalation.AnnualRate.Value;
        return decimal.Round(amount, 5, MidpointRounding.AwayFromZero);
    }

    private static string? Join(string? first, string? second) =>
        string.Join(" ", new[] { first, second }.Where(s => !string.IsNullOrWhiteSpace(s))) is { Length: > 0 } joined ? joined : null;

    private static string? MaximumRuleDescription(string rule) => rule switch
    {
        "direct" => null,
        "greater_of_backup" => "Maximum is the greater of assigned and backup tax; parcel or map inputs may be needed.",
        "phase_adjusted" => "Table rate may increase to satisfy the phase minimum revenue.",
        "annexation_reduction" => "Original rate decreases as annexation areas join.",
        "administrative_reduction" => "An authorized reduction may change this rate; verify the executed record.",
        _ => "Maximum rule requires review."
    };

    private static string? Limit(string? value, int length)
    {
        if (value is not null && value.Length > length)
            throw new InvalidOperationException($"A source value exceeds a {length}-character SQL column; review and shorten it.");
        return value;
    }

    private static string? Shorten(string? value, int length) =>
        value is null || value.Length <= length ? value : value[..length];
}
