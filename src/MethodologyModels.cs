using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;
using MelloRoos.Models;

namespace MelloRoos;

// This is an intermediate interpretation of the RMA, not the exported table shape.
// Evidence and conditional rules stay here; CfdTableProjection exports only DDL columns.
public sealed class MethodologyDraft
{
    public List<MethodologySchedule> Schedules { get; set; } = [];
    public List<MethodologyRate> Rates { get; set; } = [];
    public List<string> ReviewFlags { get; set; } = [];
}

public sealed class MethodologyEvidence
{
    public int Page { get; set; }
    public string Quote { get; set; } = "";
}

public sealed class MethodologyEscalation
{
    public string Kind { get; set; } = "unknown";
    public decimal? AnnualRate { get; set; }
    public string? FirstIncreaseDate { get; set; }
    public string? Description { get; set; }
}

public sealed class MethodologySchedule
{
    public string Key { get; set; } = "";
    public int? RateTypeId { get; set; }
    public string? CfdArea { get; set; }
    public string? Description { get; set; }
    public int? InitialRollYear { get; set; }
    public int? FinalRollYear { get; set; }
    public string? FinalRollYearText { get; set; }
    public int? Term { get; set; }
    public string? ExpirationDate { get; set; }
    public MethodologyEscalation Escalation { get; set; } = new();
    public string? BackupRule { get; set; }
    public string? OtherMaximumRule { get; set; }
    public MethodologyEvidence Evidence { get; set; } = new();
}

public sealed class MethodologyRate
{
    public string ScheduleKey { get; set; } = "";
    public string? ClassId { get; set; }
    public string? ClassName { get; set; }
    public string? ClassDescription { get; set; }
    public string? ClassOther { get; set; }
    public string? LandUse { get; set; }
    public int? MinSqft { get; set; }
    public int? MaxSqft { get; set; }
    public decimal? StatedRate { get; set; }
    public string? RateUnit { get; set; }
    // assigned | maximum | backup | reduction | unknown
    public string StatedRateRole { get; set; } = "unknown";
    // direct | greater_of_backup | phase_adjusted | annexation_reduction |
    // administrative_reduction | unknown
    public string MaximumRule { get; set; } = "unknown";
    public string? MaximumRuleText { get; set; }
    // Older methodology drafts only supplied the rate rule and text.
    public bool? BackupTaxFlag { get; set; }
    public string? BackupText { get; set; }
    public bool BackupEscalatesWithSchedule { get; set; }
    public decimal? CurrentMaxTaxRateOverride { get; set; }
    public MethodologyEvidence Evidence { get; set; } = new();
}
