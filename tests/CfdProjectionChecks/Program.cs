using MelloRoos;
using MelloRoos.Models;

var runDate = new DateOnly(2026, 7, 1);

// Elsinore: the developed table is ASSIGNED tax. Its legal maximum also
// depends on a Final Map backup calculation, so a current maximum is unknown.
var elsinore = new MethodologyDraft
{
    Schedules = [Schedule("districtwide", 2017, 0.02m, "2018-07-01", backup: "Greater of assigned and Final Map backup")],
    Rates =
    [
        Rate("districtwide", "1", 3216.10m, "per Unit", "assigned", "greater_of_backup", 0, 2399),
        Rate("districtwide", "Undeveloped", 18189.73m, "per Acre", "maximum", "administrative_reduction")
    ]
};
var e = CfdTableProjection.Build(elsinore, 209445, runDate);
Check(e.CfdTypes.Count == 1 && e.CfdRates.Count == 2, "Elsinore schedule structure");
Check(e.CfdRates[0]["current_max_tax_rate"] is null, "Elsinore backup must not become a fabricated maximum");
Check(Equals(e.CfdRates[0]["max_tax_rate"], 3216.10m), "Elsinore original assigned basis retained");
Check(e.CfdRates[1]["current_max_tax_rate"] is null, "Elsinore possible pre-bond reduction remains unresolved");

// Folsom: a phase minimum-revenue floor can raise the residential table rate;
// phase is not a separate CFD Area.
var folsom = new MethodologyDraft
{
    Schedules = [Schedule("districtwide", 2017, 0.02m, "2018-07-01")],
    Rates =
    [
        Rate("districtwide", "Single Family", 1700m, "per Residential Unit", "maximum", "phase_adjusted"),
        Rate("districtwide", "Undeveloped", 7200m, "per Acre", "maximum", "direct")
    ]
};
var f = CfdTableProjection.Build(folsom, 209059, runDate);
Check(f.CfdTypes[0]["cfd_area"] is null, "Folsom phases are not CFD Areas");
Check(f.CfdRates[0]["current_max_tax_rate"] is null, "Folsom phase-adjusted maximum is conditional");
Check(f.CfdRates[1]["current_max_tax_rate"] is decimal m && m > 7200m,
    "Folsom direct acreage rate escalates");

// Fillmore: original CFD property and Future Annexation Area 1 need different
// parent records. Their child rows must link to the generated parent IDs.
var fillmore = new MethodologyDraft
{
    Schedules =
    [
        Schedule("original", 2008, null, null, area: "Original CFD No. 6 Property"),
        Schedule("area1", 2008, null, null, area: "Future Annexation Area 1")
    ],
    Rates =
    [
        Rate("original", "Developable", 13913m, "per Acre", "maximum", "annexation_reduction"),
        Rate("area1", "Developable", 1804m, "per Acre", "maximum", "direct")
    ]
};
var fi = CfdTableProjection.Build(fillmore, 207684, runDate);
var sql = CfdSqlGenerator.Generate(fi);
Check(Equals(fi.CfdRates[0]["cfd_type_id"], -1) && Equals(fi.CfdRates[1]["cfd_type_id"], -2),
    "Fillmore child-parent linkage");
Check(sql.Contains("SET @cfd_type_2 = CONVERT(int, SCOPE_IDENTITY())") &&
      sql.Contains("@cfd_type_2,", StringComparison.Ordinal), "SQL uses inserted parent ID for child");
Check(fi.CfdRates[0]["current_max_tax_rate"] is null, "Original Fillmore rate requires annexation history");

// IA 2: preserve the backup formula and applicability without separate numeric backup fields.
var ia2 = new MethodologyDraft
{
    Schedules = [Schedule("ia2", 2024, 0.02m, "2025-07-01", area: "Improvement Area No. 2",
        backup: "Greater of assigned and $17,390 per Acre backup")],
    Rates =
    [
        Rate("ia2", "1", 3000m, "per Dwelling Unit", "assigned", "greater_of_backup", 2200, null,
            backupText: "$17,390 per Acre"),
        Rate("ia2", "Undeveloped", 17390m, "per Acre", "maximum", "direct")
    ]
};
var ia = CfdTableProjection.Build(ia2, 210418, runDate);
Check(ia.CfdRates[0]["current_max_tax_rate"] is null, "IA2 legal maximum needs parcel acreage");
Check(Equals(ia.CfdRates[0]["backup_tax_flag"], true) &&
      Equals(ia.CfdRates[0]["backup_tax_text"], "$17,390 per Acre"),
    "IA2 backup is represented by flag and formula text");
Check(!ia.CfdRates[0].ContainsKey("backup_tax_rate") &&
      !ia.CfdRates[0].ContainsKey("backup_tax_unit") &&
      !ia.CfdRates[0].ContainsKey("backup_tax_qty") &&
      !ia.CfdRates[0].ContainsKey("backup_tax_amount"),
    "Removed numeric backup columns are absent from the table shape");
Check(CfdTableProjection.IsTableShape(CfdTableProjection.Serialize(ia)), "new table output recognized");

var missingYear = new MethodologyDraft
{
    Schedules = [new MethodologySchedule { Key = "missing", RateTypeId = 1 }],
    Rates = [Rate("missing", "1", 100m, "per Unit", "maximum", "direct")]
};
ExpectFailure(() => CfdTableProjection.Build(missingYear, 1, runDate),
    "missing initial_roll_year must stop export");
var extraColumnJson = CfdTableProjection.Serialize(ia).Replace("\"rate_id\": null,",
    "\"rate_id\": null, \"invented_field\": 1,", StringComparison.Ordinal);
ExpectFailure(() => CfdTableProjection.Deserialize(extraColumnJson),
    "a column outside the supplied DDL must be rejected");

foreach (var output in new[] { e, f, fi, ia })
{
    CfdTableProjection.ValidateContext(output,
        CfdTableProjection.GetInt(output.CfdTypes[0], "debt_id")!.Value, runDate);
    var roundTrip = CfdTableProjection.Deserialize(CfdTableProjection.Serialize(output));
    Check(roundTrip.CfdTypes.All(row => row.Keys.ToHashSet().SetEquals(CfdTableProjection.TypeColumns)),
        "parent output has only supplied DDL columns");
    Check(roundTrip.CfdRates.All(row => row.Keys.ToHashSet().SetEquals(CfdTableProjection.RateColumns)),
        "rate output has only supplied DDL columns");
    Check(roundTrip.CfdTypes.Concat(roundTrip.CfdRates).All(row =>
        CfdTableProjection.GetInt(row, "initial_roll_year") is not null),
        "every output row has initial_roll_year");
    Check(CfdSqlGenerator.Generate(roundTrip).Contains("INSERT INTO [dbo].[cfd_rates]"),
        "reviewed JSON generates CFD SQL");
}

var extraction = new ExtractionResult
{
    Schedules = [new ExtractionSchedule
    {
        ScheduleId = 1, Name = "Facilities", RateType = 1, InitialRollYear = 2017,
        BaseFiscalYear = "2017-18", BackupRule = "Greater of assigned and map backup",
        Escalation = new Escalation { Type = "percent_annual", Rate = 0.02, Start = "2018-07-01" }
    }],
    RateClasses = [new RateClass
    {
        ScheduleId = 1, ClassId = 1, ClassName = "Land Use Class 1",
        MaxTaxRate = 3216.10, MaxTaxUnit = "Unit", StatedRateRole = "assigned",
        MaximumRule = "greater_of_backup", MaximumRuleText = "Greater of assigned and Final Map backup."
    }]
};
var adapted = CfdExtractionProjection.Build(extraction, 209445, runDate);
Check(adapted.CfdRates[0]["current_max_tax_rate"] is null,
    "web extraction adapter leaves conditional legal maximum blank");
Check(CfdExtractionProjection.GenerateSql(extraction, 209445, runDate)
    .Contains("INSERT INTO [dbo].[cfd_types]"), "web extraction generates CFD SQL");

Check(Equals(adapted.CfdTypes[0]["backup_tax_flag"], false) &&
      Equals(adapted.CfdRates[0]["backup_tax_flag"], false), "Explicit false overrides rule text");
extraction.Schedules[0].BackupRule = null;
extraction.RateClasses.Add(new RateClass { ScheduleId = 1, ClassId = 2, MaxTaxRate = 100,
    MaxTaxUnit = "Unit", BackupTaxFlag = true });
var mixed = CfdExtractionProjection.Build(extraction, 209445, runDate);
Check(Equals(mixed.CfdTypes[0]["backup_tax_flag"], true) &&
      Equals(mixed.CfdRates[0]["backup_tax_flag"], false) &&
      Equals(mixed.CfdRates[1]["backup_tax_flag"], true), "Mixed coverage rolls up from rates");

Console.WriteLine("CFD methodology projection checks passed.");

static MethodologySchedule Schedule(string key, int year, decimal? annualRate, string? firstIncrease,
    string? area = null, string? backup = null) => new()
{
    Key = key,
    RateTypeId = 1,
    CfdArea = area,
    InitialRollYear = year,
    BackupRule = backup,
    Escalation = annualRate is null
        ? new MethodologyEscalation { Kind = "none" }
        : new MethodologyEscalation { Kind = "fixed_percent", AnnualRate = annualRate, FirstIncreaseDate = firstIncrease }
};

static MethodologyRate Rate(string schedule, string classId, decimal amount, string unit,
    string role, string maximumRule, int? minSqft = null, int? maxSqft = null,
    string? backupText = null) => new()
{
    ScheduleKey = schedule,
    ClassId = classId,
    ClassName = classId,
    MinSqft = minSqft,
    MaxSqft = maxSqft,
    StatedRate = amount,
    RateUnit = unit,
    StatedRateRole = role,
    MaximumRule = maximumRule,
    BackupText = backupText
};

static void Check(bool okay, string message)
{
    if (!okay) throw new Exception($"FAILED: {message}");
}

static void ExpectFailure(Action action, string message)
{
    try { action(); }
    catch (InvalidOperationException) { return; }
    throw new Exception($"FAILED: {message}");
}
