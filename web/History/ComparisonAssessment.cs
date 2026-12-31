using System.Globalization;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;

namespace MelloRoos.Web.History;

// The inventory sees the source only. Neither normalized answers, manual decisions,
// nor workflow identities are inputs. An offline scan can still find individual
// mismatches when a complete independent inventory wasn't commissioned.
internal sealed record InventoryFact(string Kind, string? Area, int? Levy,
    [property:JsonPropertyName("class_name")] string? ClassName,
    string? Selector, string? Basis,
    [property:JsonPropertyName("min_sqft")] int? MinSqft,
    [property:JsonPropertyName("max_sqft")] int? MaxSqft,
    string Field, string Value, int Page, string Quote, string Importance);
internal sealed record SourceInventory(bool Reliable, string[] Gaps, InventoryFact[] Facts);
internal sealed record FactResult(string Key, string Feature, string Scope, string Field,
    string? Expected, string? Actual, int? Page, string? Quote, int Weight, string Status,
    string Reason, string[] Affected, string Finding);
internal sealed record EvidenceEstimate(decimal? Score, int SupportedWeight, int AssessedWeight,
    string[] Gaps, FactResult[] Facts)
{
    public int MaterialConcerns => Facts.Where(f => f.Weight == 5 &&
            f.Status is "missing" or "different" or "additional")
        .Select(f => f.Finding).Distinct().Count();

    public EvidenceEstimate ForFeature(string feature)
    {
        var facts=Facts.Where(f=>f.Feature==feature).ToArray();
        int supported=facts.Where(f=>f.Status=="supported").Sum(f=>f.Weight);
        int assessed=facts.Sum(f=>f.Weight);
        decimal? score=Score!=null && assessed>0 ? Math.Round(100m*supported/assessed,1) : null;
        return new(score,supported,assessed,assessed==0 ?
            [..Gaps,"No independently assessed facts for this task."] : Gaps,facts);
    }
}

internal sealed class ComparisonAssessment
{
    public const string Version = "independent-inventory-v1";
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);
    private readonly List<string> gaps = [];
    private readonly List<InventoryFact> inventory = [];
    private readonly bool reliable;
    private readonly Dictionary<int,string> pages = [];
    private static readonly HashSet<string> ScheduleFields =
    [
        "rate_type_id","cfd_area","initial_roll_year","final_roll_year","escalation_type_id",
        "escalation_rate","escalation_rate_min","escalation_rate_max","escalation_series_id",
        "escalation_index_year","escalation_index_period","escalation_start_date","escalation_end_date",
        "backup_tax_flag","description_short"
    ];
    private static readonly HashSet<string> RateFields =
    [
        "initial_roll_year","backup_tax_flag","class_name","class_description","land_use","min_sqft",
        "max_sqft","max_tax_rate","max_tax_unit","max_tax_qty","max_tax_text"
    ];

    public ComparisonAssessment(string text, string? inventoryJson, string? sourceWarning = null)
    {
        if (!string.IsNullOrWhiteSpace(sourceWarning)) gaps.Add(sourceWarning);
        var parts = Regex.Split(text, @"(?m)^<<<PAGE (\d+)>>>\r?$");
        for (var i = 1; i < parts.Length; i += 2)
        {
            if (!int.TryParse(parts[i],out var page) || !pages.TryAdd(page, Normalize(parts[i+1])))
                gaps.Add("Source page labels are ambiguous.");
        }
        if (pages.Count == 0) gaps.Add("Original prepared text unavailable.");
        SourceInventory? source = null;
        if (inventoryJson != null)
        {
            try { source = JsonSerializer.Deserialize<SourceInventory>(inventoryJson,Json); }
            catch (JsonException) { gaps.Add("Independent inventory cannot be decoded."); }
        }
        if (source?.Facts is not { Length: > 0 })
        {
            gaps.Add("No complete independent inventory. Only explicit source passages were checked.");
            foreach (var group in Scan(parts).GroupBy(f=>Key(f)))
            {
                if (group.Select(f=>Canonical(f.Field,f.Value)).Distinct().Count()==1) inventory.Add(group.First());
                else gaps.Add($"Conflicting passages for {Scope(group.First())} require inspection.");
            }
            return;
        }

        if (!source.Reliable) gaps.Add("The assessor could not establish complete coverage.");
        gaps.AddRange(source.Gaps ?? []);
        var valid = new List<InventoryFact>();
        foreach (var fact in source.Facts)
        {
            if (fact == null || fact.Kind is not ("rate" or "schedule") ||
                !(fact.Kind == "rate" ? RateFields : ScheduleFields).Contains(fact.Field) ||
                string.IsNullOrWhiteSpace(fact.Quote) || string.IsNullOrWhiteSpace(fact.Value) ||
                !pages.TryGetValue(fact.Page, out var page) || !page.Contains(Normalize(fact.Quote)))
            {
                gaps.Add("An inventory fact lacks a valid page citation or field.");
                continue;
            }
            if (fact.Field=="max_tax_rate" && !Regex.Matches(fact.Quote,@"(?<![\d.,])\d[\d,]*(?:\.\d+)?")
                .Any(m=>Canonical(fact.Field,m.Value.TrimEnd(','))==Canonical(fact.Field,fact.Value)))
            {
                gaps.Add($"Cited passage does not contain the stated amount for {Scope(fact)}.");
                continue;
            }
            valid.Add(fact);
        }

        foreach (var group in valid.GroupBy(f => Key(f)))
        {
            var first = group.First();
            if (group.Select(f => Canonical(f.Field,f.Value)).Distinct().Count() != 1)
            {
                gaps.Add($"The inventory has conflicting {first.Field} values for {Scope(first)}.");
                continue;
            }
            inventory.Add(first);
        }
        if (!inventory.Any(f => f.Kind == "rate") ||
            !inventory.Any(f => f.Kind == "schedule") ||
            inventory.Where(f=>f.Kind=="rate").GroupBy(f=>Identity(f)).Any(g=>
                !g.Any(f=>f.Field is "max_tax_rate" or "max_tax_text") ||
                !g.Any(f=>f.Field is "max_tax_unit" or "max_tax_text")))
            gaps.Add("The independent inventory does not cover both governing Schedules and priced Rate assignments.");
        reliable = source.Reliable && gaps.Count == 0;
    }

    // Strictly local evidence. Do not infer table coverage from isolated dollar
    // figures or treat a prepayment index as the maximum's escalation.
    private static IEnumerable<InventoryFact> Scan(string[] pages)
    {
        for (int i = 1; i < pages.Length; i += 2)
        {
            if (!int.TryParse(pages[i],out var page)) continue;
            foreach (var line in pages[i+1].Split('\n'))
            {
                if (line.Length is 0 or > 1500 || Regex.IsMatch(line, @"\b(prepay\w*|costs?|bond)\b",RegexOptions.IgnoreCase)) continue;
                var matches = Regex.Matches(line,
                    @"\bmaximum\s+(?:special\s+)?tax(?:\s+rate)?(?:\s+is|\s+of)?\s*[:=]?\s*\$?([\d,]+(?:\.\d+)?)\s+(per\s+(?:dwelling\s+unit|residential\s+unit|unit|acre|parcel|lot|square\s+foot))\b",
                    RegexOptions.IgnoreCase);
                if (matches.Count != 1) continue;
                var amount = matches[0];
                var designation = Regex.Match(line,@"\bclass\s+([a-z0-9-]+)\b",RegexOptions.IgnoreCase);
                var area = Regex.Match(line,@"\b(?:zone|area)\s+[a-z0-9-]+\b",RegexOptions.IgnoreCase);
                var fact = new InventoryFact("rate",area.Success ? area.Value : null,null,
                    designation.Success ? designation.Value : null,null,amount.Groups[2].Value,
                    null,null,"max_tax_rate",amount.Groups[1].Value,page,line.Trim(),"critical");
                yield return fact;
                yield return fact with { Field="max_tax_unit",Value=amount.Groups[2].Value };
            }
        }
    }

    private static string Normalize(string? value) =>
        Regex.Replace(value?.Trim().ToLowerInvariant() ?? "",@"\s+"," ");

    private static string? Value(JsonElement row,string field) =>
        row.ValueKind == JsonValueKind.Object && row.TryGetProperty(field,out var v)
            && v.ValueKind is not (JsonValueKind.Null or JsonValueKind.Undefined) ? v.ToString() : null;
    private static JsonElement[] ArrayOf(JsonElement row, string field) =>
        row.ValueKind == JsonValueKind.Object && row.TryGetProperty(field,out var v)
            && v.ValueKind == JsonValueKind.Array ? v.EnumerateArray().ToArray() : [];

    private static string Canonical(string field,string? value)
    {
        var raw = Normalize(value);
        if (field == "class_name") return Regex.Replace(raw,@"^class\s+","");
        if (field == "max_tax_unit") return Regex.Replace(raw,@"^per\s+","");
        if (field is "max_tax_rate" or "max_tax_qty" or "min_sqft" or "max_sqft" or
            "escalation_rate" or "escalation_rate_min" or "escalation_rate_max")
        {
            bool percent = raw.EndsWith('%') && field.StartsWith("escalation_");
            if (percent) raw = raw[..^1];
            if (field == "max_tax_rate") raw = raw.TrimStart('$');
            if (Regex.IsMatch(raw,@"^[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$") &&
                decimal.TryParse(raw,NumberStyles.Number,CultureInfo.InvariantCulture,out var number))
                return (percent ? number / 100m : number).ToString("G29",CultureInfo.InvariantCulture);
        }
        return raw;
    }

    private static string Scope(InventoryFact f) => string.Join(" · ",new[] {
        f.Kind == "rate" ? "Rate" : "Schedule",f.Area,f.Levy is int levy ? $"Levy {levy}" : null,
        string.IsNullOrWhiteSpace(f.ClassName) ? null : $"Class {Canonical("class_name",f.ClassName)}",
        f.Selector, f.MinSqft != null || f.MaxSqft != null ? $"{f.MinSqft ?? 0}–{f.MaxSqft?.ToString() ?? "∞"} ft²" : null,
        f.Basis
    }.Where(v=>!string.IsNullOrWhiteSpace(v)));

    private static string Identity(InventoryFact f) => JsonSerializer.Serialize(new[] { f.Kind,
        Normalize(f.Area), f.Levy?.ToString(),Canonical("class_name",f.ClassName), Normalize(f.Selector),
        Canonical("max_tax_unit",f.Basis),f.MinSqft?.ToString(),f.MaxSqft?.ToString() });
    private static string Key(InventoryFact f) => Identity(f)+"#"+f.Field;
    private static string Feature(string field) => field switch
    {
        "max_tax_rate" or "max_tax_text" => "Amount",
        "max_tax_unit" or "max_tax_qty" => "Charge basis",
        "escalation_start_date" or "escalation_end_date" or "initial_roll_year" or "final_roll_year" => "Timing",
        "rate_type_id" or "cfd_area" => "Schedule",
        "backup_tax_flag" => "Backup",
        _ when field.StartsWith("escalation_") => "Escalation",
        _ => "Applicability"
    };

    private sealed record Assignment(JsonElement Row,JsonElement Schedule,string Kind,string[] Rates,JsonElement[] Evidence)
    {
        public string? Get(string field) => Value(field is "cfd_area" or "rate_type_id" ? Schedule : Row,field);
        public bool Matches(InventoryFact f)
        {
            bool Same(string field,string? expected) => f.Field == field || string.IsNullOrWhiteSpace(expected)
                || Canonical(field,expected) == Canonical(field,Get(field));
            // The field being judged is excluded from alignment. A charge unit
            // is evidence about a price, never the only key for a Rate.
            return Kind == f.Kind && Same("cfd_area",f.Area) && Same("rate_type_id",f.Levy?.ToString()) &&
                (Kind=="schedule" || Same("class_name",f.ClassName) && Same("land_use",f.Selector)
                    && Same("min_sqft",f.MinSqft?.ToString()) && Same("max_sqft",f.MaxSqft?.ToString()));
        }
        public bool Cites(InventoryFact f) => Evidence.Any(e =>
            Value(e,"page") == f.Page.ToString() && Value(e,"quote") is string quote &&
            Normalize(quote).Length > 0 && (Normalize(quote).Contains(Normalize(f.Quote)) ||
                Normalize(f.Quote).Contains(Normalize(quote))) && Value(e,"field_name") != f.Field);
    }

    public EvidenceEstimate Assess(JsonElement review)
    {
        var facts = new List<FactResult>();
        var issues = gaps.ToList();
        var schedules = ArrayOf(review,"cfd_schedules");
        var rates = ArrayOf(review,"cfd_rates");
        var quotes = review.TryGetProperty("review_context",out var context) ? ArrayOf(context,"evidence") : [];
        JsonElement[] For(string? id) => quotes.Where(q=> Value(q,"record_key") == id).ToArray();
        var assignments = new List<Assignment>();
        foreach (var schedule in schedules)
        {
            var id = Value(schedule,"schedule_key");
            var linked = rates.Where(r=>Value(r,"schedule_key")==id).ToArray();
            var keys = linked.Select(r=>Value(r,"rate_key") ?? "?").ToArray();
            assignments.Add(new(schedule,schedule,"schedule",keys,For(id)));
            foreach (var rate in linked)
            {
                string key = Value(rate,"rate_key") ?? "?";
                assignments.Add(new(rate,schedule,"rate",[key],For(key)));
            }
        }

        var covered = new HashSet<Assignment>();
        var ambiguous = new HashSet<Assignment>();
        foreach (var f in inventory)
        {
            var matches = assignments.Where(row => row.Matches(f)).ToArray();
            var cited = matches.Where(m=>m.Cites(f)).ToArray();
            if (matches.Length > 1 && cited.Length == 1) matches = cited;
            var row = matches.Length == 1 ? matches[0] : null;
            if (row != null) covered.Add(row);
            else foreach (var possible in matches) ambiguous.Add(possible);

            var actual = row?.Get(f.Field);
            var status = matches.Length > 1 ? "unresolved" : row == null || string.IsNullOrWhiteSpace(actual)
                ? "missing" : Canonical(f.Field,actual) == Canonical(f.Field,f.Value) ? "supported" : "different";
            var reason = status switch {
                "unresolved" => "Several assignments fit. Check the governing Schedule and class.",
                "missing" when row == null => "No matching assignment. Check for an omission or incorrect scope.",
                "missing" => "Field missing from the matched assignment.",
                "different" => "Value differs from the independent reading. Check the cited passage.",
                _ => "Agrees with the independent reading."
            };
            // Display one underlying finding when an entire assignment is absent.
            var finding = row == null ? Identity(f) : Key(f);
            var weight = f.Field is "description_short" or "class_description"
                ? f.Importance switch { "minor"=>1, "significant"=>3, _=>5 } : 5;
            facts.Add(new(Key(f),Feature(f.Field),Scope(f),f.Field,f.Value,actual,
                f.Page,f.Quote,weight,status,reason,row?.Rates ?? [],finding));
        }

        if (reliable)
        {
            // Unmatched rows are potential additions only with a reliable source
            // inventory. Ambiguous candidates are never assumed to be invented.
            int n = 0;
            foreach (var row in assignments.Where(r=>r.Kind=="rate" && !covered.Contains(r) && !ambiguous.Contains(r)))
            {
                var scope = string.Join(" · ",new[] {row.Get("cfd_area"),row.Get("class_name"),row.Get("land_use"),
                    row.Get("max_tax_unit")}.Where(v=>!string.IsNullOrWhiteSpace(v)));
                var quote = row.Evidence.FirstOrDefault();
                var page = int.TryParse(Value(quote,"page"),out var p) ? p : (int?)null;
                var key = $"extra-{++n}";
                facts.Add(new(key,"Coverage",scope,"Rate",null,row.Get("max_tax_rate"),page,Value(quote,"quote"),
                    5,"additional","No matching assignment in the inventory. Check for a duplicate, a misplaced Rate or a missed exception.",
                    row.Rates,key));
            }
        }
        int supported = facts.Where(f=>f.Status=="supported").Sum(f=>f.Weight);
        int assessed = facts.Sum(f=>f.Weight);
        decimal? score = reliable && assessed > 0 ? Math.Round(100m*supported/assessed,1) : null;
        return new(score,supported,assessed,issues.Distinct().ToArray(),facts.ToArray());
    }
}
