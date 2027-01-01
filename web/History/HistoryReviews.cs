using System.Text.Json;
using System.Text.Json.Nodes;
using static MelloRoos.Web.History.HistoryStore;

namespace MelloRoos.Web.History;

internal sealed record SaveReview(string Expected,Guid RequestId,JsonElement Review,string? Reason = null);
internal sealed record CheckTarget(string Id,string Revision,int Count,string? Head=null);
internal sealed record CheckRequest(CheckTarget[] Targets,string Decision,string Note,CheckTarget[]? Sample,JsonElement? Filters,
    JsonElement? Rules=null,string[]? Population=null);
internal sealed record Decision(string Revision,string DecisionValue,string Note,string Reviewer,DateTimeOffset At,
    object? Evidence, string? Evaluation = null);
internal sealed record EvaluationSummary(string Id,DateTimeOffset At,int? Correct,int? CheckedCount,int? Size,bool Batch);
internal sealed record Finding(string Id,string Revision,string Scope,string Issue,string Evidence,string State,
    string? Reason=null,string? ResolvedOn=null);
internal sealed record FindingRequest(string Revision,string Action,string? Id,string? Scope,string? Issue,
    string? Evidence,string? Reason);
internal sealed record ResultApproval(string Revision,bool Approved);
internal sealed record AsideRequest(string Revision,bool Aside);
internal sealed partial class HistoryApi
{
    private void MapReviews(RouteGroupBuilder group)
    {
        group.MapGet("/runs/{id}/review",(string id,string? revision,HttpContext ctx)=>
            Review(store.Get(Account(ctx),id),revision));
        group.MapGet("/sql-previews",(string? items,HttpContext ctx)=>SqlPreviews(Account(ctx),items));
        group.MapPost("/runs/{id}/review",Save);
        group.MapPost("/runs/{id}/approval",(string id,ResultApproval input,HttpContext ctx)=>
            store.Change(Account(ctx),id,r=>{
                if (r.Head==null || r.Head!=input.Revision || r.Status is not ("complete" or "partial"))
                    throw HistoryError.Conflict("Open the latest validated result before approving.");
                if (input.Approved && SqlHeld(r,r.Head))
                    throw HistoryError.Conflict("Resolve the material error before approving this result.");
                if (input.Approved!=r.ResultApproved)
                    r.Log(Account(ctx),input.Approved ? "Result approved" : "Approval removed",revision:r.Head);
            }));
        group.MapPost("/runs/{id}/aside",(string id,AsideRequest input,HttpContext ctx)=>
            store.Change(Account(ctx),id,r=>{
                if (r.Head != input.Revision || r.Status!="draft") throw HistoryError.Conflict("Draft changed.");
                r.Aside = input.Aside;
                r.Log(Account(ctx),input.Aside ? "Set aside" : "Restored",revision:r.Head);
            }));
        group.MapPost("/runs/{id}/findings",ChangeFinding);
        group.MapPost("/checks",RecordChecks);
        group.MapGet("/evaluations",(HttpContext ctx,bool? summary)=>summary==true
            ? Results.Ok(store.Use(Account(ctx),s=>s.All<EvaluationSummary>("evaluation")))
            : Results.Ok(store.Use(Account(ctx),s=>s.All<JsonElement>("evaluation"))));
        group.MapGet("/evaluations/{id}",(HttpContext ctx,string id)=>store.Use(Account(ctx),s=>
            s.Find<JsonObject>("evaluation",id) ?? throw HistoryError.Missing()));
        group.MapPost("/import",(Delegate)Import);
    }

    private static bool SqlHeld(DocumentRun run,string? revision) =>
        run.Findings.Any(f=>f.State=="hold" ||
            f.ResolvedOn != null && (revision == null || run.Versions.FindIndex(v=>v.Id==revision)<run.Versions.FindIndex(v=>v.Id==f.ResolvedOn)));

    private static BamlCfdReviewResult RedactSql(DocumentRun run,BamlCfdReviewResult data,string? revision=null)
    {
        if (data.ValidationError != null || SqlHeld(run,revision))
            return data with { InsertsSql="",LegacyInsertsSql="" };
        return data;
    }

    private object Review(DocumentRun run,string? revision)
    {
        var version = run.Revision(revision);
        var data = RedactSql(run,store.Read<BamlCfdReviewResult>(version.Content),version.Id);
        var original = version == run.Versions[0] ? data :
            RedactSql(run,store.Read<BamlCfdReviewResult>(run.Versions[0].Content),run.Versions[0].Id);
        return new { run,version,data,original,
            originalDraft=run.ImportedDraft == null ? (JsonElement?)null : store.Read<JsonElement>(run.ImportedDraft),
            prediction=run.OriginalPrediction == null ? (JsonElement?)null : store.Read<JsonElement>(run.OriginalPrediction) };
    }

    private async Task<IResult> Save(string id,SaveReview input,HttpContext ctx)
    {
        var account = Account(ctx);
        var run = store.Get(account,id);
        if (input.RequestId == Guid.Empty || string.IsNullOrEmpty(input.Expected) || input.Review.ValueKind!=JsonValueKind.Object)
            throw HistoryError.Invalid("A save ID and linked review are required.");
        var token = input.RequestId.ToString("N");
        var fingerprint = Hash(Encode(input));
        if (run.Versions.FirstOrDefault(v=>v.RequestId==token) is { } existing)
        {
            if (existing.RequestHash != fingerprint) throw HistoryError.Conflict("This save ID is already in use.");
            return Results.Ok(Review(run,existing.Id));
        }
        var before = run.Revision(input.Expected);
        if (run.Head != before.Id) return Results.Conflict(new {error="Review changed.",latest=run.Head});
        var prior = store.Read<BamlCfdReviewResult>(before.Content);
        if (!prior.RawReview.TryGetProperty("cfd_schedules",out _))
            throw HistoryError.Invalid("Archived reviews are read-only.");
        var review = JsonNode.Parse(input.Review.GetRawText())!.AsObject();
        CheckImport(review);
        if (review["cfd_schedules"] is not JsonArray schedules || review["cfd_rates"] is not JsonArray ||
            review["review_context"] is not JsonObject context)
            throw HistoryError.Invalid("Keep the linked Schedules, Rates and review context.");
        context["source_ref"] = run.Input.Name;
        var candidates = run.VerifiedPath == null ? [] : run.DebtIds;
        var repairing = prior.ValidationError!=null && run.OutputGroup==null && run.Import==null;
        if (candidates.Length==1 || repairing)
            foreach (var row in schedules)
                if (row is JsonObject obj) obj["debt_id"]=candidates.Length==1 ? candidates[0] : run.Input.ManualDebtId;
        string? text = null;
        BamlCfdReviewResult result;
        try
        {
            result = await BamlCfdReviewRunner.NormalizeAsync(review.ToJsonString(),ctx.RequestAborted);
        }
        catch (Exception e) when (e is InvalidOperationException or ArgumentException)
        {
            return Results.BadRequest(new {error=e.Message});
        }
        var flagged=run.Snapshot!=null && store.Use(account,s=>s.Find<SourceFlag>("flag",run.Snapshot.Id))!=null;
        if (run.Snapshot != null)
        {
            try
            {
                text=store.Read(run.Snapshot.Text);
                result=BamlCfdReviewRunner.CheckEvidence(result,text,store.Read(run.Snapshot.Metadata));
            }
            catch (Exception e) when (MissingAssessmentData(e)) { text=null; }
        }
        var ids = result.SqlRows.GetProperty("cfd_schedules").EnumerateArray()
            .Select(s=>s.GetProperty("debt_id").Deserialize<int?>()).Distinct().ToArray();
        if (ids.Length!=1 || ids[0] is <=0 || ids[0] is int selected && candidates.Length>0 && !candidates.Contains(selected))
            throw HistoryError.Invalid("Use one matching Debt ID for all schedules in this result, or leave it blank.");
        var verified = candidates.Length>0 && ids[0]!=null;
        result = result with { SourceHash=run.Pdf, ExtractionModel=prior.ExtractionModel,
            VerifiedDebtId=verified ? ids[0] : null, VerifiedSourcePath=verified ? run.VerifiedPath : null,
            AssignedDebtId=ids[0], CandidateDebtIds=candidates, DebtPurpose=prior.DebtPurpose, DebtWarning=prior.DebtWarning };
        var outputs = repairing ? await ReviewOutput.Prepare(store,run,result,ctx.RequestAborted) :
            [new ReviewOutput(result,store.Put(result))];
        result = outputs[0].Data;
        var recheck=RecheckEdit(run,prior.RawReview,result,text,flagged);
        var content = outputs[0].Content;
        bool appended = false;
        var updated = store.Use(account,s=>{
            var r = s.Get(id);
            if (r.Versions.FirstOrDefault(v=>v.RequestId==token) is { } saved)
            {
                if (saved.RequestHash != fingerprint) throw HistoryError.Conflict("This save ID is already in use.");
                return r;
            }
            if (r.Head != before.Id) throw HistoryError.Conflict("Review changed.");
            if (r.OutputGroup!=null && result.AssignedDebtId is int debt &&
                s.List(r.Batch,r.Pdf).Any(other=>other.Id!=r.Id && other.OutputGroup==r.OutputGroup && other.AssignedDebtId==debt))
                throw HistoryError.Invalid($"Debt ID {debt} is already assigned to another result from this RMA.");
            var version = new VersionRef(NewId(),content,DateTimeOffset.UtcNow,account,
                prior.ValidationError == null ? "Saved review" : "Repaired draft",token,fingerprint);
            r.Versions.Add(version);
            appended = true;
            if (r.Status=="draft") r.Status="complete";
            r.Aside=false;
            r.Log(account,version.Kind,new { previous=before.Id,input.Reason,result.InvalidEvidencePageCount,
                result.QuoteMismatchCount,sourceCheck=recheck },version.Id);
            s.PublishOutputs(r,outputs);
            s.Save(r);
            return r;
        },true);
        var savedId = updated.Versions.Single(v=>v.RequestId==token).Id;
        if (appended) OnComparisonFeedback(account,run,updated,before.Id,savedId);
        return Results.Ok(Review(updated,savedId));
    }

    private static Decision? Latest(DocumentRun run,string revision) => run.Decisions.LastOrDefault(d=>d.Revision==revision);
    private object RecordChecks(CheckRequest input,HttpContext ctx)
    {
        var account = Account(ctx);
        bool batch = input.Decision=="Batch approved";
        if (input.Targets is not {Length:>0} || !batch && input.Targets.Length!=1 ||
            input.Targets.Concat(input.Sample ?? []).Any(t=>t==null || string.IsNullOrEmpty(t.Id) ||
                string.IsNullOrEmpty(t.Revision) || t.Count<0) ||
            input.Population?.Any(string.IsNullOrEmpty)==true ||
            input.Decision is not ("Correct" or "Incorrect" or "Unsure" or "Unchecked" or "Batch approved") ||
            input.Decision=="Incorrect" && string.IsNullOrWhiteSpace(input.Note))
            throw HistoryError.Invalid("Choose a verdict and explain any error.");
        if (input.Filters is { } filters) CheckImport(JsonNode.Parse(filters.GetRawText()));
        if (input.Rules is { } rules) CheckImport(JsonNode.Parse(rules.GetRawText()));
        return store.Use(account,s=>{
            var all = s.List().Where(r=>r.Head!=null).ToDictionary(r=>r.Id);
            var hashes = all.Values.Where(r=>r.Pdf!=null && r.Status!="draft").GroupBy(r=>r.Pdf!).ToDictionary(g=>g.Key,g=>g.Count());
            bool KnownOriginal(DocumentRun r) => r.OutputGroup==null && r.Import==null && r.Pdf!=null && hashes.GetValueOrDefault(r.Pdf)==1 &&
                r.Versions[0].Kind=="Original review" && !string.IsNullOrWhiteSpace(r.Model) && r.Engine!="unavailable";
            static Decision? OriginalCheck(DocumentRun r) => Latest(r,r.Versions[0].Id);
            var population = input.Population?.ToHashSet();
            if (population!=null && population.Any(id=>!all.ContainsKey(id))) throw HistoryError.Missing();
            var unique = new HashSet<string>();
            string? groupKey = null;
            DocumentRun Check(CheckTarget target,bool sample)
            {
                if (!all.TryGetValue(target.Id,out var r)) throw HistoryError.Missing();
                var v = r.Revision(target.Revision);
                var data = store.Read<BamlCfdReviewResult>(v.Content);
                if (data.ValidationError != null || !unique.Add(r.Id) ||
                    r.Decisions.Count(d=>d.Revision==v.Id)!=target.Count)
                    throw HistoryError.Conflict("The inspected sample or decision changed. Reload before checking again.");
                if (batch)
                {
                    if (!sample && data.DebtWarning!=null || !KnownOriginal(r) || r.Versions[0].Id!=v.Id || r.Head!=(sample ? target.Head ?? v.Id : v.Id) ||
                        data.SourceHash!=r.Pdf || string.IsNullOrWhiteSpace(data.ExtractionModel) ||
                        !data.Manifest.TryGetProperty("escalation_profile",out var profile) ||
                        !profile.TryGetProperty("supported",out var supported) || !supported.GetBoolean() ||
                        profile.GetProperty("status").GetString()!="single" || profile.GetProperty("type_id").GetInt32() is not (0 or 1) ||
                        (!sample && profile.GetProperty("type_id").GetInt32()==0 &&
                            data.ReviewContext.TryGetProperty("schedule_facts",out var facts) &&
                            facts.EnumerateArray().Any(f=>f.TryGetProperty("no_escalation_basis",out var b) && b.GetString()=="inferred")))
                        throw HistoryError.Conflict("This result is no longer eligible for batch approval.");
                    var group = Encode(new { data.ExtractionModel,r.Engine,r.Configuration,method=profile.GetProperty("type_id") });
                    if ((groupKey ??= group)!=group) throw HistoryError.Invalid("Keep each approval in one workflow, model and escalation group.");
                }
                return r;
            }
            var targets = input.Targets.Select(t=>Check(t,false)).ToArray();
            var now = DateTimeOffset.UtcNow;
            object? evidence = null;
            if (batch)
            {
                var sample = (input.Sample ?? []).Select(t=>Check(t,true)).ToArray();
                population ??= unique;
                if (sample.Length==0 || !unique.IsSubsetOf(population) ||
                    sample.Any(r=>OriginalCheck(r)?.DecisionValue is not ("Correct" or "Incorrect")) ||
                    population.Except(unique).Any(id=>!KnownOriginal(all[id]) ||
                        OriginalCheck(all[id])?.DecisionValue is "Correct" or "Incorrect") ||
                    targets.Any(r=>(Latest(r,r.Head!)?.DecisionValue ?? "Unchecked")!="Unchecked"))
                    throw HistoryError.Conflict("The manual sample or approval targets changed.");
                int n=sample.Length, correct=sample.Count(r=>OriginalCheck(r)!.DecisionValue=="Correct");
                var p = (double)correct/n;
                const double z=1.96;
                var lower = (p+z*z/(2*n)-z*Math.Sqrt((p*(1-p)+z*z/(4*n))/n))/(1+z*z/n);
                if (lower<0.90) throw HistoryError.Invalid("The manual sample does not meet the 90% Wilson threshold.");
                evidence=new {scope="Escalation only",correct,checkedCount=n,lower,threshold=0.90,input.Filters,input.Sample};
            }
            var evaluation = NewId();
            var saved = new List<Decision>();
            foreach (var (r,t) in targets.Zip(input.Targets))
            {
                var entry = new Decision(t.Revision,input.Decision,input.Note,account,now,evidence,evaluation);
                r.Decisions.Add(entry);
                r.Log(account,"Escalation check",entry,t.Revision);
                s.Save(r);
                saved.Add(entry);
            }
            // Freeze the eligible population and contributing check identities at this instant.
            var members=all.Values.Where(r=>KnownOriginal(r) && (population==null || population.Contains(r.Id)))
                .Select(r=>new {
                    r.Id,r.Pdf,r.Batch,r.Model,r.Engine,r.Configuration,r.Head,revision=r.Versions[0].Id,
                    prediction=r.Versions[0].Content,snapshot=r.Snapshot?.Id,source=r.VerifiedPath,debtId=r.AssignedDebtId ?? r.Input.DebtId,
                    check=OriginalCheck(r)?.DecisionValue,at=OriginalCheck(r)?.At,checkId=OriginalCheck(r)?.Evaluation
                }).ToArray();
            s.Set("evaluation",evaluation,new {id=evaluation,at=now,rule="Manual definitive escalation checks of unique original PDFs v2",
                correct=members.Count(m=>m.check=="Correct"),checkedCount=members.Count(m=>m.check is "Correct" or "Incorrect"),
                size=members.Length,batch,
                input.Filters,input.Rules,input.Targets,members,evidence});
            return saved;
        },true);
    }

    private object ChangeFinding(string id,FindingRequest input,HttpContext ctx)
    {
        var account = Account(ctx);
        if (string.IsNullOrWhiteSpace(input.Revision))
            throw HistoryError.Invalid("Identify the revision you inspected.");
        return store.Change(account,id,r=>{
            var v=r.Revision(input.Revision);
            if (input.Action=="open")
            {
                if (string.IsNullOrWhiteSpace(input.Scope) || string.IsNullOrWhiteSpace(input.Issue) || string.IsNullOrWhiteSpace(input.Evidence))
                    throw HistoryError.Invalid("Identify the affected provision, question and evidence.");
                var finding = new Finding(NewId(),v.Id,input.Scope,input.Issue,input.Evidence,"open");
                r.Findings.Add(finding);
                r.Log(account,"Finding",finding,v.Id);
                return;
            }
            var i=r.Findings.FindIndex(f=>f.Id==input.Id);
            if (i<0) throw HistoryError.Missing();
            var prior=r.Findings[i];
            var state=input.Action switch {
                "dismiss" when prior.State=="open" && prior.Revision==v.Id => "dismissed",
                "confirm" when prior.State=="open" && prior.Revision==v.Id && v.Id==r.Head && r.Pdf!=null &&
                    !string.IsNullOrWhiteSpace(input.Reason) => "hold",
                "verify" when prior.State=="hold" && prior.Revision!=v.Id && v.Id==r.Head && r.Pdf!=null &&
                    !string.IsNullOrWhiteSpace(input.Reason) && VerifiedCorrection(r,prior,v) => "resolved",
                _ => throw HistoryError.Conflict("Use the inspected revision. A hold needs a verified correction on a newer saved review.")
            };
            var updated=prior with {State=state,Reason=input.Reason,ResolvedOn=state=="resolved" ? v.Id : null};
            r.Findings[i]=updated;
            r.Log(account,"Finding "+state,updated,v.Id);
        });
    }
}
