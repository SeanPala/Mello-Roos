using System.Globalization;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace MelloRoos.Web.History;

// Compare the two validated review tables locally. Generated keys link rows
// within one answer, but have no meaning across independent readings.
internal static class WorkflowAgreement
{
    internal static bool Disagree(IEnumerable<JsonElement> reviews)
    {
        string[]? first = null;
        int count = 0;
        bool different = false;
        foreach (var review in reviews)
        {
            // Validate every answer even after finding a difference. An
            // unreadable third input must not authorize a reconciliation.
            var groups = Groups(review);
            first ??= groups;
            different |= !first.SequenceEqual(groups);
            count++;
        }
        if (count < 2) throw new InvalidDataException("Comparison requires at least two complete answers.");
        return different;
    }

    private static JsonElement.ArrayEnumerator Rows(JsonElement review, string table)
    {
        if (review.ValueKind != JsonValueKind.Object || !review.TryGetProperty(table, out var rows)
            || rows.ValueKind != JsonValueKind.Array || rows.GetArrayLength() == 0)
            throw new InvalidDataException("A comparison input lacks complete Schedule and Rate tables.");
        return rows.EnumerateArray();
    }

    private static string Key(JsonElement row, string field)
    {
        if (row.ValueKind != JsonValueKind.Object || !row.TryGetProperty(field, out var key)
            || key.ValueKind != JsonValueKind.String || string.IsNullOrWhiteSpace(key.GetString()))
            throw new InvalidDataException("A comparison input lacks a row key.");
        return key.GetString()!;
    }

    private static string[] Groups(JsonElement review)
    {
        var groups = new Dictionary<string, (SortedDictionary<string,string> Fields, List<string> Rates)>();
        foreach (var schedule in Rows(review, "cfd_schedules"))
        {
            var key = Key(schedule, "schedule_key");
            var fields = Fields(schedule);
            fields.TryAdd("rate_type_id", "0");
            if (!groups.TryAdd(key, (fields, [])))
                throw new InvalidDataException("A comparison input has duplicate Schedule keys.");
        }
        var rateKeys = new HashSet<string>();
        foreach (var rate in Rows(review, "cfd_rates"))
        {
            if (!rateKeys.Add(Key(rate, "rate_key")) || !groups.TryGetValue(Key(rate, "schedule_key"), out var group))
                throw new InvalidDataException("A comparison input has duplicate or unlinked Rates.");
            var fields = Fields(rate);
            // Defaults applied by export_cfd_rate_review.py to validated rates.
            fields.TryAdd("max_tax_qty", "1");
            fields.TryAdd("nost_type_id", "1");
            if (group.Fields.TryGetValue("initial_roll_year", out var year))
                fields.TryAdd("initial_roll_year", year);
            group.Rates.Add(JsonSerializer.Serialize(fields));
        }
        // Sort, never deduplicate. Comparing whole groups detects a Rate
        // assigned to the wrong Schedule even if the list of prices matches.
        return groups.Values.Select(g => JsonSerializer.Serialize(new {
            g.Fields, Rates = g.Rates.Order(StringComparer.Ordinal)
        })).Order(StringComparer.Ordinal).ToArray();
    }

    private static SortedDictionary<string,string> Fields(JsonElement row)
    {
        var fields = new SortedDictionary<string,string>(StringComparer.Ordinal);
        foreach (var property in row.EnumerateObject())
        {
            var field = property.Name;
            var value = property.Value;
            if (field is "schedule_key" or "rate_key" or "cfd_rate_id" or "cfd_schedule_id" or "class_id"
                or "display_order" or "debt_id" or "is_verified" or "row_version" or "created_by" or "created_date"
                or "modified_by" or "modified_date" or "verified_by" or "verified_date" or "evidence" or "issues"
                || value.ValueKind == JsonValueKind.Null) continue;
            if (value.ValueKind is JsonValueKind.Object or JsonValueKind.Array)
                throw new InvalidDataException("A comparison input has an invalid row value.");
            var text = Regex.Replace(value.ToString().Trim().ToLowerInvariant(), @"\s+", " ");
            if (text.Length == 0) continue;
            if (field == "class_name" && text.StartsWith("class ", StringComparison.Ordinal)) text = text[6..];
            if (field == "max_tax_unit" && text.StartsWith("per ", StringComparison.Ordinal)) text = text[4..];
            if (field == "cfd_area" && text is "district-wide" or "district wide") text = "districtwide";
            if (field == "max_sqft" && text == "2147483647") text = "unlimited";
            if (field is "max_tax_rate" or "max_tax_qty" or "escalation_rate" or "escalation_rate_min" or "escalation_rate_max")
            {
                if (field == "max_tax_qty") text = Regex.Replace(text, @" (acre|unit|lot|parcel)s?$", "");
                if (field == "max_tax_rate" && text.StartsWith('$')) text = text[1..];
                bool percent = field.StartsWith("escalation_", StringComparison.Ordinal) && text.EndsWith('%');
                if (percent) text = text[..^1];
                // AllowThousands on its own also accepts "12,34" as 1234.
                if ((text.Contains(',') && !Regex.IsMatch(text, @"^[+-]?\d{1,3}(,\d{3})+(\.\d+)?$"))
                    || !decimal.TryParse(text, NumberStyles.Float | NumberStyles.AllowThousands,
                    CultureInfo.InvariantCulture, out var number))
                    throw new InvalidDataException("A comparison input has an invalid amount.");
                text = (percent ? number / 100m : number).ToString("G29", CultureInfo.InvariantCulture);
            }
            if (!fields.TryAdd(field, text))
                throw new InvalidDataException("A comparison input repeats a field.");
        }
        return fields;
    }
}
