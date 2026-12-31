using System.Text.Json;

namespace MelloRoos.Web.History;

internal sealed record CapturedAssessment(string Version, string? Inventory, string? Model,
    DateTimeOffset At, EvidenceEstimate Estimate);

internal sealed partial class HistoryWorker
{
    // Called while publishing a workflow. Only immutable file reads and writes
    // take place here. The caller commits all new references in one transaction.
    private void CaptureAssessments(DocumentRun run,string? sourceWarning = null)
    {
        if (run.Snapshot==null) return;
        try
        {
            var inventory = run.Candidates.FirstOrDefault(c=>c.Kind=="assessment" &&
                c.Inputs.Length==0 && c.Snapshot==run.Snapshot.Id);
            var assessor = new ComparisonAssessment(store.Read(run.Snapshot.Text),
                inventory==null ? null : store.Read(inventory.Raw),sourceWarning);
            for (int i=0;i<run.Candidates.Count;i++)
            {
                var candidate = run.Candidates[i];
                if (candidate.Result==null || candidate.Kind is "assisted" or "fallback") continue;
                if (candidate.Assessment!=null)
                {
                    var prior=store.Read<CapturedAssessment>(candidate.Assessment);
                    if (prior.Inventory!=null || inventory==null) continue;
                    run.Log("system","Prior evidence estimate",new { candidate.Step,candidate.Assessment });
                }
                var data=store.Read<BamlCfdReviewResult>(candidate.Result);
                var estimate = assessor.Assess(data.RawReview);
                if (data.ValidationError!=null)
                    estimate=estimate with { Score=null,Gaps=[..estimate.Gaps,"Repair the draft before scoring."] };
                var captured = new CapturedAssessment(ComparisonAssessment.Version,inventory?.Raw,inventory?.Model,
                    DateTimeOffset.UtcNow,estimate);
                run.Candidates[i]=candidate with { Assessment=store.Put(captured) };
                run.Log("system","Evidence estimate",new { candidate.Step,captured.Version,
                    estimate.Score,estimate.MaterialConcerns,gaps=estimate.Gaps.Length });
            }
        }
        catch (Exception ex) when (ex is IOException or JsonException or InvalidDataException or UnauthorizedAccessException
            or InvalidOperationException or ArgumentException or HistoryError)
        {
            // An optional assessment must never erase a usable primary answer.
            run.Log("system","Assessment unavailable",new { reason=ex.GetType().Name });
        }
    }
}

internal sealed partial class HistoryApi
{
    private void MapAssessment(RouteGroupBuilder group)
    {
        group.MapGet("/runs/{id}/assessment",(string id,string? revision,HttpContext ctx)=>{
            var account=Account(ctx);
            var run=store.Get(account,id);
            var flag=run.Snapshot==null ? null : store.Use(account,s=>s.Find<SourceFlag>("flag",run.Snapshot.Id));
            var selected=revision==null && run.Head==null ? null : run.Revision(revision);
            var estimates=new List<object>();
            var problems=new List<string>();
            foreach (var candidate in run.Candidates.Where(c=>c.Assessment!=null))
            {
                try
                {
                    estimates.Add(new {
                        candidate.Step,candidate.Model,candidate.Kind,
                        revision=candidate==PrimaryCandidate(run) ? run.Versions[0].Id : null,
                        captured=store.Read<CapturedAssessment>(candidate.Assessment!)
                    });
                }
                catch (Exception e) when (MissingAssessmentData(e))
                { problems.Add($"Saved estimate for {candidate.Step} unavailable. Check history storage."); }
            }
            // The immutable automatic estimate is kept even when a reviewer
            // changes an assignment. Re-read the saved revision against the
            // independent source, never against a different candidate's answer.
            EvidenceEstimate? current=null;
            if (selected!=null && run.Snapshot!=null)
            {
                try
                {
                    var inventory=run.Candidates.FirstOrDefault(c=>c.Kind=="assessment" &&
                        c.Inputs.Length==0 && c.Snapshot==run.Snapshot.Id);
                    var assessor=new ComparisonAssessment(store.Read(run.Snapshot.Text),
                        inventory==null ? null : store.Read(inventory.Raw),
                        flag==null ? null : "Prepared text was reported defective.");
                    var review=store.Read<BamlCfdReviewResult>(selected.Content);
                    current=assessor.Assess(review.RawReview);
                    if (review.ValidationError!=null)
                        current=current with { Score=null,Gaps=[..current.Gaps,"Repair the draft before scoring."] };
                }
                catch (Exception e) when (MissingAssessmentData(e))
                { problems.Add("Unable to recheck this revision. Check the saved text, inventory and review."); }
            }
            else problems.Add("The saved review and its prepared text are both required for a recheck.");
            return new { run.Id,run.Input,flag,estimates,problems,current,revision=selected?.Id,
                version=ComparisonAssessment.Version };
        });
    }

    private static bool MissingAssessmentData(Exception e) => e is IOException or InvalidDataException
        or UnauthorizedAccessException or JsonException or HistoryError or ArgumentException
        or InvalidOperationException or KeyNotFoundException;
}
