using System.Text.Json;
using static MelloRoos.Web.History.HistoryStore;

namespace MelloRoos.Web.History;

internal sealed record TrialColumn(string Label, string? Batch, string Step);
internal sealed record TrialRequest(Guid RequestId, string Title, string Scope, string? County,
    string[] RunIds, string BaselineStep, TrialColumn[] Alternatives,string? Feature = null);
internal sealed record ComparisonIndex(string Id, string Title, DateTimeOffset At, string By, string Fingerprint,
    string Content, int Documents, int Alternatives);
internal sealed record ComparisonSet(string Id, string Title, DateTimeOffset At, string Scope, string? County,
    string Assessor, string[] Labels, int Repeats, int Unidentified, ComparisonDocument[] Documents,
    string? Feature = null);
internal sealed record ComparisonDocument(string Pdf, DocumentInput Input, string? Inventory, string? InventoryRun,
    string? InventoryModel, FrozenOutput[] Outputs);
internal sealed record FrozenOutput(string? Run, string? Revision, string? Batch, string Step, string? Kind, string? Model,
    string? Engine, string? Configuration, string Status, string? Error, Prepared? Preparation, Candidate[] Candidates,
    Activity[] Attempts, decimal? Cost, long? DurationMs, EvidenceEstimate? Estimate);
internal sealed record FactTarget(int Document, int Column, int Fact);
internal sealed record ReviewSample(string Id, FactTarget Target);
internal sealed record FactCheckInput(Guid RequestId, FactTarget Target, string? Sample, string Verdict,
    string? Note, int? Seconds);
internal sealed record FactCheck(string Id, FactTarget Target, string Mode, string Verdict, string? Note,
    int? Seconds, DateTimeOffset At, string By);

internal sealed partial class HistoryApi
{
    private void MapComparisons(RouteGroupBuilder group)
    {
        group.MapGet("/comparisons", (HttpContext ctx) =>
            store.Use(Account(ctx),s => s.All<ComparisonIndex>("comparison")));
        group.MapPost("/comparisons", (TrialRequest input,HttpContext ctx) =>
            FreezeComparison(Account(ctx),input,ctx.RequestAborted));
        group.MapGet("/comparisons/{id}",(string id,HttpContext ctx)=>{
            var account = Account(ctx);
            var set = ReadComparison(account,id);
            var checks = store.Use(account,s=>s.All<FactCheck>("fact-check/"+id));
            return new { set, checks };
        });
        group.MapGet("/comparisons/{id}/drill/{document:int}/{column:int}/{step:int}",
            (string id,int document,int column,int step,HttpContext ctx)=>{
                var set = ReadComparison(Account(ctx),id);
                var candidate = set.Documents.ElementAtOrDefault(document)?.Outputs.ElementAtOrDefault(column)?
                    .Candidates.ElementAtOrDefault(step) ?? throw HistoryError.Missing();
                var raw = store.Read(candidate.Raw);
                object answer;
                try { answer = Decode<JsonElement>(raw); } catch (JsonException) { answer = raw; }
                // No download payload or SQL can escape through the assessment view.
                return new { candidate,raw=answer,validated=candidate.Result == null ? (JsonElement?)null :
                    store.Read<BamlCfdReviewResult>(candidate.Result).RawReview };
            });
        group.MapPost("/comparisons/{id}/sample",(string id,HttpContext ctx)=>PickFact(Account(ctx),id));
        group.MapPost("/comparisons/{id}/checks",(string id,FactCheckInput input,HttpContext ctx)=>
            CheckFact(Account(ctx),id,input));
        MapGroupReview(group);
        MapAssessment(group);
        MapFeedback(group);
    }

    private ComparisonSet ReadComparison(string account,string id)
    {
        var index = store.Use(account,s=>s.Find<ComparisonIndex>("comparison",id)) ?? throw HistoryError.Missing();
        return store.Read<ComparisonSet>(index.Content);
    }

    private ComparisonIndex FreezeComparison(string account,TrialRequest input,CancellationToken ct)
    {
        if (input.RequestId==Guid.Empty || string.IsNullOrWhiteSpace(input.Title) || input.Title.Length>140 ||
            input.Scope is not ("workflow" or "stage" or "partial") ||
            input.Feature!=null && (input.Scope!="partial" || input.Feature is not
                ("Amount" or "Charge basis" or "Timing" or "Schedule" or "Backup" or "Escalation" or "Applicability")) ||
            input.RunIds is not {Length:>0 and <=10000} || string.IsNullOrWhiteSpace(input.BaselineStep) ||
            input.Alternatives is not {Length:>0 and <=12} ||
            input.Alternatives.Any(a=>a==null || string.IsNullOrWhiteSpace(a.Label) || a.Label.Length>100 ||
                string.IsNullOrWhiteSpace(a.Step) || a.Step.Length>100))
            throw HistoryError.Invalid("Choose saved PDFs, a baseline and one or more named alternatives.");
        var id = input.RequestId.ToString("N");
        var fingerprint = Hash(Encode(input));
        ComparisonIndex Existing(ComparisonIndex prior) => prior.Fingerprint == fingerprint ? prior :
            throw HistoryError.Conflict("This comparison identifier already belongs to a different set of inputs.");
        var duplicate = store.Use(account,s=>s.Find<ComparisonIndex>("comparison",id));
        if (duplicate != null) return Existing(duplicate);

        // Capture membership, engine versions, references, attempts and defect
        // flags in one read transaction. Heavy file reads happen after it ends.
        var (all,flagged) = store.Use(account,s=>{
            var runs = s.List();
            var flags = runs.Select(r=>r.Snapshot?.Id).OfType<string>().Distinct()
                .Where(k=>s.Find<SourceFlag>("flag",k)!=null).ToHashSet();
            return (runs,flags);
        });
        var byId = all.ToDictionary(r=>r.Id);
        var selected = input.RunIds.Select(k=>k != null && byId.TryGetValue(k,out var run) ? run :
            throw HistoryError.Missing()).ToArray();
        var eligible = selected.Where(r=>r.Pdf!=null).ToArray();
        if (eligible.Length==0) throw HistoryError.Invalid("Choose at least one accepted PDF with a known identity.");
        // A submitted selection is already in the user's preferred order.
        var unique = eligible.DistinctBy(r=>r.Pdf).ToArray();
        var byBatch = all.GroupBy(r=>r.Batch).ToDictionary(g=>g.Key,g=>g.ToLookup(r=>r.Pdf));
        foreach (var alternative in input.Alternatives)
            if (alternative.Batch is string batch && !byBatch.ContainsKey(batch)) throw HistoryError.Missing();
        var rows = new List<ComparisonDocument>();
        var now = DateTimeOffset.UtcNow;
        foreach (var baseline in unique)
        {
            ct.ThrowIfCancellationRequested();
            var pair = new List<(DocumentRun? Run,string Step)> { (baseline,input.BaselineStep) };
            foreach (var trial in input.Alternatives)
            {
                var run = trial.Batch == null ? baseline : byBatch[trial.Batch][baseline.Pdf]
                    .OrderByDescending(r => r.Input.FromRun==baseline.Id)
                    .ThenByDescending(r => r.Input.DebtId==baseline.Input.DebtId)
                    .ThenBy(r => r.Position).FirstOrDefault();
                pair.Add((run,trial.Step));
            }
            // Select ONE independent inventory, preferring the baseline. The
            // same source facts and scoring rules evaluate every alternative.
            var inventory = pair.Select(p=>p.Run).OfType<DocumentRun>()
                .SelectMany(r=>r.Candidates.Where(c=>c.Kind=="assessment" && c.Inputs.Length==0 &&
                    c.Snapshot==r.Snapshot?.Id).Select(c=>(Run:r,Step:c))).FirstOrDefault();
            var source = inventory.Run ?? baseline;
            string? warning = source.Snapshot != null && flagged.Contains(source.Snapshot.Id)
                ? "Prepared text was reported defective." : null;
            ComparisonAssessment assessor;
            try
            {
                var text = source.Snapshot == null ? "" : store.Read(source.Snapshot.Text);
                assessor = new ComparisonAssessment(text,inventory.Step == null ? null : store.Read(inventory.Step.Raw),warning);
            }
            catch (Exception e) when (MissingAssessmentData(e))
            { assessor = new ComparisonAssessment("",null,"Saved source or inventory unavailable. Check history storage."); }
            var outputs = pair.Select(p => FreezeOutput(baseline,p.Run,p.Step,input.Scope,assessor,input.Feature)).ToArray();
            rows.Add(new(baseline.Pdf!,baseline.Input,inventory.Step?.Raw,inventory.Run?.Id,
                inventory.Step?.Model,outputs));
        }

        var frozen = new ComparisonSet(id,input.Title.Trim(),now,input.Scope,input.County,ComparisonAssessment.Version,
            [$"Baseline · {input.BaselineStep}",.. input.Alternatives.Select(v=>v.Label)],
            eligible.Length-unique.Length,selected.Length-eligible.Length,rows.ToArray(),input.Feature);
        var summary = new ComparisonIndex(id,frozen.Title,now,account,fingerprint,store.Put(frozen),rows.Count,input.Alternatives.Length);
        return store.Use(account,s=>{
            if (s.Find<ComparisonIndex>("comparison",id) is { } current) return Existing(current);
            s.Set("comparison",id,summary);
            // Save a small membership index so later corrections do not have
            // to deserialize the county-wide report. One target per PDF.
            foreach (var batch in frozen.Documents.SelectMany(d=>d.Outputs)
                .Where(o=>input.Scope!="partial" && o.Run!=null && o.Status=="complete" && o.Estimate!=null)
                .GroupBy(o=>o.Batch!))
            {
                var members=batch.Select(o=>o.Run!).DistinctBy(run=>byId[run].Pdf).ToArray();
                if (members.Length<2) continue;
                s.Set("feedback-members/"+id,batch.Key,members);
                foreach (var member in members) s.Set("feedback-source",member,id);
            }
            return summary;
        },true);
    }

    // A human edit can produce byte-for-byte the same result as an alternative.
    // Only link the candidate that actually supplied the first automatic revision.
    private static Candidate? PrimaryCandidate(DocumentRun run)
    {
        var first=run.Versions.FirstOrDefault();
        if (first==null || run.Import!=null) return null;
        var published=run.Events.FirstOrDefault(e=>e.Revision==first.Id && e.Kind==first.Kind);
        var step=published?.Detail is JsonElement detail ? Choice(detail,"step") : null;
        // A split review references its own rows. Comparisons still use the complete automatic answer.
        if (run.OutputGroup==run.Id && step!=null)
            return run.Candidates.FirstOrDefault(c=>c.Step==step);
        return run.Candidates.FirstOrDefault(c=>c.Result==first.Content && (step==null || c.Step==step));
    }

    private FrozenOutput FreezeOutput(DocumentRun basis,DocumentRun? run,string step,string scope,
        ComparisonAssessment assessor,string? feature)
    {
        if (run == null) return new(null,null,null,step,null,null,null,null,"missing",
            "No run for this PDF in the selected batch.",null,[],[],null,null,null);
        // Never substitute a corrected review or import for an automatic answer.
        var primary=PrimaryCandidate(run);
        var candidate = step=="@original" ? primary : run.Candidates.FirstOrDefault(c=>c.Step==step);
        var revision = candidate!=null && candidate==primary ? run.Versions[0].Id : null;
        var events = run.Events.Where(e=>e.Kind is "Started" or "Interrupted" or "Attempt failed" or
            "Model requested" or "Step failed" or "Step completed" or "Paused" or "Stopped" or "Skipped").ToArray();
        var attempts = events.Where(e=>e.Kind is "Step completed" or "Step failed").ToArray();
        var duration = attempts.Sum(e=>Numeric(e,"durationMs") ?? 0);
        var prices = attempts.Select(e=>Numeric(e,"cost")).ToArray();
        bool uncertain = events.Any(e=>e.Kind is "Interrupted" or "Attempt failed") ||
            prices.Length < run.Candidates.Count || prices.Length == 0 || prices.Any(p=>p==null);
        var elapsed = run.Candidates.Sum(c=>c.DurationMs);
        var output = new FrozenOutput(run.Id,revision,run.Batch,candidate?.Step ?? step,candidate?.Kind,
            candidate?.Model ?? run.Model,run.Engine,run.Configuration,"complete",null,run.Snapshot,
            run.Candidates.ToArray(),events,uncertain ? null : prices.Sum(),
            duration==0 && elapsed==0 ? null : Math.Max(elapsed,(long)duration),null);
        if (run.Import != null)
            return output with { Status="unavailable", Error="Imported work has no proven automatic candidate." };
        if (candidate==null)
        {
            var failed = run.Status=="failed" || attempts.Any(e=>e.Kind=="Step failed" &&
                e.Detail is JsonElement d && d.TryGetProperty("step",out var n) && n.GetString()==step);
            return output with { Status=failed ? "failed" : "unavailable",
                Error=run.Error ?? $"Step {step} has no saved answer. Run status is {run.Status}." };
        }
        if (candidate.Kind is "fallback" or "assisted" or "assessment")
            return output with { Status="excluded", Error="Recovery, assessment and assisted answers are outside the blind comparison." };
        if (!basis.DebtIds.SequenceEqual(run.DebtIds) ||
            !string.Equals(basis.Input.RelativePath,run.Input.RelativePath,StringComparison.OrdinalIgnoreCase))
            return output with { Status="unmatched", Error="The PDF matches, but its workbook context changed." };
        if (scope=="partial" && (feature==null || candidate.Result==null))
            return output with { Status="partial",Error="Inspect this task's evidence separately from whole-document scores." };
        if (candidate.Result == null)
            return output with { Status="unavailable",Error="No normalized extraction. See step output or compare as a partial task." };
        try
        {
            var result = store.Read<BamlCfdReviewResult>(candidate.Result);
            var estimate=assessor.Assess(result.RawReview);
            if (feature!=null) estimate=estimate.ForFeature(feature);
            if (result.ValidationError!=null) estimate=estimate with {Score=null};
            return output with { Status=result.ValidationError==null ? "complete" : "draft",
                Error=result.ValidationError, Estimate=estimate };
        }
        catch (Exception e) when (MissingAssessmentData(e))
        { return output with {Status="unavailable",Error="Saved answer cannot be read. Check history storage."}; }
    }

    private static decimal? Numeric(Activity activity,string name) =>
        activity.Detail is JsonElement d && d.ValueKind==JsonValueKind.Object && d.TryGetProperty(name,out var value) &&
        value.ValueKind==JsonValueKind.Number && value.TryGetDecimal(out var number) ? number : null;

    private ReviewSample PickFact(string account,string id)
    {
        var set = ReadComparison(account,id);
        return store.Use(account,s=>{
            var checkedTargets = s.All<FactCheck>("fact-check/"+id).Select(c=>c.Target).ToHashSet();
            var available = new List<FactTarget>();
            for (int d=0;d<set.Documents.Length;d++)
            {
                var outputs = set.Documents[d].Outputs;
                for (int c=0;c<outputs.Length;c++)
                    if (outputs[c].Estimate is { } estimate)
                        for (int f=0;f<estimate.Facts.Length;f++)
                        {
                            var target = new FactTarget(d,c,f);
                            if (!checkedTargets.Contains(target)) available.Add(target);
                        }
            }
            if (available.Count==0) throw HistoryError.Invalid("No unchecked facts remain.");
            var sample = new ReviewSample(NewId(),available[Random.Shared.Next(available.Count)]);
            s.Set("fact-sample/"+id,sample.Id,sample);
            return sample;
        },true);
    }

    private FactCheck CheckFact(string account,string id,FactCheckInput input)
    {
        var set = ReadComparison(account,id);
        if (input.RequestId==Guid.Empty || input.Target == null || input.Verdict is not ("Correct" or "Incorrect" or "Unsure") ||
            input.Note?.Length > 3000 || input.Verdict=="Incorrect" && string.IsNullOrWhiteSpace(input.Note) ||
            input.Seconds is <0 or >86400)
            throw HistoryError.Invalid("Choose a finding, enter a valid duration and explain any incorrect value.");
        var t = input.Target;
        if (set.Documents.ElementAtOrDefault(t.Document)?.Outputs.ElementAtOrDefault(t.Column)?
            .Estimate?.Facts.ElementAtOrDefault(t.Fact)==null) throw HistoryError.Missing();
        var key = input.RequestId.ToString("N");
        return store.Use(account,s=>{
            if (s.Find<FactCheck>("fact-check/"+id,key) is { } prior)
            {
                if (prior.Target!=t || prior.Note!=input.Note || prior.Verdict!=input.Verdict || prior.Seconds!=input.Seconds)
                    throw HistoryError.Conflict("This fact check was already submitted.");
                return prior;
            }
            if (input.Sample != null)
            {
                if (s.Find<ReviewSample>("fact-sample/"+id,input.Sample)?.Target!=t)
                    throw HistoryError.Invalid("This target was not randomly drawn.");
                if (s.All<FactCheck>("fact-check/"+id).Any(x=>x.Target==t))
                    throw HistoryError.Conflict("This sampled fact has since been checked. Draw again.");
            }
            var check = new FactCheck(key,t,input.Sample==null?"targeted":"random",input.Verdict,input.Note,
                input.Seconds,DateTimeOffset.UtcNow,account);
            s.Set("fact-check/"+id,key,check);
            return check;
        },true);
    }
}
