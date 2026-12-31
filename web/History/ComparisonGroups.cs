using System.Text.Json;
using static MelloRoos.Web.History.HistoryStore;

namespace MelloRoos.Web.History;

internal sealed record GroupMember(string Run,string Revision,string Schedule,string? Rate,int Count);
internal sealed record GroupAction(Guid RequestId,string Action,string? Group,string? Note,GroupMember[] Members);
internal sealed record GroupDecision(string Id,GroupMember Target,string Action,string? Group,string? Note,
    DateTimeOffset At,string By);
internal sealed record GroupChange(string Run,bool Saved,string? Error);
internal sealed record GroupReceipt(string Fingerprint,GroupChange[] Changes);

internal sealed partial class HistoryApi
{
    private void MapGroupReview(RouteGroupBuilder group)
    {
        group.MapGet("/groups",(HttpContext ctx,string? batch,DateTimeOffset? start,
            DateTimeOffset? end,bool? original)=>GroupedReviews(Account(ctx),batch,start,end,original==true));
        group.MapPost("/groups/actions",(GroupAction input,HttpContext ctx)=>RecordGroupAction(Account(ctx),input));
    }

    // Membership corrections are separate from edits to extracted values and
    // from both the escalation-verdict and comparison-check populations.
    private object GroupedReviews(string account,string? batch,DateTimeOffset? start,DateTimeOffset? end,bool original)
    {
        var list = store.Use(account,s=>{
            var runs = s.List(batch)
                .Where(r=>(start==null || r.Created>=start) && (end==null || r.Created<end))
                .DistinctBy(r=>r.Pdf ?? "unknown/"+r.Id);
            return runs.Select(run=>{
                var version = original ? run.Versions.FirstOrDefault() : run.Versions.LastOrDefault();
                var actions = version == null ? [] : s.All<GroupDecision>("group/"+run.Id+"/"+version.Id);
                return (run,version,actions);
            }).ToArray();
        });
        var entries = new List<object>();
        foreach (var (run,version,actions) in list)
        {
            JsonElement? review = null;
            string? error = null;
            if (version == null) error = run.Error ?? $"No saved review. Run status is {run.Status}.";
            else
            {
                try
                {
                    var data = store.Read<BamlCfdReviewResult>(version.Content);
                    if (data.ValidationError != null) error = "Repair this draft in individual review.";
                    else if (!data.RawReview.TryGetProperty("cfd_schedules",out _)) error = "Earlier schema is read-only.";
                    else if (original && run.Import != null) error = "Original automatic answer unavailable.";
                    else review = data.RawReview;
                }
                catch (Exception e) when (MissingAssessmentData(e))
                { error="Saved output is unavailable. Check history storage."; }
            }
            entries.Add(new { run.Id,run.Batch,run.Input,run.Created,run.Head,run.Pdf,
                revision=version?.Id,review,error,actions });
        }
        return entries;
    }

    private GroupChange[] RecordGroupAction(string account,GroupAction input)
    {
        if (input.RequestId==Guid.Empty || input.Members is not { Length:>0 and <=10000 } ||
            input.Note?.Length>3000 || input.Group?.Length>100 ||
            input.Action is not ("flag" or "checked" or "add" or "remove" or "move" or "restore") ||
            input.Action is "move" or "add" && string.IsNullOrWhiteSpace(input.Group))
            throw HistoryError.Invalid("Choose a scoped decision and any required group name.");
        if (input.Members.Any(m=>m==null || string.IsNullOrWhiteSpace(m.Schedule) ||
            string.IsNullOrWhiteSpace(m.Run) || string.IsNullOrWhiteSpace(m.Revision) || m.Count<0))
            throw HistoryError.Invalid("A scoped decision requires a saved revision and a Schedule.");
        var id = input.RequestId.ToString("N");
        string fingerprint = Hash(Encode(input));
        return store.Use(account,s=>{
            if (s.Find<GroupReceipt>("group-receipt",id) is { } prior)
            {
                if (prior.Fingerprint!=fingerprint) throw HistoryError.Conflict("This group action was already submitted.");
                return prior.Changes;
            }
            var changes = new List<GroupChange>();
            foreach (var document in input.Members.GroupBy(m=>m.Run))
            {
                var run = s.Get(document.Key);
                if (run.Head==null || document.Any(m=>m.Revision!=run.Head))
                {
                    changes.Add(new(run.Id,false,"Changed since selection. Reopen the latest review."));
                    continue;
                }
                var review = store.Read<BamlCfdReviewResult>(run.Revision(run.Head).Content);
                var raw = review.RawReview;
                if (review.ValidationError!=null || !raw.TryGetProperty("cfd_schedules",out var schedules) ||
                    !raw.TryGetProperty("cfd_rates",out var rates))
                    throw HistoryError.Invalid("Select a validated two-table review.");
                var kind = "group/"+run.Id+"/"+run.Head;
                var previous = s.All<GroupDecision>(kind);
                var distinct = document.DistinctBy(m=>(m.Schedule,m.Rate)).ToArray();
                if (distinct.Any(m=>previous.Count(p=>p.Target.Schedule==m.Schedule && p.Target.Rate==m.Rate)!=m.Count))
                {
                    changes.Add(new(run.Id,false,"Group decisions changed. Refresh this group."));
                    continue;
                }
                foreach (var member in distinct)
                {
                    if (schedules.EnumerateArray().Count(x=>x.GetProperty("schedule_key").GetString()==member.Schedule)!=1 ||
                        member.Rate!=null && rates.EnumerateArray().Count(x=>x.GetProperty("schedule_key").GetString()==member.Schedule &&
                            x.GetProperty("rate_key").GetString()==member.Rate)!=1)
                        throw HistoryError.Invalid("A selected Rate or Schedule does not belong to this revision.");
                    var action = new GroupDecision(NewId(),member,input.Action,input.Group?.Trim(),input.Note?.Trim(),
                        DateTimeOffset.UtcNow,account);
                    s.Set(kind,action.Id,action);
                    run.Log(account,input.Action is "checked" or "flag" ? "Partially reviewed" : "Group membership",action,run.Head);
                }
                s.Save(run);
                changes.Add(new(run.Id,true,null));
            }
            s.Set("group-receipt",id,new GroupReceipt(fingerprint,changes.ToArray()));
            return changes.ToArray();
        },true);
    }
}
