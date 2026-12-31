using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace MelloRoos.Web.History;

internal static class IndexRefinement
{
    private static readonly JsonSerializerOptions Json = new() { PropertyNamingPolicy = JsonNamingPolicy.SnakeCaseLower };
    private static readonly string[] Fields = [
        "escalation_type_id", "escalation_series_id", "escalation_index_year", "escalation_index_period",
        "escalation_rate", "escalation_rate_min", "escalation_rate_max", "escalation_start_date",
        "escalation_end_date", "escalation_description"
    ];

    public static string? PinCatalog(HistoryStore store)
    {
        var path = Environment.GetEnvironmentVariable("MELLOROOS_INDEX_CATALOG_PATH");
        var coverage = Environment.GetEnvironmentVariable("MELLOROOS_INDEX_PERIODS_PATH");
        if (string.IsNullOrWhiteSpace(path))
        {
            if (!string.IsNullOrWhiteSpace(coverage))
                throw HistoryError.Invalid("Configure a series catalog before providing index coverage.");
            return null;
        }
        try { return store.Put(IndexCatalog.Load(path, coverage)); }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            throw HistoryError.Invalid("Cannot read or preserve the configured index catalog. Check its private path.");
        }
    }

    public static Task<(string Value, JsonElement? Usage)> RequestAsync(IndexCatalog? catalog, BamlCfdReviewResult input, string sourceText,
        string model, string? key, CancellationToken ct)
    {
        if (input.ValidationError != null || !input.RawReview.TryGetProperty("cfd_schedules",out _))
            throw HistoryError.Invalid("Choose a validated Schedule extraction for index refinement.");
        var args = new
        {
            rma_text = sourceText,
            review_json = input.RawReview.GetRawText(),
            catalog_json = JsonSerializer.Serialize(catalog?.Series ?? [], Json),
            model
        };
        if (args.rma_text.Length + args.review_json.Length + args.catalog_json.Length > 500_000)
            throw HistoryError.Invalid("The source, initial review and catalog exceed the index request limit.");
        return WorkflowBaml.Metered("RunIndex", args, key, ct);
    }

    // The workflow checkpoints the first provider answer between Request and Apply.
    // Replaying validation never invokes a model or consults the active catalog.
    public static async Task<BamlCfdReviewResult> ApplyAsync(BamlCfdReviewResult input, string sourceText,
        string metadataJson, string raw, IndexCatalog? catalog, string? catalogObjectId, string model, CancellationToken ct)
    {
        var review = JsonNode.Parse(input.RawReview.GetRawText())!.AsObject();
        var report = JsonSerializer.Deserialize<IndexResponse>(raw, Json);
        var schedules = review["cfd_schedules"]!.AsArray().Select(s => s!.AsObject()).ToArray();
        if (input.ValidationError != null || report?.Schedules == null || report.Schedules.Length != schedules.Length ||
            report.Schedules.Any(r => r == null || string.IsNullOrWhiteSpace(r.ScheduleKey) ||
                r.Status is not ("governing_index" or "non_index" or "unresolved") || r.Evidence == null ||
                r.Evidence.Any(e => e == null) || r.Indices?.Any(i => i == null || i.Evidence == null ||
                    i.Evidence.Any(e => e == null) || i.CandidateSeriesIds == null) == true) ||
            !report.Schedules.Select(r => r.ScheduleKey).Order(StringComparer.Ordinal)
                .SequenceEqual(schedules.Select(Key).Order(StringComparer.Ordinal)))
            throw HistoryError.Invalid("Index refinement requires exactly one decision per original Schedule.");

        var context = review["review_context"]!.AsObject();
        var source = new IndexEvidence(sourceText);
        var decisions = new JsonArray();
        var justified = new HashSet<int>();
        foreach (var (index, schedule) in schedules.Index())
        {
            ct.ThrowIfCancellationRequested();
            var proposal = report.Schedules.Single(r => r.ScheduleKey == Key(schedule));
            var audit = new JsonObject { ["schedule_key"] = Key(schedule), ["status"] = proposal.Status,
                ["before"] = Escalation(schedule), ["proposal"] = JsonSerializer.SerializeToNode(proposal, Json) };
            var notes = new List<string>();
            if (proposal.Status == "governing_index")
            {
                var problem = Check(proposal, source, schedule, schedules, context);
                if (problem == null)
                {
                    if (Apply(proposal, source, catalog, schedule, context, audit, notes)) justified.Add(index + 1);
                }
                else
                {
                    audit["status"] = "unresolved";
                    notes.Add(problem);
                }
            }
            else if (proposal.Status == "non_index" && int.TryParse(schedule["escalation_type_id"]?.ToString(),out var priorKind) &&
                     IndexEvidence.IsIndex(priorKind))
            {
                audit["status"] = "unresolved";
                notes.Add("This reading disagrees with the original index classification. Review the governing clause.");
            }
            audit["notes"] = JsonSerializer.SerializeToNode(notes);
            decisions.Add(audit);
        }
        context["index_refinement"] = new JsonObject
        {
            ["catalog"] = catalogObjectId,
            ["schedules"] = decisions
        };

        var result = await ExportAsync(review, sourceText, ct);
        var linked = JsonNode.Parse(result.RawReview.GetRawText())!.AsObject();
        var exported = JsonNode.Parse(result.ReviewContext.GetRawText())!.AsObject();
        var final = linked["cfd_schedules"]!.AsArray();
        foreach (var (index, audit) in decisions.Index())
        {
            var after = Escalation(final[index]!.AsObject());
            audit!["after"] = after;
            if (schedules[index]["escalation_index_period"] != null && after["escalation_index_period"] == null)
                audit["notes"]!.AsArray().Add("The exporter withheld the observation. Check the cited period and timing.");
        }
        // A justified blank has no outstanding question. In particular, never ask
        // the reviewer to invent a month for a latest-available provision.
        var issues = exported["issues"]!.AsArray();
        for (var i = issues.Count - 1; i >= 0; --i)
            if (issues[i]?["kind"]?.ToString() == "index_period_review" &&
                justified.Any(n => issues[i]?["path"]?.ToString() == $"Schedule {n}.escalation_index_period"))
                issues.RemoveAt(i);
        exported["index_refinement"] = context["index_refinement"]!.DeepClone();
        linked["review_context"]!["index_refinement"] = context["index_refinement"]!.DeepClone();
        result = result with
        {
            RawReview = JsonSerializer.SerializeToElement(linked),
            ReviewContext = JsonSerializer.SerializeToElement(exported),
            VerifiedDebtId = input.VerifiedDebtId, VerifiedSourcePath = input.VerifiedSourcePath,
            SourceHash = input.SourceHash, ExtractionModel = model
        };
        return BamlCfdReviewRunner.CheckEvidence(result, sourceText, metadataJson);
    }

    private static async Task<BamlCfdReviewResult> ExportAsync(JsonObject review, string text, CancellationToken ct)
    {
        var scratch = Directory.CreateTempSubdirectory("mr-index-review-");
        try
        {
            var path = Path.Combine(scratch.FullName,"review.json");
            await File.WriteAllTextAsync(path,review.ToJsonString(),ct);
            await File.WriteAllTextAsync(Path.Combine(scratch.FullName,"source.txt"),text,ct);
            var source = review["review_context"]!["source_ref"]!.GetValue<string>();
            var result = await BamlCfdReviewRunner.NormalizeAtAsync(path,scratch.FullName,source,ct);
            if (result.ValidationError != null) throw HistoryError.Invalid(result.ValidationError);
            return result;
        }
        finally { scratch.Delete(true); }
    }

    private static string Key(JsonObject schedule) => schedule["schedule_key"]!.GetValue<string>();

    private static JsonObject Escalation(JsonObject schedule) =>
        new(Fields.Select(k => KeyValuePair.Create(k, schedule[k]?.DeepClone())));

    private static JsonObject? Facts(JsonObject context, string key) =>
        context["schedule_facts"]?.AsArray().FirstOrDefault(f => f?["schedule_key"]?.ToString() == key)?.AsObject();

    private static string? Check(IndexRule proposal, IndexEvidence source, JsonObject row, JsonObject[] schedules,
        JsonObject context)
    {
        if (proposal.Evidence.Any(e => source.Verbatim(e) == null) ||
            proposal.Indices?.Any(i => i.Evidence.Any(e => source.Verbatim(e) == null)) == true)
            return "A quotation is missing from its cited page. Compare the prepared text to the PDF.";
        var facts = Facts(context,Key(row));
        if (facts?["escalation_exception"]?.ToString() == "staged" || facts?["complex_escalation"]?.GetValue<bool>() == true)
            return "Check staged or complex rules before replacing the existing classification.";
        if (schedules.Length > 1)
        {
            // Never transfer a correctly quoted rule to another Area merely
            // because the model supplied that Schedule's generated key.
            var area = row["cfd_area"]?.ToString();
            var quoted = IndexEvidence.Quote(proposal.Evidence,"escalation_type_id");
            var distinctArea = !string.IsNullOrWhiteSpace(area) &&
                schedules.Count(s => string.Equals(s["cfd_area"]?.ToString(),area,StringComparison.OrdinalIgnoreCase)) == 1 &&
                IndexEvidence.ContainsLabel(quoted, area);
            var original = context["evidence"]!.AsArray().Where(e => e?["table_name"]?.ToString() == "cfd_schedules" &&
                    e["field_name"]?.ToString() == "escalation_type_id" && e["record_key"]?.ToString() == Key(row))
                .Any(e => proposal.Evidence.Any(p => p.FieldName == "escalation_type_id" &&
                    p.Page == e!["page"]?.GetValue<int>() && p.Quote == e["quote"]?.ToString()));
            if (!distinctArea && !original)
                return "Confirm which Schedule the provision governs. The cited clause does not identify it uniquely.";
        }
        return IndexEvidence.MethodProblem(proposal);
    }

    private static bool Apply(IndexRule p, IndexEvidence source, IndexCatalog? catalog, JsonObject row, JsonObject context,
        JsonObject audit, List<string> notes)
    {
        var key = Key(row);
        var indices = p.Indices!;
        var kind = p.EscalationTypeId;
        foreach (var field in Fields) row[field] = null;
        row["escalation_type_id"] = kind;
        if (p.EscalationDescription is { Length: > 0 and <= 200 } shortText &&
            shortText.IndexOfAny(['{','}','[',']','\n']) < 0)
            row["escalation_description"] = shortText;
        else if (p.EscalationDescription != null) notes.Add("Keep the formula description brief. See the separate supporting detail.");
        if (Facts(context,key) is JsonObject facts)
        {
            facts.Remove("no_escalation_basis");
            facts.Remove("no_escalation_reason");
        }

        var evidence = context["evidence"]!.AsArray();
        for (var i = evidence.Count-1; i >= 0; --i)
            if (evidence[i]?["record_key"]?.ToString() == key && evidence[i]?["table_name"]?.ToString() == "cfd_schedules" &&
                Fields.Contains(evidence[i]?["field_name"]?.ToString()))
                evidence.RemoveAt(i);
        void Add(IndexCitation citation, string field)
        {
            evidence.Add(new JsonObject {["record_key"]=key,["table_name"]="cfd_schedules",
                ["field_name"]=field,["page"]=citation.Page,["quote"]=source.Verbatim(citation)});
        }
        foreach (var citation in p.Evidence)
            if (citation.FieldName is "escalation_type_id" or "escalation_rate" or "escalation_rate_min" or
                "escalation_rate_max" or "escalation_start_date" or "escalation_end_date" or "scope")
                Add(citation, citation.FieldName);

        void Percent(string field, string? value, bool applies)
        {
            if (!applies && value == null) return;
            if (applies && value != null && IndexEvidence.SupportsPercent(IndexEvidence.Quote(p.Evidence,field), value, single:true) &&
                IndexEvidence.SupportsPercent(IndexEvidence.Quote(p.Evidence,"escalation_type_id"), value))
                row[field] = value;
            else notes.Add($"Check {field} against the cited percentage and its role.");
        }
        Percent("escalation_rate",p.EscalationRate,kind == 14);
        Percent("escalation_rate_min",p.EscalationRateMin,kind is 11 or 13 or 31 or 33);
        Percent("escalation_rate_max",p.EscalationRateMax,kind is 12 or 13 or 32 or 33);
        if (row["escalation_rate_min"] != null && row["escalation_rate_max"] != null &&
            decimal.Parse(p.EscalationRateMin!,CultureInfo.InvariantCulture) > decimal.Parse(p.EscalationRateMax!,CultureInfo.InvariantCulture))
        {
            row["escalation_rate_min"] = row["escalation_rate_max"] = null;
            notes.Add("The proposed floor exceeds the cap. Verify both bounds.");
        }

        void Date(string field,string? value,bool start)
        {
            if (value == null) return;
            if (IndexEvidence.SupportsDate(IndexEvidence.Quote(p.Evidence,field), value, start)) row[field] = value;
            else notes.Add($"Check the effective date and the cited trigger for {field}.");
        }
        Date("escalation_start_date",p.EscalationStartDate,true);
        Date("escalation_end_date",p.EscalationEndDate,false);
        if (row["escalation_start_date"] != null && row["escalation_end_date"] != null &&
            string.CompareOrdinal(p.EscalationStartDate,p.EscalationEndDate) > 0)
        {
            row["escalation_start_date"] = row["escalation_end_date"] = null;
            notes.Add("The proposed adjustment period ends before it starts.");
        }

        var periods = indices.Select(IndexEvidence.ObservationPeriod).Distinct().ToArray();
        var years = indices.Select(item => item.ReferenceYear).Distinct().ToArray();
        var available = indices.All(item => IndexEvidence.AvailabilityRule(IndexEvidence.Quote(item.Evidence,"period")));
        var sharedPeriod = periods.Length == 1 && IndexCatalog.ValidPeriod(periods[0]);
        if (sharedPeriod)
        {
            row["escalation_index_period"] = periods[0];
            if (indices.Any(item => item.Period != periods[0]))
                notes.Add($"The direct observation citation establishes {periods[0]}. The proposed month was not used.");
            if (years.Length == 1 && indices.All(IndexEvidence.SupportsYear))
                row["escalation_index_year"] = years[0];
            else if (years.Any(y => y != null)) notes.Add("Check the fixed reference year separately from the increase date.");
        }
        foreach (var item in indices)
            foreach (var anchor in item.Evidence)
                Add(anchor, anchor.FieldName switch {
                    "period" when sharedPeriod => "escalation_index_period",
                    "reference_year" => "escalation_index_year",
                    "definition" => "escalation_series_id",
                    _ => "index_observation"
                });

        var matches = indices.Select(i => catalog == null ? [] :
            IndexEvidence.Matching(catalog,i).Select(s => s.SeriesId).ToArray()).ToArray();
        audit["matches"] = JsonSerializer.SerializeToNode(matches);
        if (indices.Length == 1)
        {
            var first = indices[0];
            if (catalog == null) notes.Add("Series IDs require a validated catalog. The source rule remains available.");
            else if (matches[0].Length != 1 || first.CandidateSeriesIds.Length != 1 ||
                first.CandidateSeriesIds[0] != matches[0][0])
                notes.Add("Check the original series wording. No unique supported catalog match was established.");
            else
            {
                var series = catalog.Series.Single(s => s.SeriesId == matches[0][0]);
                var period = row["escalation_index_period"]?.ToString();
                if (catalog.Supports(series,period,row["escalation_index_year"]?.GetValue<int>()))
                    row["escalation_series_id"] = series.SeriesId;
                else notes.Add($"Check {series.SeriesId} against {period}. The catalog frequency or available periods disagree with the cited observation.");
            }
        }
        return available || periods.Length > 1 && periods.All(IndexCatalog.ValidPeriod);
    }
}
