using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;
using static MelloRoos.Web.History.HistoryStore;

namespace MelloRoos.Web.History;

internal sealed record PromptText(string Instructions,string Rules);
internal sealed record WorkflowCondition(string Kind,decimal? Threshold = null);
// All text readers in one run share the same immutable, page-labelled source.
// Omit unset optional fields so loading old workflows preserves their JSON.
internal sealed record PageReading(bool ForceOcr = false,
    int OcrBelowChars = CfdReviewSourcePreparation.DefaultOcrBelowChars,bool Reuse = true);
internal sealed record WorkflowNode(string Id,string Kind,string[] Inputs,string Provider = "openai",
    string? Model = null,string? Prompt = null,bool Required = false,WorkflowCondition? Condition = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Label = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Guidance = null)
{
    // Keep technical step IDs in structured audit fields, out of progress
    // messages. Clients can still distinguish repeated tasks by their edges.
    internal string DisplayName() => !string.IsNullOrWhiteSpace(Label) ? Label.Trim() : Kind switch {
        "independent" => Id=="baseline" ? "Baseline" : "RMA reader",
        "schedules" => "Schedule map", "rates" => "Staged extraction",
        "refinement" => "Answer review", "reconciliation" => "Combined answer",
        "index" => "Index review", "table" => "Printed rows", "evidence" => "Charge check",
        "fallback" => "Fallback", "assessment" => "Evidence inventory", _ => "Step"
    };
}
internal sealed record WorkflowContent(PromptText? Prompt = null,WorkflowNode[]? Nodes = null,
    string? Primary = null,int Concurrency = 2,bool ParallelBaseline = false,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] PageReading? Pages = null);
internal sealed record WorkflowVersion(string Id,string Kind,string Name,string By,DateTimeOffset At,
    string Origin,string Summary,WorkflowContent Content,string Engine,string? BasedOn);
internal sealed record WorkflowEdit(string Kind,string Name,string? Expected,string? ExpectedDefault,
    WorkflowContent Content,string Summary = "",string Origin = "reviewer",string? BasedOn = null);
internal sealed record WorkflowSwitch(string Kind,string Id,string? ExpectedDefault);
internal sealed record WorkflowAudit(string Kind,string Action,string? Previous,string Current,string By,
    DateTimeOffset At,string Summary,string Origin);
internal sealed record FrozenWorkflow(string Id,string Name,string Primary,WorkflowNode[] Nodes,
    int Concurrency,Dictionary<string,PromptText> Prompts,string? Catalog,string? Preparation = null,
    bool ParallelBaseline = false,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] PageReading? Pages = null);
internal sealed record PromptPreview(PromptText Prompt,string? RunId = null);
internal sealed record PromptReplay(string RunId,string Step);
internal sealed record PromptSuggestion(PromptText Prompt,string Request,string Model,bool Confirm,
    string? RunId = null);

internal sealed partial class HistoryApi
{
    private const string Published = "workflow-version";
    private const string Draft = "workflow-draft";
    private const string Default = "workflow-default";
    private static readonly Lazy<PromptText> OriginalPrompt = new(LoadOriginalPrompt);

    private static PromptText LoadOriginalPrompt()
    {
        // Keep one source of truth. Fail closed if the compiled template changes.
        var source = File.ReadAllText(Path.Combine(AppContext.BaseDirectory,"baml_src","cfd_rate_extract_prompt.baml"))
            .ReplaceLineEndings("\n");
        var parts = source.Split(["prompt: " + (char)96 + "\n","$"+"{ctx.output_format()}","RMA text: $"+"{rma_text}"],
            StringSplitOptions.None);
        if (parts.Length != 4) throw new InvalidOperationException("Update the prompt template adapter.");
        static string Clean(string block) => string.Join('\n',block.Split('\n').Select(
            line=>line.StartsWith("        ") ? line[8..] : line)).Trim();
        return new(Clean(parts[1]),Clean(parts[2]));
    }

    private void MapWorkflows(RouteGroupBuilder group)
    {
        group.MapGet("/workflows",(HttpContext ctx)=>store.Use(Account(ctx),s=>new {
            original = OriginalPrompt.Value, engine = HistoryWorker.Engine,
            connectors = new { jev=WorkflowProviders.Enabled("jev"),clairic=WorkflowProviders.Enabled("clairic"),
                catalog=!string.IsNullOrWhiteSpace(Environment.GetEnvironmentVariable("MELLOROOS_INDEX_CATALOG_PATH")) },
            versions = s.All<WorkflowVersion>(Published),
            drafts = s.All<WorkflowVersion>(Draft).ToDictionary(v=>v.Kind),
            defaults = new { prompt=s.Find<string>(Default,"prompt"),workflow=s.Find<string>(Default,"workflow") },
            audit = s.All<WorkflowAudit>("workflow-audit")
        }));
        group.MapGet("/runs/{id}/workflow",(string id,HttpContext ctx)=>{
            var run = store.Get(Account(ctx),id);
            return run.Configuration == null ? Baseline() : store.Read<FrozenWorkflow>(run.Configuration);
        });
        group.MapGet("/runs/{id}/workflow-result",(string id,HttpContext ctx)=>{
            var account=Account(ctx);
            var run=store.Get(account,id);
            var first=PrimaryCandidate(run);
            // Reuse the captured estimates. Never expose SQL or pair a human
            // revision, an imported review or a recovery with a blind trial.
            var estimates=new List<object>();
            var unavailable=new List<string>();
            foreach (var candidate in run.Candidates.Where(c=>c.Assessment!=null))
            {
                try
                {
                    var saved=store.Read<CapturedAssessment>(candidate.Assessment!);
                    var value=saved.Estimate;
                    estimates.Add(new { candidate.Step, saved.Version, saved.Model, value.Score,
                        value.MaterialConcerns, value.Gaps, facts=value.Facts.Length });
                }
                catch (Exception ex) when (MissingAssessmentData(ex))
                { unavailable.Add(candidate.Step); }
            }
            var flag=run.Snapshot==null ? null : store.Use(account,s=>s.Find<SourceFlag>("flag",run.Snapshot.Id));
            var original=first is { Kind:"independent" or "rates",Result:not null }
                ? store.Read<BamlCfdReviewResult>(first.Result).RawReview : (JsonElement?)null;
            return new { original, estimates, unavailable, flag };
        });
        group.MapPost("/workflows/draft",(WorkflowEdit edit,HttpContext ctx)=>SaveDraft(Account(ctx),edit));
        group.MapPost("/workflows/publish",(WorkflowSwitch input,HttpContext ctx)=>Switch(Account(ctx),input,true));
        group.MapPost("/workflows/restore",(WorkflowSwitch input,HttpContext ctx)=>Switch(Account(ctx),input,false));
        group.MapPost("/workflows/preview",PreviewPrompt);
        group.MapPost("/workflows/replay",ReplayPrompt);
        group.MapPost("/workflows/suggest",SuggestPrompt);
    }

    private static void CheckKind(string kind)
    {
        if (kind is not ("prompt" or "workflow")) throw HistoryError.Invalid("Choose a prompt or workflow.");
    }

    private WorkflowVersion SaveDraft(string account,WorkflowEdit edit)
    {
        CheckKind(edit.Kind);
        if (edit.Content == null || edit.Name is not {Length: >0 and <=120} ||
            edit.Summary is not {Length: <=1000} || edit.Origin is not ("reviewer" or "agent") ||
            Encode(edit.Content).Length > 250_000)
            throw HistoryError.Invalid("Check the title, origin, summary and draft size.");
        ValidateDraftShape(edit.Kind,edit.Content);
        return store.Use(account,s=>{
            var prior = s.Find<WorkflowVersion>(Draft,edit.Kind);
            if (prior?.Id != edit.Expected || edit.ExpectedDefault != s.Find<string>(Default,edit.Kind))
                throw HistoryError.Conflict("Another session changed the shared draft or default. Compare before reapplying.");
            var draft = new WorkflowVersion(NewId(),edit.Kind,edit.Name,account,DateTimeOffset.UtcNow,
                edit.Origin,edit.Summary,edit.Content,HistoryWorker.EngineFor(edit.Kind=="workflow" ? edit.Content.Nodes : null),edit.BasedOn);
            s.Set(Draft,edit.Kind,draft);
            return draft;
        },true);
    }

    // Empty text and unfinished connections are editable. A malformed shared
    // draft must never make the editor unusable for the rest of the account.
    private static void ValidateDraftShape(string kind,WorkflowContent content)
    {
        if (kind=="prompt")
        {
            if (content.Prompt is not {Instructions:not null,Rules:not null})
                throw HistoryError.Invalid("Include both instruction and domain rule text, even when blank.");
            return;
        }
        if (content.Nodes is not { Length: <=32 } || content.Concurrency is <1 or >4)
            throw HistoryError.Invalid("Include a list of up to 32 steps and choose 1–4 concurrent calls.");
        CheckStepSettings(content);
        var ids = new HashSet<string>();
        foreach (var node in content.Nodes)
            if (node?.Id==null || !Regex.IsMatch(node.Id,@"\A[a-z][a-z0-9_-]{0,39}\z") ||
                !ids.Add(node.Id) || node.Kind is not ("independent" or "fallback" or "table" or "assessment"
                    or "index" or "refinement" or "evidence" or "reconciliation" or "schedules" or "rates") ||
                node.Provider is not ("openai" or "jev" or "clairic") ||
                node.Inputs is not { Length: <=32 } || node.Inputs.Any(string.IsNullOrWhiteSpace))
                throw HistoryError.Invalid("Each step needs a unique name, known task and provider, and an input list.");
    }

    private static void CheckStepSettings(WorkflowContent content)
    {
        if (content.Pages?.OcrBelowChars is <1 or >5000)
            throw HistoryError.Invalid("Choose an OCR threshold between 1 and 5,000 non-space characters per page.");
        if (content.Nodes!.Any(n=>n?.Guidance!=null && (n.Kind!="schedules" || n.Guidance.Length>4000)))
            throw HistoryError.Invalid("Only Schedule discovery accepts guidance, up to 4,000 characters.");
        if (content.Nodes!.Any(n=>n?.Label is { } label && (label.Length>60 || label.Any(char.IsControl))))
            throw HistoryError.Invalid("Use up to 60 characters on one line for a step name.");
    }

    private WorkflowVersion Switch(string account,WorkflowSwitch input,bool publish)
    {
        CheckKind(input.Kind);
        return store.Use(account,s=>{
            var previous = s.Find<string>(Default,input.Kind);
            if (previous != input.ExpectedDefault)
                throw HistoryError.Conflict("The shared default changed. Review the new version and try again.");
            var version = s.Find<WorkflowVersion>(publish ? Draft : Published,publish ? input.Kind : input.Id)
                ?? throw HistoryError.Missing();
            if (version.Kind != input.Kind || version.Id != input.Id)
                throw HistoryError.Conflict("The shared draft changed. Compare both drafts before publishing.");
            CheckVersion(version);
            if (version.Kind == "prompt") CheckPrompt(version.Content.Prompt);
            else ValidateGraph(s,version);
            if (publish)
            {
                version = version with { Id=NewId(), At=DateTimeOffset.UtcNow, By=account };
                s.Set(Published,version.Id,version);
            }
            s.Set(Default,input.Kind,version.Id);
            s.Set("workflow-audit",NewId(),new WorkflowAudit(input.Kind,publish ? "Published" : "Restored",
                previous,version.Id,account,DateTimeOffset.UtcNow,version.Summary,version.Origin));
            return version;
        },true);
    }

    private static void CheckVersion(WorkflowVersion version)
    {
        if (version.Engine=="unavailable" || version.Engine != HistoryWorker.EngineFor(version.Kind=="workflow" ? version.Content.Nodes : null))
            throw HistoryError.Invalid("This version requires an earlier engine. Load a copy into a new draft to migrate.");
    }

    private static PromptText CheckPrompt(PromptText? prompt)
    {
        if (prompt == null || string.IsNullOrWhiteSpace(prompt.Instructions) || string.IsNullOrWhiteSpace(prompt.Rules)
            || prompt.Instructions.Length + prompt.Rules.Length > 100_000)
            throw HistoryError.Invalid("Provide both instructions and domain rules within 100,000 characters.");
        return prompt;
    }

    private static bool ValidModel(string? model) =>
        model != null && Regex.IsMatch(model,@"\A[A-Za-z0-9][A-Za-z0-9._:-]{0,199}\z");

    internal static FrozenWorkflow Baseline() => new("baseline","Original baseline","baseline",
        [new("baseline","independent",[],Required:true)],1,new() { ["baseline"]=OriginalPrompt.Value },null);

    private static FrozenWorkflow ValidateGraph(HistorySession s,WorkflowVersion version)
    {
        var content = version.Content;
        if (content.Nodes is not { Length: >0 and <=32 } || content.Concurrency is <1 or >4)
            throw HistoryError.Invalid("Choose 1–32 steps and 1–4 parallel calls.");
        CheckStepSettings(content);
        var inventories = content.Nodes.Count(n=>n?.Kind=="assessment");
        var seen = new Dictionary<string,string>();
        var prompts = new Dictionary<string,PromptText> {["baseline"]=OriginalPrompt.Value};
        foreach (var node in content.Nodes)
        {
            if (node == null || node.Id == null || !Regex.IsMatch(node.Id,@"\A[a-z][a-z0-9_-]{0,39}\z")
                || seen.ContainsKey(node.Id) || node.Inputs == null || node.Inputs.Any(x=>x==null || !seen.ContainsKey(x))
                || node.Inputs.Distinct().Count() != node.Inputs.Length)
                throw HistoryError.Invalid("Use unique step names and distinct inputs from earlier steps.");
            if (node.Provider switch {
                "openai" => node.Model != null && !ValidModel(node.Model),
                "jev" => node.Kind != "evidence" || node.Model is not ("jev-1.14.0" or "jev-1.16.0"),
                "clairic" => node.Kind != "table" || node.Model != "clairic",
                _ => true
            }) throw HistoryError.Invalid($"{node.DisplayName()} has an incompatible provider or model.");
            var kinds = node.Inputs.Select(id=>seen[id]).ToArray();
            var full = kinds.Count(k=>k is "independent" or "rates" or "refinement" or "reconciliation" or "index");
            bool compatible = node.Kind switch {
                "independent" or "table" or "assessment" or "schedules" => kinds.Length == 0,
                "rates" => kinds.Length == 1 && kinds[0] == "schedules",
                "fallback" => kinds.Length == 1 && kinds[0] is "independent" or "rates",
                "index" or "refinement" or "evidence" => kinds.Length == 1 && full == 1,
                "reconciliation" => kinds.Length >= 2 && full >= 1 &&
                    kinds.All(k=>k is not ("assessment" or "fallback" or "schedules")),
                _ => false
            };
            if (!compatible || node.Id == "baseline" && (node.Kind != "independent" ||
                node.Model != null || node.Prompt is not (null or "baseline")))
                throw HistoryError.Invalid($"Check the inputs for {node.DisplayName()}. Connect Rates to one Schedule map and reviews to complete answers. Keep the original baseline unchanged.");
            switch (node.Condition)
            {
                case null:
                    break;
                case { Kind:"scoreBelow" } when node.Kind is "index" or "refinement":
                    if (node.Condition.Threshold is not (>=0 and <=100))
                        throw HistoryError.Invalid($"Set a score threshold from 0 to 100 for {node.DisplayName()}.");
                    if (inventories!=1)
                        throw HistoryError.Invalid($"Include exactly one independent inventory to score the input for {node.DisplayName()}.");
                    break;
                case { Kind:"disagreement", Threshold:null } when node.Kind=="reconciliation":
                    if (full<2)
                        throw HistoryError.Invalid($"Connect at least two complete answers to compare for {node.DisplayName()}.");
                    break;
                default:
                    throw HistoryError.Invalid($"Choose a supported condition for {node.DisplayName()}.");
            }
            if (node.Prompt is string pin && pin != "baseline")
            {
                if (node.Kind is not ("independent" or "rates" or "refinement" or "reconciliation" or "fallback"))
                    throw HistoryError.Invalid($"The {node.Kind} step cannot use an extraction prompt.");
                var prompt = s.Find<WorkflowVersion>(Published,pin) ?? throw HistoryError.Invalid("Missing pinned prompt.");
                if (prompt.Kind != "prompt") throw HistoryError.Invalid("Select a published extraction prompt.");
                CheckVersion(prompt);
                prompts[pin] = CheckPrompt(prompt.Content.Prompt);
            }
            seen[node.Id] = node.Kind;
        }
        if (content.Primary == null || seen.GetValueOrDefault(content.Primary) is not ("independent" or "rates"))
            throw HistoryError.Invalid("Choose a combined or staged extraction as the primary result.");
        if (content.Nodes.Where(n=>n.Kind=="fallback").GroupBy(n=>n.Inputs[0]).Any(g=>g.Count()>1))
            throw HistoryError.Invalid("Configure at most one fallback per extraction.");
        return new(version.Id,version.Name,content.Primary,content.Nodes,content.Concurrency,prompts,null,
            ParallelBaseline:content.ParallelBaseline,Pages:content.Pages);
    }

    private string? FreezeWorkflow(string account,string? selection,bool authorizeExternal)
    {
        // A future release may change the built-in prompt. Retain the exact
        // instructions and rules that the original run used, like any other graph.
        string Freeze(FrozenWorkflow workflow) => store.Put(workflow with {Preparation=HistoryWorker.PreparationFor(workflow.Pages)});
        if (selection is null or "baseline") return Freeze(Baseline());
        if (selection.StartsWith("saved:",StringComparison.Ordinal))
        {
            var prior = store.Get(account,selection[6..]);
            var saved = prior.Configuration == null ? Baseline() : store.Read<FrozenWorkflow>(prior.Configuration);
            if (prior.Engine=="unavailable" || prior.Engine != HistoryWorker.EngineFor(saved.Nodes))
                throw HistoryError.Invalid("The saved workflow is incompatible. Select a current version.");
            RequireAuthorization(saved,authorizeExternal);
            return Freeze(saved);
        }
        var frozen = store.Use(account,s=>{
            var prompt = selection.StartsWith("prompt:",StringComparison.Ordinal);
            var draft = prompt || selection.StartsWith("draft:",StringComparison.Ordinal);
            var version = draft ? s.Find<WorkflowVersion>(Draft,prompt ? "prompt" : "workflow")
                : s.Find<WorkflowVersion>(Published,selection);
            if (version == null || version.Id != selection[(selection.IndexOf(':')+1)..])
                throw HistoryError.Conflict("The selected configuration is missing or has changed. Review it before running.");
            CheckVersion(version);
            if (prompt)
            {
                var text = CheckPrompt(version.Content.Prompt);
                return new FrozenWorkflow(selection,version.Name,"trial",
                    [new("trial","independent",[],Prompt:version.Id,Required:true)],1,
                    new(){[version.Id]=text},null);
            }
            if (version.Kind != "workflow") throw HistoryError.Invalid("Select a workflow.");
            return ValidateGraph(s,version) with { Id=selection };
        });
        RequireAuthorization(frozen,authorizeExternal);
        if (frozen.Nodes.Any(n=>n.Kind=="index"))
            frozen = frozen with { Catalog=IndexRefinement.PinCatalog(store) };
        return Freeze(frozen);
    }

    private static void RequireAuthorization(FrozenWorkflow workflow,bool authorized)
    {
        if (!authorized && workflow.Nodes.Any(n=>n.Provider!="openai"))
            throw new HistoryError(403,"Confirm external providers for this submission first.");
        foreach (var provider in workflow.Nodes.Select(n=>n.Provider).Distinct())
            WorkflowProviders.CheckAvailable(provider);
    }

    private async Task<IResult> PreviewPrompt(PromptPreview input,HttpContext ctx)
    {
        var prompt = CheckPrompt(input.Prompt);
        var source = "[Select a saved RMA to preview the prepared text here.]";
        if (input.RunId != null)
        {
            var run = store.Get(Account(ctx),input.RunId);
            if (run.Snapshot == null) throw HistoryError.Invalid("Original prepared text unavailable.");
            source = DebtResults.WithScheduleHint(store.Read(run.Snapshot.Text),run.DebtIds.Length);
        }
        try
        {
            var rendered = await WorkflowBaml.InvokeAsync("PreviewConfigured",new {
                instructions = prompt.Instructions, rules = prompt.Rules, rma_text = source
            },null,ctx.RequestAborted);
            return Results.Ok(new {rendered=Decode<string>(rendered)});
        }
        catch (Exception e) when (e is TimeoutException or InvalidOperationException)
        { throw HistoryError.Invalid("Could not render this template. Check the BAML installation and inputs."); }
    }

    private async Task<IResult> ReplayPrompt(PromptReplay input,HttpContext ctx)
    {
        var run = store.Get(Account(ctx),input.RunId);
        var answer = run.Candidates.FirstOrDefault(c=>c.Step==input.Step) ?? throw HistoryError.Missing();
        if (answer.Kind is not ("independent" or "rates" or "fallback"))
            throw HistoryError.Invalid("Replay requires the first answer of a full extraction.");
        try
        {
            var parsed = await WorkflowBaml.InvokeAsync("ReplayConfigured",new { reply=store.Read(answer.Raw) },
                null,ctx.RequestAborted);
            return Results.Ok(Decode<JsonElement>(parsed));
        }
        catch (Exception e) when (e is TimeoutException or InvalidOperationException)
        { throw HistoryError.Invalid("The saved answer could not be parsed with this schema."); }
    }

    private async Task<IResult> SuggestPrompt(PromptSuggestion input,HttpContext ctx)
    {
        if (!input.Confirm || !ValidModel(input.Model) || string.IsNullOrWhiteSpace(input.Request)
            || input.Request.Length > 4000)
            throw HistoryError.Invalid("Confirm the model call and supply a request under 4,000 characters.");
        var prompt = CheckPrompt(input.Prompt);
        var example = "";
        if (input.RunId != null)
        {
            var run = store.Get(Account(ctx),input.RunId);
            var original = run.Versions.FirstOrDefault();
            if (original == null) throw HistoryError.Invalid("The selected run has no saved review.");
            example = Encode(new {
                first = store.Read<BamlCfdReviewResult>(original.Content).RawReview,
                latest = store.Read<BamlCfdReviewResult>(run.Revision(null).Content).RawReview
            });
        }
        try
        {
            var (raw,usage) = await WorkflowBaml.Metered("RunSuggestion",new {
                instructions=prompt.Instructions, rules=prompt.Rules, request=input.Request,
                example, model=input.Model
            },null,ctx.RequestAborted);
            return Results.Ok(new { suggestions=Decode<JsonElement>(raw),usage });
        }
        catch (Exception e) when (e is TimeoutException or InvalidOperationException)
        { throw HistoryError.Invalid("The suggestion failed. Usage and cost may be unknown."); }
    }
}
