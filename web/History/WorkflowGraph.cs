using System.Diagnostics;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.Data.Sqlite;
using static MelloRoos.Web.History.HistoryStore;

namespace MelloRoos.Web.History;

internal sealed partial class HistoryWorker
{
    private sealed record StepOutcome(Candidate? Answer,string? Problem = null,bool Abstained = false,bool Skipped = false);
    private sealed record RouteDecision(string Kind,bool Run,string Reason,decimal? Score = null,
        decimal? Threshold = null,string? Inventory = null);

    private RouteDecision DecideRoute(DocumentRun run,WorkflowCondition condition,Candidate[] parents,
        Candidate? inventory,string? sourceWarning)
    {
        JsonElement Review(Candidate parent) => store.Read<BamlCfdReviewResult>(parent.Result!).RawReview;
        if (condition.Kind=="scoreBelow" && condition.Threshold is decimal threshold && inventory!=null)
        {
            if (sourceWarning!=null)
                return new(condition.Kind,false,sourceWarning,Threshold:threshold,Inventory:inventory.Step);
            var assessor = new ComparisonAssessment(store.Read(run.Snapshot!.Text),store.Read(inventory.Raw));
            var score = assessor.Assess(Review(parents[0])).Score;
            bool below = score.HasValue && score.Value<threshold;
            var comparison = below ? "is below" : "meets or exceeds";
            var reason = score==null
                ? FormattableString.Invariant($"No reliable score is available to compare with {threshold:G29}.")
                : FormattableString.Invariant($"Score {score:G29} {comparison} {threshold:G29}.");
            return new(condition.Kind,below,reason,score,threshold,inventory.Step);
        }
        if (condition.Kind!="disagreement")
            throw new InvalidDataException("The saved workflow contains an unsupported condition.");
        // Evidence and printed rows can inform a proposal, but they are
        // partial answers and cannot establish a disagreement.
        var reviews = parents.Where(c=>c.Result!=null).Select(Review).ToArray();
        try
        {
            bool different = WorkflowAgreement.Disagree(reviews);
            return new(condition.Kind,different,different
                ? "The answers disagree on Schedules or Rates." : "The answers agree on Schedules and Rates.");
        }
        catch (InvalidDataException)
        {
            return new(condition.Kind,false,"The answers could not be compared reliably.");
        }
    }

    private static Dictionary<string,JsonElement> FailedSteps(DocumentRun run)
    {
        Dictionary<string,JsonElement> failures = [];
        foreach (var e in run.Events)
        {
            if (e.Kind is not ("Step failed" or "Step completed" or "Abstained")) continue;
            var detail = e.Detail is JsonElement saved ? saved : JsonSerializer.SerializeToElement(e.Detail,Json);
            if (!detail.TryGetProperty("step",out var label) || label.GetString() is not string step) continue;
            if (e.Kind=="Step failed") failures[step]=detail;
            else failures.Remove(step);
        }
        return failures;
    }

    internal static IEnumerable<string> RetryableSteps(DocumentRun run)
    {
        if (run.Status is not ("failed" or "partial") || run.Configuration==null || run.Attempt==null) yield break;
        foreach (var (step,detail) in FailedSteps(run))
            if (step!="baseline" && detail.TryGetProperty("retryable",out var retryable) && retryable.GetBoolean())
                yield return step;
    }

    // Executed in the same transaction as the status change. Keep the prior
    // candidate addressable by its own step key and covered by normal backups.
    internal static void QueueRetry(HistoryStore store,DocumentRun run,string account,string? step,
        string? expectedAttempt,bool confirmCharge)
    {
        if (!confirmCharge) throw HistoryError.Invalid("Confirm the additional provider call before retrying.");
        if (step==null || expectedAttempt==null || expectedAttempt!=run.Attempt || !RetryableSteps(run).Contains(step))
            throw HistoryError.Conflict("The requested step is no longer eligible. Refresh the run.");
        var workflow = store.Read<FrozenWorkflow>(run.Configuration!);
        if (workflow.Id=="baseline" || !workflow.Nodes.Any(n=>n.Id==step))
            throw HistoryError.Conflict("This workflow does not contain the requested operation.");
        var index = run.Candidates.FindIndex(c=>c.Step==step);
        string? archivedAs = null;
        if (index>=0)
        {
            var prior=run.Candidates[index];
            if (prior.Result is string content && (run.Versions.Any(v=>v.Content==content) ||
                store.Read<BamlCfdReviewResult>(content).ValidationError==null))
                throw HistoryError.Conflict("A saved review or successful candidate cannot be retried in place.");
            var prefix = step+"~prior";
            archivedAs = prefix + (1+run.Candidates.Count(c=>c.Step.StartsWith(prefix,StringComparison.Ordinal)));
            run.Candidates[index] = prior with {Step=archivedAs};
        }
        run.Log(account,"Step retry requested",new {step,expectedAttempt,archivedAs,confirmCharge});
    }

    // Independent branches use their own scratch directories and deadlines.
    // Only the attempt-scoped transaction can publish a checkpoint or revision.
    private async Task RunGraph(string account,DocumentRun run,ReviewRun progress,string? key,
        Checkpoint commit,FrozenWorkflow workflow)
    {
        var pending = workflow.Nodes.ToList();
        Dictionary<string,StepOutcome> outcomes = [];
        // Recover an explicitly requested retry even across a restart. Only
        // that operation and its newly unblocked dependents may make calls.
        var request = run.Events.LastOrDefault(e=>e.Kind is "Step retry requested" or "Finished workflow");
        var target = request is {Kind:"Step retry requested", Detail:JsonElement detail}
            ? detail.GetProperty("step").GetString() : null;
        var failures = FailedSteps(run);
        // The inventory is a scheduling dependency only. Never pass its
        // contents or the score to the model as an additional answer.
        var inventoryId = workflow.Nodes.FirstOrDefault(n=>n.Kind=="assessment")?.Id;
        // A reviewer can deliberately rerun the original reading even if
        // somebody reported missing text. Withhold fresh scores in that case.
        string? SourceWarning() => inventoryId!=null &&
            store.Use(account,s=>s.Find<SourceFlag>("flag",run.Snapshot!.Id))!=null
                ? "Score withheld because the prepared text was flagged." : null;
        var dependencies = workflow.Nodes.ToDictionary(n=>n.Id,n=>n.Condition?.Kind=="scoreBelow"
            ? n.Inputs.Append(inventoryId!).ToArray() : n.Inputs);
        HashSet<string> selected = [];
        // Explicit inputs precede their consumers. An inventory is independent
        // and can appear last, so seed it before walking the graph on retry.
        if (target!=null) selected.Add(target);
        foreach (var node in workflow.Nodes)
            if (target==null || dependencies[node.Id].Any(selected.Contains)) selected.Add(node.Id);
        // Only validated, immutable inputs receive a routing decision. A
        // blocked step has none and can be evaluated after its input recovers.
        Dictionary<string,bool> routes = [];
        foreach (var e in run.Events)
            if (e.Kind=="Routing decision" && e.Detail is JsonElement saved)
                routes[saved.GetProperty("step").GetString()!] = saved.GetProperty("run").GetBoolean();
        var publisher = new Lock();
        void Save(Action<DocumentRun> edit,ReviewOutput[]? outputs=null)
        {
            lock (publisher) commit(edit,outputs);
        }
        void RecordRoute(WorkflowNode node,RouteDecision decision) =>
            Save(r=>r.Log("system","Routing decision",new {step=node.Id,decision.Kind,decision.Run,
                decision.Score,decision.Threshold,decision.Reason,node.Inputs,decision.Inventory,r.Attempt,
                version=decision.Kind=="scoreBelow" ? ComparisonAssessment.Version : null}));
        Save(r=>r.Log("system","Running workflow",new {workflow.Id,workflow.Name,workflow.Primary,
            steps=workflow.Nodes.Select(n=>n.Id),
            diagram=workflow.Nodes.Select(n=>new { n.Id,n.Kind,n.Inputs,n.Label }),workflow.Concurrency,workflow.ParallelBaseline,workflow.Catalog}));
        while (pending.Count>0)
        {
            progress.Token.ThrowIfCancellationRequested();
            var ready = pending.Where(n=>dependencies[n.Id].All(outcomes.ContainsKey)).Take(workflow.Concurrency).ToList();
            // The built-in reader keeps the first slot, even when a draft
            // lists it last. Older frozen workflows still run it in isolation.
            if (pending.Find(n=>n.Id=="baseline") is { } baseline)
            {
                ready.Remove(baseline);
                ready = [baseline,..ready.Take(workflow.ParallelBaseline ? workflow.Concurrency-1 : 0)];
            }
            if (ready.Count==0) throw new InvalidDataException("A saved step has no compatible inputs.");
            progress.Begin("Running " + string.Join(", ",ready.Select(n=>n.DisplayName())),1200);
            async Task<StepOutcome> Execute(WorkflowNode node,Task baselineCheckpoint)
            {
                var inputs = node.Inputs.Select(id=>outcomes[id]).ToArray();
                if (node.Kind=="fallback" && inputs[0].Answer!=null)
                    return new StepOutcome(null);
                if (routes.TryGetValue(node.Id,out var allowed) && !allowed)
                    return new StepOutcome(null,Skipped:true);
                if (node.Inputs.FirstOrDefault(id=>outcomes[id].Skipped) is string skipped)
                {
                    RecordRoute(node,new("upstreamSkipped",false,$"Input {workflow.Nodes.First(n=>n.Id==skipped).DisplayName()} was skipped."));
                    return new StepOutcome(null,Skipped:true);
                }
                if (inputs.Any(x=>x.Abstained))
                {
                    Save(r=>r.Log("system","Step skipped after abstention",new {step=node.Id,node.Inputs}));
                    return new StepOutcome(null,Abstained:true);
                }
                if (node.Kind!="fallback" && dependencies[node.Id].Any(id=>outcomes[id].Answer==null || outcomes[id].Problem!=null))
                {
                    const string reason = "A required input failed or needs correction.";
                    Save(r=>r.Log("system","Step blocked",new {step=node.Id,inputs=dependencies[node.Id],reason}));
                    return new StepOutcome(null,reason);
                }
                if (!selected.Contains(node.Id))
                {
                    if (failures.TryGetValue(node.Id,out var failure))
                        return new StepOutcome(null,failure.GetProperty("reason").GetString());
                    if (!run.Candidates.Any(c=>c.Step==node.Id))
                        return new StepOutcome(null,"This operation still needs its own resume or retry.");
                }
                var parents = inputs.Where(x=>x.Answer!=null).Select(x=>x.Answer!).ToArray();
                if (node.Condition is { } condition && !allowed)
                {
                    var inventory = condition.Kind=="scoreBelow" ? outcomes[inventoryId!].Answer : null;
                    var decision = DecideRoute(run,condition,parents,inventory,inventory==null ? null : SourceWarning());
                    RecordRoute(node,decision);
                    if (!decision.Run) return new StepOutcome(null,Skipped:true);
                }
                return await RunNode(account,run,node,parents,workflow,progress.Token,key,Save,baselineCheckpoint);
            }
            var calls = new List<Task<StepOutcome>>();
            Task checkpoint = Task.CompletedTask;
            foreach (var node in ready)
            {
                var call = Execute(node,checkpoint);
                calls.Add(call);
                if (node.Id=="baseline") checkpoint=call;
            }
            var completed = await Task.WhenAll(calls);
            for (int i=0;i<ready.Count;i++)
            {
                outcomes[ready[i].Id] = completed[i];
                pending.Remove(ready[i]);
            }
        }
        var warning = SourceWarning();
        Save(r=>{
            var failed = workflow.Nodes.Where(n=>outcomes[n.Id].Problem!=null).Select(n=>
                $"{n.DisplayName()} ({(n.Required || n.Id==workflow.Primary || workflow.Nodes.First(p=>p.Id==workflow.Primary).Inputs.Contains(n.Id) ? "required" : "optional")}) — {outcomes[n.Id].Problem}").ToList();
            r.Error = failed.Count==0 ? null : string.Join(" ",failed);
            var latest = r.Versions.LastOrDefault();
            if (latest == null)
            {
                r.Status = "failed";
                if (r.Candidates.Any(c=>c.Result!=null))
                    r.Error += " An alternative is available for inspection. The primary result has not been replaced.";
            }
            else if (store.Read<BamlCfdReviewResult>(latest.Content).ValidationError!=null) r.Status = "draft";
            else r.Status = failed.Count>0 ? "partial" : "complete";
            CaptureAssessments(r,warning);
            r.Log("system","Finished workflow",new {r.Status,r.Error});
        });
    }

    private async Task<StepOutcome> RunNode(string account,DocumentRun run,WorkflowNode node,Candidate[] parents,
        FrozenWorkflow workflow,CancellationToken ct,string? key,Checkpoint save,Task baselineCheckpoint)
    {
        var candidate = run.Candidates.SingleOrDefault(c=>c.Step==node.Id);
        var partial = node.Kind is "assessment" or "table" or "evidence";
        var map = node.Kind=="schedules";
        if (candidate != null && run.Events.Any(e=>e.Kind=="Abstained" && e.Detail is JsonElement detail &&
            detail.GetProperty("step").GetString()==node.Id))
            return new(null,Abstained:true);
        if (map && candidate!=null && run.Events.Any(e=>e.Kind=="Step completed" && e.Detail is JsonElement done &&
            done.GetProperty("step").GetString()==node.Id))
            return new(candidate);
        if (candidate != null && (partial || candidate.Result!=null))
        {
            var problem = partial ? null : store.Read<BamlCfdReviewResult>(candidate.Result!).ValidationError;
            return new(candidate,problem);
        }
        var timer = Stopwatch.StartNew();
        var model = node.Model ?? run.Model;
        var scratch = Directory.CreateTempSubdirectory("mr-cfd-step-");
        using var step = new ReviewRun(ct,true);
        JsonElement? usage = null;
        var requested = false;
        try
        {
            if (!active(account)) throw new InvalidOperationException("Account unavailable.");
            store.CheckSpace();
            step.Begin($"Waiting for {model} ({node.DisplayName()})",900);
            if (candidate == null)
            {
                save(r=>r.Log("system","Model requested",new {step=node.Id,model,node.Provider,r.Attempt,node.Kind,node.Inputs,
                    cost="Unknown"}));
                requested = true;
                var (raw,meter) = await RequestStep(run,node,parents,workflow,model,key,scratch.FullName,step);
                usage = meter;
                if (!string.IsNullOrEmpty(key) && raw.Contains(key,StringComparison.Ordinal))
                    throw new InvalidOperationException("The response contains a credential.");
                candidate = new(node.Id,model,store.PutText(raw),null,node.Inputs,timer.ElapsedMilliseconds,
                    run.Snapshot!.Id,node.Kind);
                save(r=>{
                    // Keep every raw answer durable immediately. The baseline
                    // remains the first candidate regardless of response order.
                    if (node.Id=="baseline") r.Candidates.Insert(0,candidate);
                    else r.Candidates.Add(candidate);
                    r.LastCompleted = $"{node.DisplayName()} response";
                    r.Log("system",node.Kind=="independent" ? "First model output" : "Saved step output",
                        new {step=node.Id,model,node.Provider,r.Attempt,usage});
                    if (partial) LogStep(r,node,model,candidate.DurationMs,usage,requested);
                });
            }
            else save(r=>r.Log("system","Resuming saved response",new {step=node.Id,candidate.Raw,r.Attempt}));
            if (partial) return new(candidate);
            if (map)
            {
                CheckScheduleMap(store.Read(candidate.Raw),store.Read(run.Snapshot!.Text));
                save(r=>LogStep(r,node,model,timer.ElapsedMilliseconds,usage,requested));
                return new(candidate);
            }
            step.Begin($"Validating {node.DisplayName()}",120);
            var result = await NormalizeStep(run,node,parents,workflow,model,candidate,scratch.FullName,step);
            // Publish normalized alternatives only after baseline validation
            // or a recorded baseline failure. Waiting is not model work.
            timer.Stop();
            await baselineCheckpoint;
            ct.ThrowIfCancellationRequested();
            if (result==null)
            {
                save(r=>{
                    r.Log("system","Abstained",new {step=node.Id,node.Inputs,r.Attempt,candidate.Raw});
                    LogStep(r,node,model,timer.ElapsedMilliseconds,usage,requested);
                });
                return new(null,Abstained:true);
            }
            var fallback = node.Kind=="fallback" && node.Inputs[0]==workflow.Primary;
            var outputs = node.Id==workflow.Primary || fallback ? await ReviewOutput.Prepare(store,run,result,ct) : null;
            var complete = candidate with {Result=outputs is {Length:1} ? outputs[0].Content : store.Put(result)};
            save(r=>{
                var index = r.Candidates.FindIndex(c=>c.Step==node.Id);
                r.Candidates[index] = complete;
                r.LastCompleted = $"{node.DisplayName()} validation";
                r.Log("system","Validation",new {step=node.Id,result.ValidationError});
                var published = outputs!=null && r.Head==null;
                LogStep(r,node,model,timer.ElapsedMilliseconds,usage,requested,result.ValidationError,
                    !published && result.ValidationError!=null);
                if (published)
                {
                    var label = fallback ? "Configured fallback" : result.ValidationError==null ? "Original review" : "Original draft";
                    r.Versions.Add(new(NewId(),outputs![0].Content,DateTimeOffset.UtcNow,"system",label));
                    r.Log("system",label,new {step=node.Id},r.Head);
                }
                else if (result.ValidationError==null)
                {
                    r.Log("system",node.Kind is "independent" or "rates" ? "Alternative available" : "Proposal available",
                        new {step=node.Id,node.Inputs,result.QuoteMismatchCount,result.InvalidEvidencePageCount},r.Head);
                }
            },outputs);
            return new(complete,result.ValidationError);
        }
        catch (Exception ex) when (!ct.IsCancellationRequested && ex is not IOException and not SqliteException
            and not HistoryError { Status:507 })
        {
            string reason = ex switch {
                TimeoutException or OperationCanceledException => "Call timed out. Charge unknown.",
                HistoryError or InvalidOperationException or InvalidDataException => ex.Message,
                _ => "The provider response or operation failed. Inspect the input before retrying."
            };
            if (!string.IsNullOrEmpty(key)) reason = reason.Replace(key,"[redacted]");
            save(r=>LogStep(r,node,model,timer.ElapsedMilliseconds,usage,requested,reason,true));
            return new(null,reason);
        }
        finally { scratch.Delete(true); }
    }

    private static void LogStep(DocumentRun run,WorkflowNode node,string model,long durationMs,
        JsonElement? usage,bool requested,string? reason=null,bool retryable=false)
    {
        run.Log("system",reason==null ? "Step completed" : "Step failed",
            new {step=node.Id,model,node.Provider,run.Attempt,durationMs,usage,requested,
                cost=requested ? (object)"Unknown" : 0,reason,
                retryable=retryable && node.Id!="baseline"});
    }

    private async Task<(string Value,JsonElement? Usage)> RequestStep(DocumentRun run,WorkflowNode node,
        Candidate[] parents,FrozenWorkflow workflow,string model,string? key,string directory,ReviewRun step)
    {
        var ct = step.Token;
        var snapshot = run.Snapshot!;
        var source = store.Read(snapshot.Text);
        if (source.Length > 400_000) throw HistoryError.Invalid("The prepared RMA exceeds the model input limit.");
        if (node.Kind is "schedules" or "rates" or "independent" or "fallback" or "refinement" or "reconciliation")
            source = DebtResults.WithScheduleHint(source,run.DebtIds.Length);
        var prompt = workflow.Prompts.GetValueOrDefault(node.Prompt ?? "baseline");
        BamlCfdReviewResult Input() => store.Read<BamlCfdReviewResult>(parents[0].Result!);
        switch (node.Kind)
        {
            case "schedules":
                return await WorkflowBaml.Metered("RunSchedules",new {
                    guidance=node.Guidance ?? "",rma_text=source,model},key,ct);
            case "rates":
                return await WorkflowBaml.Metered("RunRates",new {instructions=prompt!.Instructions,
                    rules=prompt.Rules,schedule_map=store.Read<JsonElement>(parents.Single().Raw),rma_text=source,model},key,ct);
            case "independent" when node.Id == "baseline":
                var path = Path.Combine(directory,"source.txt");
                await File.WriteAllTextAsync(path,source,ct);
                return (await BamlCfdReviewRunner.ExtractModelAsync(directory,path,source,model,key,ct,step),null);
            case "independent":
            case "fallback":
                return await WorkflowBaml.Metered("RunConfigured",new {instructions=prompt!.Instructions,
                    rules=prompt.Rules,rma_text=source,model},key,ct);
            case "refinement":
            case "reconciliation":
                var responses = parents.Select(c=>new {
                    c.Kind,
                    answer=c.Result==null ? store.Read<JsonElement>(c.Raw) : store.Read<BamlCfdReviewResult>(c.Result).RawReview
                });
                return await WorkflowBaml.Metered("RunProposal",new {instructions=prompt!.Instructions,
                    rules=prompt.Rules,rma_text=source,candidates=Encode(responses),task=node.Kind,model},key,ct);
            case "assessment":
                return await WorkflowBaml.Metered("RunInventory",new {rma_text=source,model},key,ct);
            case "index":
                return await IndexRefinement.RequestAsync(FrozenCatalog(workflow),Input(),source,model,key,ct);
            case "evidence":
                return await WorkflowProviders.EvidenceAsync(node,Input(),source,model,key,ct);
            case "table":
                var pages = store.Read<JsonElement>(snapshot.Metadata).GetProperty("pdf_page_count").GetInt32();
                return await WorkflowProviders.TableAsync(node,store.Verify(run.Pdf!),pages,source,model,key,ct);
            default: throw HistoryError.Invalid("Unknown workflow operation.");
        }
    }

    // A map is only a lead for the Rate reader. Keep a failed response for
    // inspection, but never forward an empty or ungrounded map as evidence.
    private static void CheckScheduleMap(string raw,string source)
    {
        const string invalid = "Schedule discovery needs a levy, coverage and a quote from the cited page for each Schedule.";
        if (raw.Length>100_000) throw new InvalidDataException("The Schedule map exceeds the input limit.");
        var map = Decode<JsonElement>(raw);
        if (!map.TryGetProperty("schedules",out var rows) || rows.ValueKind!=JsonValueKind.Array ||
            rows.GetArrayLength()==0) throw new InvalidDataException(invalid);
        static string Clean(string text) => Regex.Replace(text.Trim(),@"\s+"," ");
        var parts = Regex.Split(source,@"(?m)^<<<PAGE (\d+)>>>\r?$");
        Dictionary<int,string> pages = [];
        for (int i=1;i<parts.Length;i+=2)
            if (!int.TryParse(parts[i],out var page) || !pages.TryAdd(page,Clean(parts[i+1])))
                throw new InvalidDataException("The prepared text has ambiguous page labels.");
        foreach (var row in rows.EnumerateArray())
        {
            if (string.IsNullOrWhiteSpace(row.GetProperty("levy").GetString()) ||
                string.IsNullOrWhiteSpace(row.GetProperty("coverage").GetString()) ||
                !pages.TryGetValue(row.GetProperty("page").GetInt32(),out var text) ||
                row.GetProperty("quote").GetString() is not string quote || string.IsNullOrWhiteSpace(quote) ||
                !text.Contains(Clean(quote),StringComparison.Ordinal))
                throw new InvalidDataException(invalid);
        }
    }

    private IndexCatalog? FrozenCatalog(FrozenWorkflow workflow) =>
        workflow.Catalog == null ? null : store.Read<IndexCatalog>(workflow.Catalog);

    private async Task<BamlCfdReviewResult?> NormalizeStep(DocumentRun run,WorkflowNode node,Candidate[] parents,
        FrozenWorkflow workflow,string model,Candidate candidate,string directory,ReviewRun progress)
    {
        var raw = store.Read(candidate.Raw);
        var text = store.Read(run.Snapshot!.Text);
        if (node.Kind=="index")
            return await IndexRefinement.ApplyAsync(store.Read<BamlCfdReviewResult>(parents[0].Result!),
                text,store.Read(run.Snapshot.Metadata),raw,FrozenCatalog(workflow),workflow.Catalog,model,progress.Token);
        if (node.Kind is "refinement" or "reconciliation")
        {
            var proposal = Decode<JsonElement>(raw);
            var review = proposal.GetProperty("review");
            if (review.ValueKind==JsonValueKind.Null) return null;
            raw = review.GetRawText();
        }
        await File.WriteAllTextAsync(Path.Combine(directory,"source.txt"),text,progress.Token);
        return await Validate(run,directory,raw,progress,model);
    }
}
