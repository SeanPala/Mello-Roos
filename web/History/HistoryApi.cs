using System.Security.Cryptography;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.Data.Sqlite;
using static MelloRoos.Web.History.HistoryStore;

namespace MelloRoos.Web.History;

internal sealed record Submission(Guid SubmissionId, string Model, bool Personal, DocumentInput[] Items, string? Workflow = null, bool AuthorizeExternal = false);
internal sealed record Manifest(string Batch,string RequestHash);
internal sealed record RunAction(string Action, string? ApiKey = null, string? Reason = null,
    string? Step = null, string? ExpectedAttempt = null, bool ConfirmCharge = false);
internal sealed partial class HistoryApi
{
    internal readonly HistoryStore store;
    private readonly HistoryWorker worker;
    private readonly ServerRmaLibrary? library;
    private readonly Func<string,int?,int?,CancellationToken,Task<FolderRma?>> matchLibraryPdf;
    private readonly Func<HttpRequest,bool> secure;
    private readonly bool readOnly;
    internal HistoryApi(HistoryStore store, HistoryWorker worker, ServerRmaLibrary? library,
        Func<string,int?,int?,CancellationToken,Task<FolderRma?>> matchLibraryPdf, Func<HttpRequest,bool> secure, bool readOnly)
    {
        this.store = store;
        this.worker = worker;
        this.library = library;
        this.matchLibraryPdf = matchLibraryPdf;
        this.secure = secure;
        this.readOnly = readOnly;
    }
    internal static string Account(HttpContext ctx) => ctx.User.Identity?.Name ?? "";
    public void Map(WebApplication app)
    {
        var group = app.MapGroup("/api/history");
        group.AddEndpointFilter(async (context,next)=>{
            var http = context.HttpContext;
            http.Response.Headers.CacheControl = "private, no-store";
            http.Response.Headers["X-Content-Type-Options"] = "nosniff";
            try
            {
                if (http.Request.Method != "GET")
                {
                    if (readOnly) throw new HistoryError(503,"History is currently read-only.");
                    if (http.Request.Headers.Origin.Count > 0 &&
                        !string.Equals(http.Request.Headers.Origin.ToString(), $"{http.Request.Scheme}://{http.Request.Host}",StringComparison.OrdinalIgnoreCase))
                        throw new HistoryError(403,"Use this application to change history.");
                    store.CheckSpace();
                }
                return await next(context);
            }
            catch (HistoryError e) { return Results.Json(new {error=e.Message},statusCode:e.Status); }
            catch (FileNotFoundException)
            { return Results.Json(new {error="Saved file unavailable. Check history storage and backups."},statusCode:503); }
            catch (Exception e) when (e is ArgumentException or JsonException or InvalidDataException)
            { return Results.BadRequest(new {error="Invalid input or damaged artifact. Verify the source and try again."}); }
            catch (Exception e) when (e is IOException or SqliteException or UnauthorizedAccessException)
            {
                app.Logger.LogWarning("History storage failure ({Type})",e.GetType().Name);
                return Results.Json(new {error="History storage unavailable. Check disk space and backups. Changes have not been confirmed."},statusCode:507);
            }
        });
        group.MapGet("/status",()=>new {readOnly, lowSpace=store.LowSpace});
        group.MapGet("/library-identity",(string path)=> {
            using var file = LibraryFile(path).OpenRead();
            return new {digest=Convert.ToHexString(SHA256.HashData(file))};
        });
        group.MapPost("/batches",(Submission input,HttpContext ctx)=>Submit(Account(ctx),input));
        group.MapGet("/batches/{id}",(string id,HttpContext ctx)=>{
            var runs = store.Use(Account(ctx),s=>s.List(id));
            if (runs.Count == 0) throw HistoryError.Missing();
            return new {batch=id,runs};
        });
        group.MapPost("/runs/{id}/upload",Upload);
        group.MapPost("/runs/{id}/action",Act);
        group.MapGet("/runs",(HttpContext ctx,bool? compact)=>{
            var runs=store.Use(Account(ctx),s=>s.List());
            return compact==true ? Results.Ok(runs.Select(ListItem)) : Results.Ok(runs);
        });
        group.MapGet("/summaries",(HttpContext ctx,string ids)=>Summaries(Account(ctx),ids));
        group.MapGet("/runs/{id}",(string id,HttpContext ctx)=>{
            var account = Account(ctx);
            var run = store.Get(account,id);
            var flag = run.Snapshot is null ? null : store.Use(account,s=>s.Find<SourceFlag>("flag",run.Snapshot.Id));
            return new {run,flag,progress=worker.Progress(account,id),lowSpace=store.LowSpace,
                retryableSteps=HistoryWorker.RetryableSteps(run)};
        });
        group.MapGet("/runs/{id}/pdf",(string id,HttpContext ctx)=>{
            var run = store.Get(Account(ctx),id);
            return Results.File(store.Verify(run.Pdf ?? throw HistoryError.Missing()),"application/pdf",enableRangeProcessing:true);
        });
        group.MapGet("/runs/{id}/text",(string id,HttpContext ctx)=>{
            var account = Account(ctx);
            var snapshot = store.Get(account,id).Snapshot ?? throw HistoryError.Missing();
            var flag = store.Use(account,s=>s.Find<SourceFlag>("flag",snapshot.Id));
            return new {text=store.Read(snapshot.Text),metadata=store.Read<JsonElement>(snapshot.Metadata),flag};
        });
        group.MapGet("/runs/{id}/candidates/{step}",(string id,string step,HttpContext ctx)=>{
            var run = store.Get(Account(ctx),id);
            var candidate = run.Candidates.FirstOrDefault(c=>c.Step==step) ?? throw HistoryError.Missing();
            var raw = store.Read(candidate.Raw);
            object answer;
            try { answer = Decode<JsonElement>(raw); } catch (JsonException) { answer = raw; }
            return new { candidate,raw=answer,result=candidate.Result == null ? null : RedactSql(run,store.Read<BamlCfdReviewResult>(candidate.Result)) };
        });
        MapReviews(group);
        MapWorkflows(group);
        MapComparisons(group);
    }

    private FileInfo LibraryFile(string path)
    {
        if (library == null) throw new HistoryError(503,"Library unavailable.");
        try
        {
            var file = library.Pdf(path);
            if (file.Length is 0 or > 200L*1024*1024) throw HistoryError.Invalid("Choose a PDF under 200 MB.");
            return file;
        }
        catch (Exception e) when (e is IOException or ArgumentException or UnauthorizedAccessException)
        { throw HistoryError.Invalid("Library PDF unavailable. Select it again."); }
    }

    private object Submit(string account,Submission input)
    {
        if (input.SubmissionId == Guid.Empty || input.Items is not {Length:>0 and <=10000} ||
            input.Model == null || !Regex.IsMatch(input.Model,@"\A[A-Za-z0-9][A-Za-z0-9._:-]{0,199}\z"))
            throw HistoryError.Invalid("Supply a submission ID, eligible PDFs and a valid model.");
        var token = input.SubmissionId.ToString("N");
        var hash = Hash(Encode(input));
        var existing = store.Use(account,s=>s.Find<Manifest>("submission",token));
        var config = existing == null ? FreezeWorkflow(account,input.Workflow,input.AuthorizeExternal) : null;
        var engine = config==null ? HistoryWorker.Engine : HistoryWorker.EngineFor(store.Read<FrozenWorkflow>(config).Nodes);
        return store.Use(account,s=>{
            if (s.Find<Manifest>("submission",token) is { } prior)
            {
                if (prior.RequestHash != hash) throw HistoryError.Conflict("This submission ID already identifies a different request.");
                // Sibling results appended after extraction aren't additional upload slots.
                return new {batch=prior.Batch,runs=s.List(prior.Batch).Take(input.Items.Length).ToList()};
            }
            var batch = NewId();
            var now = DateTimeOffset.UtcNow;
            var runs = new List<DocumentRun>();
            foreach (var item in input.Items)
            {
                if (item == null || string.IsNullOrWhiteSpace(item.Name) || item.Name.Length > 255 ||
                    !item.Name.EndsWith(".pdf",StringComparison.OrdinalIgnoreCase) ||
                    item.Name.Any(char.IsControl) || item.Name.IndexOfAny(['/','\\']) >= 0 ||
                    item.Reading is not ("automatic" or "again" or "repair" or "original") ||
                    item.DebtId is <= 0 || item.DebtId != null && item.RelativePath == null ||
                    item.ManualDebtId is <= 0 || item.ManualDebtId != null && item.DebtId != null ||
                    item.RelativePath != null && item.RelativePath.Split('/').Last()!=item.Name)
                    throw HistoryError.Invalid("Invalid source, reading mode or Debt ID.");
                if (item.FromRun == null)
                {
                    if (item.Reading is "original" or "repair" || item.Digest is not {Length:64} || !item.Digest.All(char.IsAsciiHexDigit))
                        throw HistoryError.Invalid("Identify the exact PDF before submission.");
                }
                else
                {
                    var source = s.Get(item.FromRun);
                    if (source.Pdf == null || source.Input.Name != item.Name || source.Input.RelativePath != item.RelativePath ||
                        item.Reading == "original" && source.Snapshot == null)
                        throw HistoryError.Invalid("Original source unavailable or changed.");
                }
                var run = new DocumentRun { Id=NewId(),Batch=batch,Created=now,Position=runs.Count,Input=item,
                    Model=input.Model,Personal=input.Personal,Engine=engine,Configuration=config };
                run.Log(account,"Submitted");
                s.Save(run);
                runs.Add(run);
            }
            s.Set("submission",token,new Manifest(batch,hash));
            return new {batch,runs};
        },true);
    }

    private async Task<IResult> Upload(string id,HttpContext ctx)
    {
        var account = Account(ctx);
        var run = store.Get(account,id);
        if (!ctx.Request.HasFormContentType) throw HistoryError.Invalid("Use multipart form data.");
        var form = await ctx.Request.ReadFormAsync(ctx.RequestAborted);
        var upload = form.Files.GetFile("pdf");
        var item = run.Input;
        if (run.Pdf != null)
        {
            if (upload != null)
            {
                using var body = upload.OpenReadStream();
                if (Convert.ToHexString(SHA256.HashData(body)) != run.Pdf)
                    throw HistoryError.Conflict("The accepted PDF differs from the upload.");
            }
            return Results.Ok(run);
        }
        var key = form["apiKey"].ToString().Trim();
        if (run.Personal && (key.Length is 0 or >4096 || !secure(ctx.Request)))
            throw HistoryError.Invalid("Supply your personal key over HTTPS.");
        try
        {
            FolderRma? match = null;
            if (item.RelativePath != null)
            {
                try { match = await matchLibraryPdf(item.RelativePath,item.DebtId,item.ManualDebtId,ctx.RequestAborted); }
                catch (DebtStatusException ex) { throw new HistoryError(ex.Unavailable ? 503 : 400,ex.Message); }
            }
            var link = match?.MatchPaths.Values.FirstOrDefault();
            string digest;
            if (item.FromRun is string previous)
            {
                digest = store.Get(account,previous).Pdf ?? throw HistoryError.Missing();
                store.Verify(digest);
            }
            else
            {
                using var stream = item.RelativePath != null ? LibraryFile(item.RelativePath).OpenRead() :
                    upload?.OpenReadStream() ?? throw HistoryError.Invalid("Resubmit the original local PDF.");
                digest = store.Publish(stream,true);
                if (!string.Equals(digest,item.Digest,StringComparison.OrdinalIgnoreCase))
                    throw HistoryError.Conflict("The PDF changed since selection. Select it again to start a new submission.");
            }
            var accepted = store.Change(account,id,r=>{
                if (r.Pdf != null) return;
                if (r.Status is not ("uploading" or "rejected")) throw HistoryError.Conflict("This upload was stopped.");
                if (r.Personal) worker.Supply(account,id,key);
                r.Pdf = digest;
                r.VerifiedPath = link;
                r.VerifiedDebtIds = match?.CandidateDebtIds;
                r.Error = null;
                r.Status = "queued";
                r.Log(account,"Accepted",new { digest, link });
            });
            return Results.Accepted($"/api/history/runs/{id}",accepted);
        }
        catch (HistoryError ex)
        {
            store.Change(account,id,r=>{
                if (r.Pdf != null || r.Status is not ("uploading" or "rejected")) return;
                r.Status="rejected"; r.Error=ex.Message;
                r.Log(account,"Upload rejected",ex.Message);
            });
            throw;
        }
    }

    private object Act(string id,RunAction input,HttpContext ctx)
    {
        var account = Account(ctx);
        var result = store.Use(account,s=>{
            var run = s.Get(id);
            if (input.Action is "stop" or "skip")
            {
                var targets = input.Action == "stop" ? s.List(run.Batch) : [run];
                foreach (var item in targets.Where(x=>x.Status is "running" or "queued" or "uploading" or "rejected"))
                {
                    item.Log(account,input.Action == "skip" ? "Skipped" : "Stopped",new {
                        item.Attempt,item.LastCompleted,
                        cost=item.Status=="running" ? "Unknown. An interrupted call may still be charged." : null
                    });
                    item.Status = "stopped";
                    item.Attempt = null;
                    s.Save(item);
                }
                return targets;
            }
            if (input.Action=="flag" && input.Reason?.Length>2000)
                throw HistoryError.Invalid("Keep the description of missing or incorrect text under 2,000 characters.");
            if (input.Action=="flag" && run.Snapshot != null && !string.IsNullOrWhiteSpace(input.Reason))
            {
                s.Set("flag",run.Snapshot.Id,new SourceFlag(input.Reason,id,DateTimeOffset.UtcNow));
                run.Log(account,"Source flagged",input.Reason);
            }
            else if (input.Action=="retry-step" && run.Status is "failed" or "partial" ||
                     input.Action=="confirm" && run.Status=="confirm" ||
                     input.Action=="resume" && run.Status is "paused" or "stopped" or "failed" or "partial")
            {
                if (input.Action=="retry-step")
                    HistoryWorker.QueueRetry(store,run,account,input.Step,input.ExpectedAttempt,input.ConfirmCharge);
                if (run.Personal && run.Pdf != null)
                {
                    if (string.IsNullOrWhiteSpace(input.ApiKey) || input.ApiKey.Length>4096 || !secure(ctx.Request))
                        throw HistoryError.Invalid("Re-enter the personal key over HTTPS to resume.");
                    worker.Supply(account,id,input.ApiKey.Trim());
                }
                if (input.Action=="confirm") run.ConfirmedRead=true;
                run.Status = run.Pdf == null ? "uploading" : "queued";
                run.Error = null;
                run.Log(account,input.Action == "confirm" ? "Reading confirmed" : "Resume requested");
            }
            else throw HistoryError.Conflict("This action is unavailable for the current state.");
            s.Save(run);
            return [run];
        },true);
        foreach (var r in result.Where(r=>r.Status=="stopped")) worker.Stop(account,r.Id);
        return result;
    }
}
