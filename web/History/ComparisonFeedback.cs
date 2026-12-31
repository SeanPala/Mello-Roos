using System.Text.Json;
using static MelloRoos.Web.History.HistoryStore;

namespace MelloRoos.Web.History;

internal sealed record FeedbackRules(string? Version,string Mode,string[] Fields,string Agent,string? Model);
internal sealed record FeedbackChange(string Field,string Scope,string Family,string? From,string? To,
    string? Citation,int? Page);
internal sealed record AssistedCheck(string Run,string Revision,string Document,string Scope,string Field,
    string? Actual,string? Expected,string Outcome,string Reason,int? Page,string? Citation,string[] Affected);
internal sealed record FeedbackReview(string Id,string Batch,string Comparison,string Source,string Previous,
    string Revision,DateTimeOffset At,string By,FeedbackRules Rules,FeedbackChange[] Changes,
    string[] Targets,string? Assisted = null);
internal sealed record AssistedGap(string Run,string? Document,string Reason);
internal sealed record AssistedReport(DateTimeOffset At,string By,string Version,AssistedCheck[] Checks,
    AssistedGap[]? Gaps = null);

internal sealed partial class HistoryApi
{
    private static readonly string[] FeedbackFields = ["Escalation","Rate","Applicability"];
    private static FeedbackRules Settings(HistorySession s,string batch) =>
        s.Find<FeedbackRules>("feedback-rules",batch) ?? new(null,"Suggest",FeedbackFields,"inventory",null);

    private void MapFeedback(RouteGroupBuilder group)
    {
        group.MapGet("/batches/{id}/feedback",(string id,HttpContext ctx)=>store.Use(Account(ctx),s=>{
            var runs=s.List(id);
            if (runs.Count==0) throw HistoryError.Missing();
            return new {
                rules=Settings(s,id),reviews=s.All<FeedbackReview>("feedback/"+id),
                frozen=runs.Count(r=>s.Find<string>("feedback-source",r.Id)!=null),
                models=runs.SelectMany(r=>r.Candidates.Where(c=>c.Kind=="assessment").Select(c=>c.Model)).Distinct().ToArray()
            };
        }));
        group.MapPost("/batches/{id}/feedback",(string id,FeedbackRules rules,HttpContext ctx)=>{
            var account=Account(ctx);
            if (rules.Mode is not ("Off" or "Suggest" or "Automatic") ||
                rules.Fields is not {Length:>0 and <=3} || rules.Fields.Distinct().Count()!=rules.Fields.Length ||
                rules.Fields.Any(f=>!FeedbackFields.Contains(f)) ||
                rules.Agent is not ("inventory" or "passages") || rules.Model?.Length>200)
                throw HistoryError.Invalid("Choose feedback mode, fields and a compatible local recheck.");
            return store.Use(account,s=>{
                var runs=s.List(id);
                if (runs.Count==0) throw HistoryError.Missing();
                if (rules.Model!=null && (rules.Agent=="passages" ||
                    !runs.Any(r=>r.Candidates.Any(c=>c.Kind=="assessment" && c.Model==rules.Model))))
                    throw HistoryError.Invalid("Choose a saved assessment model in this batch.");
                var previous=Settings(s,id);
                if (previous.Version!=rules.Version)
                    throw HistoryError.Conflict("Batch feedback settings changed. Reload before editing.");
                var updated=rules with {Version=NewId()};
                s.Set("feedback-rules",id,updated);
                s.Set("feedback-audit/"+id,updated.Version!,new { previous,updated,account,at=DateTimeOffset.UtcNow });
                return updated;
            },true);
        });
        group.MapPost("/batches/{id}/feedback/{revision}/recheck",(string id,string revision,HttpContext ctx)=>{
            var account=Account(ctx);
            var trigger=store.Use(account,s=>{
                if (Settings(s,id).Mode=="Off") throw HistoryError.Invalid("Feedback is off for this batch.");
                return s.Find<FeedbackReview>("feedback/"+id,revision) ?? throw HistoryError.Missing();
            });
            return Recheck(account,trigger);
        });
        group.MapGet("/batches/{id}/feedback/{revision}",(string id,string revision,HttpContext ctx)=>{
            var trigger=store.Use(Account(ctx),s=>s.Find<FeedbackReview>("feedback/"+id,revision)) ?? throw HistoryError.Missing();
            return store.Read<AssistedReport>(trigger.Assisted ?? throw HistoryError.Missing());
        });
    }

    private static string? Choice(JsonElement row,string field) =>
        row.ValueKind==JsonValueKind.Object && row.TryGetProperty(field,out var v) && v.ValueKind!=JsonValueKind.Null
            ? v.ToString() : null;
    private static string Mechanism(JsonElement schedule)
    {
        var type=Choice(schedule,"escalation_type_id");
        return int.TryParse(type,out var n) && n>=10 ? "Index" : type ?? "unknown";
    }
    private static (int? Page,string? Quote) Citation(JsonElement review,string scope,string field)
    {
        if (!review.TryGetProperty("review_context",out var context) ||
            !context.TryGetProperty("evidence",out var anchors)) return (null,null);
        var best=anchors.EnumerateArray().Where(a=>Choice(a,"record_key")==scope &&
            (Choice(a,"field_name")==field || field.StartsWith("escalation_") &&
                Choice(a,"field_name")=="escalation_type_id"))
            .OrderByDescending(a=>Choice(a,"field_name")==field).FirstOrDefault();
        return (int.TryParse(Choice(best,"page"),out var p) ? p : null,Choice(best,"quote"));
    }

    // Called only after an actual review revision commits. The saved output and
    // before/after IDs are immutable, even if another editor has advanced head.
    private void OnComparisonFeedback(string account,DocumentRun prior,DocumentRun updated,string before,string after)
    {
        try
        {
            var batch=updated.Batch;
            var (settings,frozen,existing)=store.Use(account,s=>(Settings(s,batch),
                s.Find<string>("feedback-source",updated.Id),s.Find<FeedbackReview>("feedback/"+batch,after)));
            if (frozen==null || settings.Mode=="Off" || existing!=null) return;
            var old=store.Read<BamlCfdReviewResult>(prior.Revision(before).Content).RawReview;
            var current=store.Read<BamlCfdReviewResult>(updated.Revision(after).Content).RawReview;
            var cues=Changes(old,current,settings.Fields).ToArray();
            if (cues.Length==0) return;
            var targets=store.Use(account,s=>s.Find<string[]>("feedback-members/"+frozen,batch))?
                .Where(id=>id!=updated.Id).ToArray() ??
                ReadComparison(account,frozen).Documents.Where(doc=>doc.Pdf!=updated.Pdf)
                    .SelectMany(doc=>doc.Outputs.Where(o=>o.Run!=null && o.Batch==batch &&
                        o.Status=="complete" && o.Estimate!=null).Select(o=>o.Run!)).Distinct().ToArray();
            if (targets.Length==0) return;
            var trigger=new FeedbackReview(after,batch,frozen,updated.Id,before,after,
                DateTimeOffset.UtcNow,account,settings,cues,targets);
            store.Use(account,s=>{
                s.Set("feedback/"+batch,after,trigger);
                return true;
            },true);
            if (settings.Mode=="Automatic") Recheck(account,trigger);
        }
        catch (Exception e) when (MissingAssessmentData(e) || e is Microsoft.Data.Sqlite.SqliteException)
        {
            // An ancillary recheck failure must not falsely report that the
            // already committed review failed. Pending triggers stay retryable.
            System.Diagnostics.Trace.TraceWarning("Comparison recheck deferred ({0})",e.GetType().Name);
        }
    }

    private static IEnumerable<FeedbackChange> Changes(JsonElement old,JsonElement current,string[] fields)
    {
        foreach (var (table,id) in new[] {("cfd_schedules","schedule_key"),("cfd_rates","rate_key")})
        {
            if (!current.TryGetProperty(table,out var rows) || !old.TryGetProperty(table,out var previous)) continue;
            var original=previous.EnumerateArray().ToDictionary(r=>Choice(r,id)??"");
            foreach (var row in rows.EnumerateArray())
            {
                if (Choice(row,id) is not string key || !original.TryGetValue(key,out var prior)) continue;
                foreach (var field in row.EnumerateObject().Concat(prior.EnumerateObject()).Select(p=>p.Name).Distinct())
                {
                    string? type=field.StartsWith("escalation_") ? "Escalation" :
                        field is "max_tax_rate" or "max_tax_unit" or "max_tax_qty" or "max_tax_text" ? "Rate" :
                        field is "class_name" or "land_use" or "min_sqft" or "max_sqft" ? "Applicability" : null;
                    if (type==null || !fields.Contains(type) || Choice(prior,field)==Choice(row,field)) continue;
                    var (page,quote)=Citation(current,key,field);
                    var family=table=="cfd_schedules" ? Mechanism(prior) :
                        Choice(prior,"max_tax_unit")?.Trim().ToLowerInvariant() ?? "unknown";
                    yield return new FeedbackChange(field,key,family,Choice(prior,field),Choice(row,field),quote,page);
                }
            }
        }
    }

    private AssistedReport Recheck(string account,FeedbackReview trigger)
    {
        if (trigger.Assisted!=null) return store.Read<AssistedReport>(trigger.Assisted);
        var checks=new List<AssistedCheck>();
        var gaps=new List<AssistedGap>();
        foreach (var id in trigger.Targets)
        {
            try
            {
                var run=store.Get(account,id);
                if (run.Head==null || run.Snapshot==null || run.Batch!=trigger.Batch)
                {
                    gaps.Add(new(id,run.Input.Name,"No saved review with prepared text."));
                    continue;
                }
                var inventory=trigger.Rules.Agent=="passages" ? null : run.Candidates.FirstOrDefault(c=>
                    c.Kind=="assessment" && c.Inputs.Length==0 && c.Snapshot==run.Snapshot.Id &&
                    (trigger.Rules.Model==null || c.Model==trigger.Rules.Model));
                if (trigger.Rules.Model!=null && inventory==null)
                {
                    gaps.Add(new(id,run.Input.Name,"Selected inventory model unavailable for this document."));
                    continue;
                }
                var flag=store.Use(account,s=>s.Find<SourceFlag>("flag",run.Snapshot.Id));
                var reading=new ComparisonAssessment(store.Read(run.Snapshot.Text),inventory==null ? null : store.Read(inventory.Raw),
                    flag==null ? null : "Prepared text was reported defective.");
                var review=store.Read<BamlCfdReviewResult>(run.Revision(run.Head).Content);
                var estimate=reading.Assess(review.RawReview);
                var scoped=RelatedChecks(run,review.RawReview,estimate,trigger.Changes,
                    flag==null && review.ValidationError==null).ToArray();
                if (scoped.Length==0)
                    gaps.Add(new(id,run.Input.Name,"No comparable provision identified."));
                else if (estimate.Gaps.Length!=0 || review.ValidationError!=null)
                    gaps.Add(new(id,run.Input.Name,review.ValidationError??string.Join(" ",estimate.Gaps)));
                checks.AddRange(scoped);
            }
            catch (Exception e) when (MissingAssessmentData(e))
            {
                gaps.Add(new(id,null,"Source or review unavailable. Inspect this run separately."));
            }
        }
        var report=new AssistedReport(DateTimeOffset.UtcNow,account,ComparisonAssessment.Version,checks.ToArray(),gaps.ToArray());
        var content=store.Put(report);
        var saved=store.Use(account,s=>{
            var key="feedback/"+trigger.Batch;
            var current=s.Find<FeedbackReview>(key,trigger.Id) ?? throw HistoryError.Missing();
            if (current.Assisted!=null) return current.Assisted;
            s.Set(key,trigger.Id,current with { Assisted=content });
            return content;
        },true);
        return saved==content ? report : store.Read<AssistedReport>(saved);
    }

    private static IEnumerable<AssistedCheck> RelatedChecks(DocumentRun run,JsonElement review,
        EvidenceEstimate estimate,FeedbackChange[] changes,bool usable)
    {
        var rates=review.GetProperty("cfd_rates").EnumerateArray().ToArray();
        foreach (var change in changes.DistinctBy(c=>(c.Field,c.Family)))
        {
            if (change.Family=="unknown") continue;
            var schedule=change.Field.StartsWith("escalation_");
            foreach (var row in review.GetProperty(schedule ? "cfd_schedules" : "cfd_rates").EnumerateArray())
            {
                var mechanism=schedule ? Mechanism(row) : Choice(row,"max_tax_unit")?.Trim().ToLowerInvariant();
                if (mechanism!=change.Family || Choice(row,schedule ? "schedule_key" : "rate_key") is not string key) continue;
                var affected=schedule ? rates.Where(r=>Choice(r,"schedule_key")==key)
                    .Select(r=>Choice(r,"rate_key")??"").ToArray() : [key];
                var facts=estimate.Facts.Where(f=>f.Field==change.Field && f.Affected.Length!=0 &&
                    f.Affected.SequenceEqual(affected)).ToArray();
                var fact=usable && facts.Length==1 ? facts[0] : null;
                var (page,quote)=Citation(review,key,change.Field);
                yield return new(run.Id,run.Head!,run.Input.Name,key,change.Field,Choice(row,change.Field),
                    fact?.Expected,fact?.Status??"unresolved",
                    fact?.Reason??"Inspect this RMA's own provision and exceptions. No reliable automatic value is available.",
                    fact?.Page??page,fact?.Quote??quote,affected);
            }
        }
    }
}
