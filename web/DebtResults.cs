using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace MelloRoos.Web;

internal static class DebtResults
{
    internal static string WithScheduleHint(string source, int count) => count < 2 ? source :
        $"Review instruction: This RMA has {count} matching Debt IDs. Look for at least {count} independently governed " +
        "sets of schedules. Check Facilities, Services, Maintenance and separate areas or rules. " +
        "If fewer are supported, report the gap in issues. Never invent schedules or assign IDs.\n\n" + source;

    // The exporter accepts debt_id for manual edits. An extractor may never supply it.
    internal static string WithoutModelIds(string raw)
    {
        if (JsonNode.Parse(raw) is not JsonObject review) return raw;
        var removed = false;
        void Strip(JsonNode? list)
        {
            if (list is not JsonArray rows) return;
            foreach (var row in rows.OfType<JsonObject>())
            {
                removed |= row.Remove("debt_id");
                Strip(row["rates"]);
            }
        }
        Strip(review["schedules"]);
        Strip(review["cfd_schedules"]);
        Strip(review["cfd_rates"]);
        return removed ? review.ToJsonString() : raw;
    }

    private static string Purpose(JsonElement schedule) =>
        (schedule.TryGetProperty("rate_type_id", out var purpose) ? purpose.ToString() : "") switch
        {
            "1" => "Facilities", "2" => "Services", "3" => "Maintenance", "4" => "Environment", _ => "Unknown"
        };

    internal static async Task<BamlCfdReviewResult[]> SplitAsync(BamlCfdReviewResult result, int[] ids,
        string? verifiedPath, CancellationToken ct, string? sourceText = null, string? metadataJson = null,
        int? repairDebtCount = null)
    {
        if (!result.RawReview.TryGetProperty("cfd_schedules", out var rows) || rows.ValueKind != JsonValueKind.Array ||
            rows.EnumerateArray().Any(s => s.ValueKind != JsonValueKind.Object))
            return [result with { CandidateDebtIds = verifiedPath == null ? [] : ids }];
        var schedules = rows.EnumerateArray().ToArray();
        var purposes = schedules.Select(Purpose).Distinct().ToArray();
        var label = string.Join(" + ", purposes);
        if (ids.Length == 1)
        {
            result = await BamlCfdReviewRunner.BindDebtAsync(result, ids[0], verifiedPath, ct);
            return [result with {
                CandidateDebtIds = verifiedPath == null ? [] : ids, AssignedDebtId = ids[0], DebtPurpose = label,
                DebtWarning = purposes.Length > 1 ? $"One Debt ID covers {label}. Confirm these purposes belong together." : null
            }];
        }

        if (result.ValidationError != null) return [result with { DebtPurpose = label, CandidateDebtIds = ids }];

        // The path identifies candidate IDs but carries no evidence of their order or purpose.
        var count = repairDebtCount ?? ids.Length;
        var separate = count > purposes.Length && schedules.Length > purposes.Length;
        var groups = schedules.GroupBy(s => separate ? $"{Purpose(s)} · {s.GetProperty("schedule_key")}" : Purpose(s)).ToArray();
        var warning = count > 1 && count != groups.Length
            ? $"Found {count} Debt IDs and {groups.Length} schedule groups. Check the PDF for missing or extra groups."
            : separate ? "Multiple Debt IDs share a levy purpose. Confirm the schedule grouping." : null;
        result = result with { DebtPurpose = label, CandidateDebtIds = ids, DebtWarning = warning };
        if (groups.Length < 2) return [result];

        var outputs = new List<BamlCfdReviewResult>();
        foreach (var group in groups)
        {
            var keys = group.Select(s => s.GetProperty("schedule_key").GetString()!).ToHashSet();
            var review = SelectRows(result.RawReview, keys);
            var rates = review["cfd_rates"]!.AsArray();
            // A PDF-wide parcel allocation cannot be attributed to one isolated rate.
            var parcel = rates.Count == 1 &&
                rates[0]!["max_tax_unit"]?.ToString().Contains("parcel", StringComparison.OrdinalIgnoreCase) == true;
            var sourceRef = review["review_context"]!["source_ref"]!.GetValue<string>();
            var output = await BamlCfdReviewRunner.NormalizeAsync(review.ToJsonString(), ct,
                sourceText, parcel || sourceText == null && rates.Count != 0 ? null : sourceRef);
            if (sourceText != null && metadataJson != null)
                output = BamlCfdReviewRunner.CheckEvidence(output, sourceText, metadataJson);
            outputs.Add(output with {
                SourceHash = result.SourceHash, ExtractionModel = result.ExtractionModel, OcrPages = result.OcrPages,
                DebtPurpose = group.Key, CandidateDebtIds = ids, DebtWarning = warning
            });
        }
        return outputs.OrderBy(o => o.ValidationError != null).ToArray();
    }

    private static JsonObject SelectRows(JsonElement original, HashSet<string> keys)
    {
        var review = JsonNode.Parse(original.GetRawText())!.AsObject();
        var context = review["review_context"]!;
        var schedules = review["cfd_schedules"]!.AsArray();
        var rates = review["cfd_rates"]!.AsArray();
        var rateKeys = rates.Where(r => keys.Contains(r!["schedule_key"]!.ToString()))
            .Select(r => r!["rate_key"]!.ToString()).ToHashSet();

        static void Keep(JsonNode? list, Func<JsonNode,bool> belongs)
        {
            if (list is not JsonArray rows) return;
            for (int i = rows.Count - 1; i >= 0; i--)
                if (rows[i] is JsonNode row && !belongs(row)) rows.RemoveAt(i);
        }

        // Exporter-generated issues use source ordinals or stable linked keys.
        Keep(context["issues"], issue => {
            var path = issue["path"]?.ToString() ?? "";
            var match = Regex.Match(path, @"^(Schedule|Rate) ([SR]?)(\d+)\b");
            if (!match.Success) return true;
            var schedule = match.Groups[1].Value == "Schedule";
            var selected = schedule ? keys : rateKeys;
            if (match.Groups[2].Length > 0) return selected.Contains(match.Groups[2].Value + match.Groups[3].Value);
            var rows = schedule ? schedules : rates;
            if (!int.TryParse(match.Groups[3].Value, out var index) || index < 1 || index > rows.Count) return true;
            var field = schedule ? "schedule_key" : "rate_key";
            var key = rows[index - 1]![field]!.ToString();
            issue["path"] = $"{match.Groups[1].Value} {key}{path[match.Length..]}";
            return selected.Contains(key);
        });
        bool Schedule(JsonNode row) => row["schedule_key"] is { } key && keys.Contains(key.ToString());
        bool Rate(JsonNode row) => row["rate_key"] is { } key && rateKeys.Contains(key.ToString());
        Keep(schedules, Schedule);
        Keep(rates, Rate);
        Keep(context["schedule_facts"], Schedule);
        Keep(context["rate_facts"], Rate);
        Keep(context["rate_pattern_facts"], Rate);
        Keep(context["index_refinement"]?["schedules"], Schedule);
        Keep(context["calculation_type_matches"], m => m["schedule_keys"] is JsonArray members &&
            members.All(k => k != null && keys.Contains(k.ToString())));
        Keep(context["evidence"], a => a["record_key"] is { } key &&
            (a["table_name"]?.ToString() == "cfd_rates" ? rateKeys : keys).Contains(key.ToString()));
        return review;
    }
}
