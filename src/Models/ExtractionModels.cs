using System.Text.Json.Serialization;

namespace MelloRoos.Models;

public sealed class Escalation
{
    [JsonPropertyName("type")]
    public string Type { get; set; } = "none";

    [JsonPropertyName("rate")]
    public double? Rate { get; set; }

    [JsonPropertyName("multiplier")]
    public double? Multiplier { get; set; }

    [JsonPropertyName("start")]
    public string? Start { get; set; }

    [JsonPropertyName("index_name")]
    public string? IndexName { get; set; }

    [JsonPropertyName("rate_min")]
    public double? RateMin { get; set; }

    [JsonPropertyName("rate_max")]
    public double? RateMax { get; set; }

    [JsonPropertyName("rule_text")]
    public string? RuleText { get; set; }
}

public sealed class Source
{
    [JsonPropertyName("cfd_name")]
    public string CfdName { get; set; } = "";

    [JsonPropertyName("agency")]
    public string Agency { get; set; } = "";

    [JsonPropertyName("base_fiscal_year")]
    public string BaseFiscalYear { get; set; } = "";

    [JsonPropertyName("variant")]
    public string Variant { get; set; } = "unknown";

    [JsonPropertyName("escalation")]
    public Escalation Escalation { get; set; } = new();
}

/// <summary>
/// A distinct tax regime described by the RMA. One-time rates remain rate rows
/// in their owning schedule; they do not create a schedule of their own.
/// </summary>
public sealed class ExtractionSchedule
{
    [JsonPropertyName("schedule_id")]
    public int ScheduleId { get; set; }

    [JsonPropertyName("display_order")]
    public int DisplayOrder { get; set; } = 1;

    [JsonPropertyName("name")]
    public string Name { get; set; } = "";

    [JsonPropertyName("cfd_type")]
    public string? CfdType { get; set; }

    [JsonPropertyName("base_fiscal_year")]
    public string BaseFiscalYear { get; set; } = "";

    [JsonPropertyName("initial_roll_year")]
    public int? InitialRollYear { get; set; }

    [JsonPropertyName("cfd_area")]
    public string? CfdArea { get; set; }

    [JsonPropertyName("backup_rule")]
    public string? BackupRule { get; set; }

    [JsonPropertyName("other_maximum_rule")]
    public string? OtherMaximumRule { get; set; }

    [JsonPropertyName("escalation")]
    public Escalation Escalation { get; set; } = new();

    [JsonPropertyName("rate_type")]
    public int? RateType { get; set; }

    [JsonPropertyName("calculation_type")]
    public int? CalculationType { get; set; }

    [JsonPropertyName("calculation_type_reason")]
    public string? CalculationTypeReason { get; set; }

    [JsonPropertyName("source_page")]
    public int? SourcePage { get; set; }

    [JsonPropertyName("source_quote")]
    public string? SourceQuote { get; set; }
}

public sealed class RateClass
{
    [JsonPropertyName("schedule_id")]
    public int ScheduleId { get; set; } = 1;

    [JsonPropertyName("class_id")]
    public int ClassId { get; set; }

    [JsonPropertyName("base_fiscal_year")]
    public string? BaseFiscalYear { get; set; }

    [JsonPropertyName("class_name")]
    public string ClassName { get; set; } = "";

    [JsonPropertyName("class_description")]
    public string? ClassDescription { get; set; }

    [JsonPropertyName("class_other")]
    public string? ClassOther { get; set; }

    [JsonPropertyName("land_use")]
    public string? LandUse { get; set; }

    [JsonPropertyName("min_sqft")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public int? MinSqft { get; set; }

    [JsonPropertyName("max_sqft")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public int? MaxSqft { get; set; }

    [JsonPropertyName("sqft_bounds_not_applicable")]
    public bool SqftBoundsNotApplicable { get; set; }

    [JsonPropertyName("max_tax_rate")]
    public double? MaxTaxRate { get; set; }

    [JsonPropertyName("stated_rate_role")]
    public string StatedRateRole { get; set; } = "unknown";

    [JsonPropertyName("maximum_rule")]
    public string MaximumRule { get; set; } = "unknown";

    [JsonPropertyName("maximum_rule_text")]
    public string? MaximumRuleText { get; set; }

    [JsonPropertyName("backup_escalates_with_schedule")]
    public bool BackupEscalatesWithSchedule { get; set; }

    [JsonPropertyName("current_max_tax_rate")]
    public double? CurrentMaxTaxRateOverride { get; set; }

    [JsonPropertyName("max_tax_unit")]
    public string? MaxTaxUnit { get; set; }

    [JsonPropertyName("max_tax_qty")]
    public double? MaxTaxQty { get; set; }

    [JsonPropertyName("max_tax_qty_source")]
    public string? MaxTaxQtySource { get; set; }

    [JsonPropertyName("backup_tax_flag")]
    public bool BackupTaxFlag { get; set; }

    [JsonPropertyName("backup_tax_rate")]
    public double? BackupTaxRate { get; set; }

    [JsonPropertyName("backup_tax_text")]
    public string? BackupTaxText { get; set; }

    [JsonPropertyName("display_order")]
    public int DisplayOrder { get; set; } = 1;

    [JsonPropertyName("rate_type")]
    public int? RateType { get; set; }

    [JsonPropertyName("source_page")]
    public int? SourcePage { get; set; }

    [JsonPropertyName("source_quote")]
    public string? SourceQuote { get; set; }
}

public sealed class ExtractionResult
{
    [JsonIgnore]
    public List<ExtractionModel> Models { get; } = [];

    [JsonPropertyName("source")]
    public Source Source { get; set; } = new();

    [JsonPropertyName("schedules")]
    public List<ExtractionSchedule> Schedules { get; set; } = [];

    [JsonPropertyName("rate_classes")]
    public List<RateClass> RateClasses { get; set; } = [];

    [JsonPropertyName("one_time_taxes")]
    public List<RateClass> OneTimeTaxes { get; set; } = [];

    [JsonPropertyName("extraction_confidence")]
    public string ExtractionConfidence { get; set; } = "medium";

    [JsonPropertyName("flags")]
    public List<string> Flags { get; set; } = [];
}

public sealed class EscalatedRateClass
{
    public required RateClass RateClass { get; init; }
    public int ScheduleId { get; init; }
    public required string BaseFiscalYear { get; init; }
    public required Escalation Escalation { get; init; }
    public int InitialRollYear { get; init; }
    public int CurrentRollYear { get; init; }
    public double? CurrentMaxTaxRate { get; init; }
    public double? CurrentBackupTaxRate { get; init; }
}

public sealed class TextAcquisitionResult
{
    public required string Text { get; init; }
    public required string Method { get; init; }
    public int CharCount { get; init; }
    public int? PageCount { get; init; }
}

public sealed class TextAcquisitionOptions
{
    public Action<string>? ReportProgress { get; init; }
    public bool ForceOcr { get; init; }
    public int? FirstPage { get; init; }
    public int? LastPage { get; init; }
    public int Dpi { get; init; } = 300;
    public string TesseractPsm { get; init; } = "6";
}
