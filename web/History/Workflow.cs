using System.Diagnostics;
using System.Text.Json;
using static MelloRoos.Web.History.HistoryStore;

namespace MelloRoos.Web.History;

internal sealed record ReviewOutput(BamlCfdReviewResult Data,string Content)
{
    internal static async Task<ReviewOutput[]> Prepare(HistoryStore store, DocumentRun run,
        BamlCfdReviewResult result, CancellationToken ct)
    {
        var parts = await DebtResults.SplitAsync(result,run.DebtIds,run.VerifiedPath,ct,
            run.Snapshot==null ? null : store.Read(run.Snapshot.Text),
            run.Snapshot==null ? null : store.Read(run.Snapshot.Metadata));
        return parts.Select(part=>new ReviewOutput(part,store.Put(part))).ToArray();
    }
}

internal sealed partial class HistoryWorker
{
    private delegate void Checkpoint(Action<DocumentRun> edit,ReviewOutput[]? outputs=null);
    private async Task ExecuteWorkflow(string account,DocumentRun run,FrozenWorkflow workflow,ReviewRun progress,string directory,
        string? key,Checkpoint commit)
    {
        if (workflow.Id != "baseline")
        {
            await RunGraph(account,run,progress,key,commit,workflow);
            return;
        }
        var ct = progress.Token;
        var snapshot = run.Snapshot!;
        var text = store.Read(snapshot.Text);
        var candidate = run.Candidates.FirstOrDefault(c=>c.Step == "baseline");
        var clock = Stopwatch.StartNew();
        if (candidate is null)
        {
            if (!active(account)) throw new HistoryError(403,"Account unavailable.");
            commit(r=>r.Log("system","Model requested",new {
                step = "baseline", r.Model, provider = "openai", r.Attempt, cost = "Unknown" }));
            var raw = await BamlCfdReviewRunner.ExtractModelAsync(directory,Path.Combine(directory,"source.txt"),
                text,run.Model,key,ct,progress,previousBaseline:run.Engine!=Engine,expectedSchedules:run.DebtIds.Length);
            if (!string.IsNullOrEmpty(key) && raw.Contains(key,StringComparison.Ordinal))
                throw new InvalidOperationException("The result contains a credential and cannot be saved.");
            candidate = new("baseline",run.Model,store.PutText(raw),null,[],clock.ElapsedMilliseconds,snapshot.Id,"independent");
            commit(r=>{
                r.Candidates.Add(candidate);
                r.LastCompleted = "First model output";
                r.Log("system","First model output",new { candidate.Step,candidate.Model,r.Attempt,candidate.DurationMs,cost = "Unknown" });
            });
        }
        var result = await Validate(run,directory,store.Read(candidate.Raw),progress);
        var outputs = await ReviewOutput.Prepare(store,run,result,ct);
        var (first,content) = outputs[0];
        var whole = outputs.Length==1 ? content : store.Put(result);
        commit(r=>{
            r.Candidates[0] = candidate with { Result = whole };
            r.LastCompleted = "Validation";
            r.Log("system","Validation",result.ValidationError);
            r.Log("system","Step completed",new { step = candidate.Step, model = run.Model,
                provider = "openai", r.Attempt, durationMs = clock.ElapsedMilliseconds, cost = "Unknown" });
            r.Status = first.ValidationError == null ? "complete" : "draft";
            var kind = first.ValidationError == null ? "Original review" : "Original draft";
            r.Versions.Add(new(NewId(),content,DateTimeOffset.UtcNow,"system",kind));
            r.Log("system",kind,new {step=candidate.Step},r.Head);
            CaptureAssessments(r);
        },outputs);
    }

    private async Task<BamlCfdReviewResult> Validate(DocumentRun run,string directory,string raw,ReviewRun progress,string? model = null)
    {
        var ct = progress.Token;
        progress.Begin("Validating schedules and rates and generating SQL",60);
        var path = Path.Combine(directory,"review.json");
        await File.WriteAllTextAsync(path,DebtResults.WithoutModelIds(raw),ct);
        var result = await BamlCfdReviewRunner.NormalizeAtAsync(path,directory,run.Input.Name,ct);
        result = BamlCfdReviewRunner.CheckEvidence(result,store.Read(run.Snapshot!.Text),
            store.Read(run.Snapshot.Metadata),progress.Report) with { SourceHash = run.Pdf, ExtractionModel = model ?? run.Model };
        return result;
    }
}
