using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace MelloRoos.Web.History;

// A source quote can remain verbatim after someone changes the amount it
// supposedly supports. Record the assignments actually rechecked separately.
internal sealed record ReviewRecheck(string Status,string[] ChangedSchedules,string[] AffectedRates,
    int Supported,int Concerns,string[] Limitations);

internal sealed partial class HistoryApi
{
    private static Dictionary<string,JsonElement> RowsByKey(JsonElement review,string table,string key)
    {
        var rows=new Dictionary<string,JsonElement>(StringComparer.OrdinalIgnoreCase);
        if (review.TryGetProperty(table,out var list) && list.ValueKind==JsonValueKind.Array)
            foreach (var row in list.EnumerateArray())
                if (row.ValueKind==JsonValueKind.Object && row.TryGetProperty(key,out var id) &&
                    id.ValueKind==JsonValueKind.String && id.GetString() is string value) rows[value]=row;
        return rows;
    }

    private static (HashSet<string> Schedules,HashSet<string> Rates) Affected(JsonElement before,JsonElement after)
    {
        static HashSet<string> Changed(Dictionary<string,JsonElement> a,Dictionary<string,JsonElement> b)
        {
            var changed=new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (var id in a.Keys.Union(b.Keys))
            {
                if (!a.TryGetValue(id,out var first) || !b.TryGetValue(id,out var second))
                {
                    changed.Add(id);
                    continue;
                }
                // Generated IDs and object key order are not corrections.
                var l=JsonNode.Parse(first.GetRawText())!.AsObject();
                var r=JsonNode.Parse(second.GetRawText())!.AsObject();
                foreach (var key in new[]{"cfd_schedule_id","cfd_rate_id","class_id"})
                {
                    l.Remove(key);
                    r.Remove(key);
                }
                if (!JsonNode.DeepEquals(l,r)) changed.Add(id);
            }
            return changed;
        }
        var schedules=Changed(RowsByKey(before,"cfd_schedules","schedule_key"),RowsByKey(after,"cfd_schedules","schedule_key"));
        var prior=RowsByKey(before,"cfd_rates","rate_key");
        var next=RowsByKey(after,"cfd_rates","rate_key");
        var rates=Changed(prior,next);
        foreach (var (id,row) in prior.Concat(next))
            if (row.TryGetProperty("schedule_key",out var key) && key.ValueKind==JsonValueKind.String &&
                key.GetString() is string schedule && schedules.Contains(schedule)) rates.Add(id);
        return (schedules,rates);
    }

    private ReviewRecheck RecheckEdit(DocumentRun run,JsonElement before,BamlCfdReviewResult result,string? text,bool flagged)
    {
        var (schedules,rates)=Affected(before,result.RawReview);
        ReviewRecheck Unverified(string reason)=>new("Unverified",[..schedules],[..rates],0,0,[reason]);
        if (text==null) return Unverified("Prepared text unavailable. Verify the changed facts against the PDF.");
        if (flagged) return Unverified("Prepared text flagged. Inspect the original PDF.");
        try
        {
            var inventory=run.Candidates.FirstOrDefault(c=>c.Kind=="assessment" && c.Inputs.Length==0 &&
                c.Snapshot==run.Snapshot?.Id);
            var checks=new ComparisonAssessment(text,inventory==null ? null : store.Read(inventory.Raw))
                .Assess(result.RawReview);
            var concerns=checks.MaterialConcerns+result.QuoteMismatchCount+result.InvalidEvidencePageCount;
            var supported=checks.Facts.Count(f=>f.Status=="supported");
            string status=concerns>0 ? "Check source" : checks.Score==null ? "Unverified" : "Rechecked";
            return new(status,[..schedules],[..rates],supported,concerns,checks.Gaps);
        }
        catch (Exception e) when (MissingAssessmentData(e))
        {
            return Unverified("Independent checks unavailable. Verify changed facts against the PDF.");
        }
    }

    private bool VerifiedCorrection(DocumentRun run,Finding finding,VersionRef version)
    {
        if (run.Pdf==null) return false;
        store.Verify(run.Pdf);
        var prior=store.Read<BamlCfdReviewResult>(run.Revision(finding.Revision).Content);
        var corrected=store.Read<BamlCfdReviewResult>(version.Content);
        if (corrected.ValidationError!=null) return false;
        var (schedules,rates)=Affected(prior.RawReview,corrected.RawReview);
        var keys=Regex.Matches(finding.Scope,@"\b[SR]\d+\b",RegexOptions.IgnoreCase);
        return keys.Count==0 ? schedules.Count+rates.Count>0 :
            keys.All(m=>schedules.Contains(m.Value) || rates.Contains(m.Value));
    }
}
