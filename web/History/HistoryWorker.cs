using System.Collections.Concurrent;
using System.Diagnostics;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Microsoft.Data.Sqlite;
using static MelloRoos.Web.History.HistoryStore;

namespace MelloRoos.Web.History;

internal sealed record SourceFlag(string Reason, string Run, DateTimeOffset At, bool Integrity = false);
internal sealed partial class HistoryWorker(HistoryStore store, SemaphoreSlim gate, ReleaseMaintenance maintenance,
    Func<string,bool> active, ILogger<HistoryWorker> log) : BackgroundService
{
    // One consumer per VM. The old extractor shares this gate.
    private readonly ConcurrentDictionary<(string,string),string> keys = new();
    private readonly ConcurrentDictionary<(string,string),ReviewRun> live = new();
    private const int Dpi = 200;
    private const string Psm = "1";
    private const int Threshold = CfdReviewSourcePreparation.DefaultOcrBelowChars;
    private static readonly string ReadingTools = ToolVersion();
    internal static string PreparationFor(PageReading? pages)
    {
        // Keep the historical identity for automatic OCR. A workflow that
        // explicitly requests OCR on every page must never get embedded text.
        var mode = pages?.ForceOcr == true ? "all" : (pages?.OcrBelowChars ?? Threshold).ToString();
        return $"rma-v2/whole/{mode}/{Dpi}/eng/{Psm}/{ReadingTools}";
    }
    private static string ToolVersion()
    {
        // A replaced OCR installation must not be mistaken for the previous
        // reading settings. Record a content fingerprint, never host paths.
        var paths = (Environment.GetEnvironmentVariable("PATH") ?? "").Split(Path.PathSeparator);
        static string Fingerprint(string? path)
        {
            if (path == null || !File.Exists(path)) return "unavailable";
            try
            {
                using var file = File.OpenRead(path);
                return Convert.ToHexString(SHA256.HashData(file));
            }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException) { return "unavailable"; }
        }
        string[] tools = ["pdfinfo","pdftotext","pdftoppm","tesseract"];
        var fingerprints = tools.Select(tool=>Fingerprint(paths.Select(dir=>Path.Combine(dir,tool)).FirstOrDefault(File.Exists)));
        var data = Environment.GetEnvironmentVariable("TESSDATA_PREFIX");
        return Hash(string.Join("/",fingerprints) + "/" +
            (string.IsNullOrWhiteSpace(data) ? "default" : Fingerprint(Path.Combine(data,"eng.traineddata"))));
    }
    // Only workflows using the new operations depend on the staged templates.
    // Keep the original fingerprint for existing drafts, runs and prompt pins.
    public static readonly string Engine = EngineVersion(false);
    private static readonly string StagedEngine = EngineVersion(true);
    private static readonly string PreviousEngine = EngineVersion(false,BamlCfdReviewRunner.PreviousBaselineDirectory);
    internal static string EngineFor(WorkflowNode[]? nodes) =>
        nodes?.Any(n=>n.Kind is "schedules" or "rates")==true ? StagedEngine : Engine;
    private static string EngineVersion(bool staged,string? bamlRoot = null)
    {
        // Both binaries share the current exporter and catalog. A change to either invalidates the old pin.
        var root = bamlRoot ?? AppContext.BaseDirectory;
        try
        {
            var baml = Path.Combine(root,"baml_src");
            var extension = Path.Combine(baml,"staged")+Path.DirectorySeparatorChar;
            if (staged && (!File.Exists(extension+"extraction.baml") || !File.Exists(extension+"extraction_prompt.baml")))
                return "unavailable";
            var inputs = Directory.GetFiles(baml,"*.baml",SearchOption.AllDirectories)
                .Where(file=>staged || !file.StartsWith(extension,StringComparison.Ordinal))
                .Order(StringComparer.Ordinal).Concat([Path.Combine(root,"baml.toml"),
                    Path.Combine(AppContext.BaseDirectory,"scripts","export_cfd_rate_review.py"),
                    Path.Combine(AppContext.BaseDirectory,"catalog","calculation_types.json")]);
            return Hash((staged ? "staged-v1/" : "review-v2/") + string.Join("/",inputs.Select(f=>Hash(File.ReadAllText(f)))));
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { return "unavailable"; }
    }

    public void Supply(string account,string id,string key) => keys[(account,id)] = key;
    public void Stop(string account,string id)
    {
        keys.TryRemove((account,id),out _);
        if (live.TryGetValue((account,id), out var progress)) progress.Stop();
    }
    public object? Progress(string account,string id) =>
        live.TryGetValue((account,id),out var run) && run.History.Length > 0 ? run.Snapshot(0) : null;

    private volatile string state = "starting";
    internal string State => state;

    protected override async Task ExecuteAsync(CancellationToken shutdown)
    {
        bool recovered = false;
        while (!shutdown.IsCancellationRequested)
        {
            try
            {
                if (maintenance.Held)
                {
                    state = "held";
                    await Task.Delay(400,shutdown);
                    continue;
                }
                store.CheckSpace();
                if (!recovered) { store.Recover(); recovered = true; }
                if (store.Next() is not { } next)
                {
                    state = "idle";
                    await Task.Delay(400,shutdown);
                    continue;
                }
                state = "waiting";
                await gate.WaitAsync(shutdown);
                try
                {
                    if (maintenance.Held) continue;
                    state = "processing";
                    await Process(next.Account,next.Id,shutdown);
                }
                finally { gate.Release(); }
            }
            catch (OperationCanceledException) when (shutdown.IsCancellationRequested) { break; }
            catch (Exception ex)
            {
                state = "paused";
                log.LogWarning("History processing paused ({Type})",ex.GetType().Name);
                recovered = false;
                await Task.Delay(3000,shutdown);
            }
        }
    }

    private async Task Process(string account,string id,CancellationToken shutdown)
    {
        var attempt = NewId();
        string? key = null;
        FrozenWorkflow? workflow = null;
        var run = store.Change(account,id,r=>{
            if (r.Status != "queued") return;
            // Claim this key once while the queue row is locked. A key for a
            // subsequent resume belongs to that future attempt.
            if (r.Personal) keys.TryRemove((account,id),out key);
            var reason = !active(account) ? "Account unavailable." :
                r.Personal && key is null ? "Supply your personal key again to resume." :
                ConfigurationProblem(r,out workflow);
            if (reason != null)
            {
                r.Status = "paused";
                r.Error = reason;
                r.Log("system","Paused",reason);
                return;
            }
            r.Status = "running";
            r.Started = DateTimeOffset.UtcNow;
            r.Attempt = attempt;
            r.Error = null;
            r.Log("system","Started",new { attempt, r.LastCompleted });
        });
        if (run.Attempt != attempt) return;
        using var progress = new ReviewRun(shutdown,true);
        live[(account,id)] = progress;
        void Commit(Action<DocumentRun> edit,ReviewOutput[]? outputs=null)
        {
            run = store.Use(account,s=>{
                var r = s.Get(id);
                if (r.Attempt != attempt || r.Status != "running") throw new OperationCanceledException();
                var publishing = outputs!=null && r.Head==null;
                edit(r);
                if (publishing && r.Head!=null) s.PublishOutputs(r,outputs!);
                s.Save(r);
                return r;
            },true);
        }
        DirectoryInfo? directory = null;
        try
        {
            directory = Directory.CreateTempSubdirectory("mr-history-");
            progress.Report("Checking stored PDF");
            var ct = progress.Token;
            var pdf = store.Verify(run.Pdf!);
            var snapshot = Prepare(account,run,workflow!.Pages ?? new(),pdf,directory.FullName,progress);
            var meta = store.Read(snapshot.Metadata);
            var text = store.Read(snapshot.Text);
            var confirmation = Confirmation(account,run,snapshot,text,meta);
            Commit(r=>{
                if (r.Snapshot is null)
                {
                    r.Snapshot = snapshot;
                    r.LastCompleted = "Preparation";
                    var reused = snapshot.OwnerRun != r.Id;
                    r.Log("system",reused ? "Reused text" : "Prepared text",
                        new { snapshot.Id, snapshot.OwnerRun, snapshot.Settings,
                            durationMs = reused ? 0 : snapshot.DurationMs,
                            priorDurationMs = reused ? snapshot.DurationMs : 0, cost = 0 });
                }
                if (confirmation != null)
                {
                    r.Status = "confirm";
                    r.Error = confirmation;
                    r.Log("system","Reading needs confirmation",r.Error);
                }
            });
            if (run.Status == "confirm") return;
            var textPath = Path.Combine(directory.FullName,"source.txt");
            await File.WriteAllTextAsync(textPath,text,ct);
            await File.WriteAllTextAsync(Path.Combine(directory.FullName,"source_meta.json"),meta,ct);
            await ExecuteWorkflow(account,run,workflow!,progress,directory.FullName,key,Commit);
        }
        catch (Exception ex) when (!shutdown.IsCancellationRequested)
        {
            var storage = ex is IOException or SqliteException or UnauthorizedAccessException || ex is HistoryError { Status:507 };
            var reason = progress.TimedOut ? "Step timed out. Check progress before retrying." :
                ex is HistoryError or InvalidOperationException or TimeoutException or InvalidDataException
                    ? ex.Message : storage ? "Storage unavailable. Check available space." : "Step failed. Inspect the source and retry.";
            if (!string.IsNullOrEmpty(key)) reason = reason.Replace(key,"[redacted]");
            log.LogWarning("History attempt {Attempt} ended ({Type})",attempt,ex.GetType().Name);
            store.Change(account,id,r=>{
                if (r.Attempt != attempt || r.Status != "running") return;
                r.Status = storage || ex is HistoryError {Status:403} ? "paused" : "failed";
                r.Error = reason;
                r.Log("system","Attempt failed",new { attempt, reason, r.LastCompleted, cost = "Unknown" });
                if (workflow?.Id == "baseline")
                {
                    var request = r.Events.LastOrDefault(e=>e.Kind == "Model requested" && e.At >= r.Started);
                    if (request != null)
                        r.Log("system","Step failed",new { step = "baseline", r.Model, provider = "openai",
                            attempt, durationMs = (long)(DateTimeOffset.UtcNow-request.At).TotalMilliseconds,
                            reason, cost = "Unknown" });
                }
            });
        }
        finally
        {
            live.TryRemove((account,id),out _);
            directory?.Delete(true);
        }
    }

    internal bool CanResumeQueue(long expected)
    {
        try
        {
            if (store.LowSpace || ToolVersion()!=ReadingTools) return false;
            HashSet<string> accounts = new();
            return store.CanResumeQueue(expected,(account,run)=>{
                if (run.Personal || run.Configuration == null || run.Pdf == null ||
                    !File.Exists(store.ObjectPath(run.Pdf)) || accounts.Add(account) && !active(account) ||
                    ConfigurationProblem(run,out var workflow)!=null || workflow!.Preparation == null) return false;
                foreach (var provider in workflow.Nodes.Select(n=>n.Provider).Distinct()) WorkflowProviders.CheckAvailable(provider);
                if (run.Engine!=Engine && workflow.Id=="baseline") return true; // checked the pinned executable above
                var packed = Path.Combine(AppContext.BaseDirectory,workflow.Id=="baseline" ? "cfd-review" : "workflow-tools");
                return AdminDiagnostics.Installed(File.Exists(packed) ? packed : BamlCfdReviewRunner.ResolveBamlExecutable());
            });
        }
        catch (Exception e) when (e is not OutOfMemoryException) { return false; }
    }

    private string? ConfigurationProblem(DocumentRun run,out FrozenWorkflow? workflow)
    {
        workflow = null;
        try
        {
            workflow = run.Configuration == null ? HistoryApi.Baseline() : store.Read<FrozenWorkflow>(run.Configuration);
            var primary = workflow.Primary;
            if (workflow.Nodes is not { Length:>0 } || workflow.Nodes.Any(n=>n?.Inputs == null) ||
                workflow.Prompts == null || !workflow.Nodes.Any(n=>n.Id==primary) ||
                string.IsNullOrWhiteSpace(workflow.Id) || run.Input == null || string.IsNullOrWhiteSpace(run.Model))
                return "The pinned workflow is invalid. Restore it and resume.";
            if (run.Engine=="unavailable") return "The pinned extraction version is unavailable.";
            if (run.Engine!=EngineFor(workflow.Nodes))
            {
                if (run.Engine!=PreviousEngine || run.Configuration == null ||
                    workflow is not { Id:"baseline", Primary:"baseline", Concurrency:1, ParallelBaseline:false,
                        Preparation:not null, Pages:null, Catalog:null, Prompts.Count:1,
                        Nodes:[{ Id:"baseline", Kind:"independent", Inputs:[], Required:true, Provider:"openai",
                            Prompt:null, Model:null, Condition:null, Label:null, Guidance:null }] } ||
                    workflow.Prompts.GetValueOrDefault("baseline") is not { Instructions.Length:>0, Rules.Length:>0 } ||
                    !BamlCfdReviewRunner.PreviousBaselineAvailable())
                    return "The pinned extraction version is unavailable.";
            }
            if (run.Snapshot == null && run.Input.Reading!="original" &&
                workflow.Preparation != null && workflow.Preparation != PreparationFor(workflow.Pages))
                return "The pinned reading tools have changed. Restore them to resume or start a new run.";
            if (!run.Personal && string.IsNullOrWhiteSpace(Environment.GetEnvironmentVariable("OPENAI_API_KEY")) &&
                workflow.Nodes.Any(n=>n.Provider=="openai" && !run.Candidates.Any(c=>c.Step==n.Id)))
                return "The server model credential is unavailable. Restore it and resume.";
            if (workflow.Catalog != null) store.Verify(workflow.Catalog);
            return null;
        }
        catch (Exception ex) when (ex is InvalidDataException or JsonException or IOException or UnauthorizedAccessException or InvalidOperationException)
        {
            return "The pinned workflow or catalog is unavailable. Restore it and resume.";
        }
    }

    private string? Confirmation(string account,DocumentRun run,Prepared snapshot,string text,string metadata)
    {
        var flag = store.Use(account,s=>s.Find<SourceFlag>("flag",snapshot.Id));
        if (flag != null && run.Input.Reading != "original" &&
            !run.Events.Any(e=>e.Kind=="Reading confirmed" && e.At>=flag.At))
            return "This reading was flagged. Check the PDF before extraction. " + flag.Reason;
        if (run.ConfirmedRead || snapshot.OwnerRun != run.Id && store.Get(account,snapshot.OwnerRun).ConfirmedRead)
            return null;
        var blanks = EmptyPages(text);
        if (blanks.Length > 0)
            return $"No text was read on page(s) {string.Join(", ",blanks)}. Verify that they are blank before continuing.";
        var meta = Decode<JsonElement>(metadata);
        if (meta.TryGetProperty("repair",out var repair) && !repair.GetProperty("verified").GetBoolean())
            return "Check the previous and new text against the PDF. The reported omission could not be verified automatically.";
        return null;
    }

    private Prepared Prepare(string account,DocumentRun run,PageReading pages,string pdf,string directory,ReviewRun progress)
    {
        var ct = progress.Token;
        var count = TextAcquisition.GetPageCount(pdf,ct,required:true);
        if (count is null or < 1)
            throw new InvalidDataException("Could not verify the PDF page count. Check the source and PDF tools before retrying.");
        var settings = PreparationFor(pages);
        // A deliberate replay keeps its exact text. A resumed attempt always
        // keeps a snapshot already saved, even under a fresh-reading policy.
        var reading = !pages.Reuse && run.Input.Reading=="automatic" ? "again" : run.Input.Reading;
        Prepared? saved = run.Snapshot;
        Prepared? defective = null;
        SourceFlag? report = null;
        if (saved is null && reading == "original")
            saved = store.Get(account,run.Input.FromRun!).Snapshot ?? throw HistoryError.Invalid("Original prepared text unavailable.");
        if (saved is null)
        {
            saved = store.Use(account,s=>{
                var prior = run.Input.FromRun is string id ? s.Get(id).Snapshot : null;
                if (prior != null && s.Find<SourceFlag>("flag",prior.Id) is { Integrity:false } flag)
                {
                    defective = prior;
                    report = flag;
                }
                // A failed repair may not have a snapshot of its own. Keep
                // the original report when retrying from that run.
                if (reading != "automatic" && report != null) return null;
                foreach (var candidate in s.List(pdf:run.Pdf).Select(r=>r.Snapshot).DistinctBy(p=>p?.Id))
                {
                    if (candidate is null) continue;
                    if (s.Find<SourceFlag>("flag",candidate.Id) is { } blocked)
                    {
                        if (defective == null && !blocked.Integrity)
                        {
                            defective = candidate;
                            report = blocked;
                        }
                        continue;
                    }
                    if (reading != "automatic") continue;
                    if (candidate.Settings != settings && candidate.Settings != settings+"/forced") continue;
                    // A pending confirmation must never be bypassed via a new submission.
                    if (s.Get(candidate.OwnerRun).Status == "confirm") continue;
                    return candidate;
                }
                return null;
            });
        }
        if (saved != null)
        {
            try
            {
                if (saved.Pdf != run.Pdf) throw new InvalidDataException("PDF content changed.");
                CheckPages(store.Read(saved.Text),store.Read(saved.Metadata),count);
                return saved;
            }
            catch (Exception ex) when (run.Snapshot == null && reading == "automatic" &&
                    ex is IOException or InvalidDataException or JsonException or KeyNotFoundException)
            {
                store.Use(account,s=>{
                    if (s.Find<SourceFlag>("flag",saved.Id)==null)
                        s.Set("flag",saved.Id,new SourceFlag("Failed integrity check",saved.OwnerRun,DateTimeOffset.UtcNow,true));
                    return true;
                },true);
            }
        }
        var clock = Stopwatch.StartNew();
        var textPath = Path.Combine(directory,"source.txt");
        var metaPath = Path.Combine(directory,"source_meta.json");
        var force = pages.ForceOcr || reading == "repair" || report != null;
        CfdReviewSourcePreparation.Prepare(pdf,textPath,metaPath,forceOcr:force,dpi:Dpi,psm:Psm,ocrBelowChars:pages.OcrBelowChars,
            onPageComplete:(page,total,method)=>progress.Report($"Read PDF page {page} of {total} ({method})"),
            report:progress.Report,ct:ct);
        var text = File.ReadAllText(textPath);
        var metadata = JsonNode.Parse(File.ReadAllText(metaPath))!.AsObject();
        metadata.Remove("pdf_path");
        // OCR can return a page marker alone. Measure the body after stripping it.
        metadata["empty_pages"] = JsonSerializer.SerializeToNode(EmptyPages(text));
        if (defective != null && report != null)
            metadata["repair"] = RepairEvidence(defective,report,text);
        var meta = metadata.ToJsonString();
        CheckPages(text,meta,count);
        return new(NewId(),run.Pdf!,store.PutText(text),store.PutText(meta),settings + (force ? "/forced" : ""),
            clock.ElapsedMilliseconds,DateTimeOffset.UtcNow,run.Id);
    }

    private static int[] EmptyPages(string text) => TextAcquisition.SplitMarkedPages(text)
        .Where(p=>string.IsNullOrWhiteSpace(p.Text)).Select(p=>p.PageNumber).ToArray();

    private JsonNode? RepairEvidence(Prepared old,SourceFlag report,string fresh)
    {
        var matches = Regex.Matches(report.Reason,@"\b(?:page|p\.?)\s*#?\s*(\d+)\b",RegexOptions.IgnoreCase);
        int? page = matches.Count==1 && int.TryParse(matches[0].Groups[1].Value,out var n) && n>0 ? n : null;
        var verified = false;
        if (page is int target && Regex.IsMatch(report.Reason,@"\b(missing|omitted|skipped|absent)\b",RegexOptions.IgnoreCase) &&
            !Regex.IsMatch(report.Reason,@"\b(and|also|except|but|or|through|footnotes?)\b|\d\s*[-–,]\s*\d",RegexOptions.IgnoreCase))
        {
            try
            {
                var previous = TextAcquisition.SplitMarkedPages(store.Read(old.Text));
                var current = TextAcquisition.SplitMarkedPages(fresh);
                if (target<=current.Count && previous.Count==current.Count)
                {
                    // A generic complaint or unrecognizable table requires a
                    // human check. New text must address the specified page.
                    var then = previous[target-1].Text;
                    var now = current[target-1].Text;
                    var quotes = Regex.Matches(report.Reason,"[\"“]([^\"”]{8,})[\"”]");
                    if (quotes.Count==1)
                        verified = !then.Contains(quotes[0].Groups[1].Value,StringComparison.OrdinalIgnoreCase) &&
                            now.Contains(quotes[0].Groups[1].Value,StringComparison.OrdinalIgnoreCase);
                    else if (quotes.Count==0 && Regex.IsMatch(report.Reason,@"\btable\b",RegexOptions.IgnoreCase))
                        verified = !HasRateTable(then) && HasRateTable(now);
                    // Forced OCR must not silently lose other parts of the source.
                    if (previous.Zip(current).Any(pair=>pair.Second.Text.Length < pair.First.Text.Length * .8 ||
                        Regex.Matches(pair.First.Text,@"\$\s*\d[\d,]*(?:\.\d+)?")
                            .Any(amount=>!pair.Second.Text.Contains(amount.Value,StringComparison.Ordinal))))
                        verified = false;
                }
            }
            catch (Exception ex) when (ex is IOException or InvalidDataException) { /* Manual comparison only. */ }
        }
        return JsonSerializer.SerializeToNode(new { previousRun=report.Run, reason=report.Reason, page, verified });
    }

    private static bool HasRateTable(string text) =>
        Regex.IsMatch(text,@"\b(?:special tax|maximum tax|tax rate|assigned tax)\b",RegexOptions.IgnoreCase) &&
        text.Split('\n').Count(line=>Regex.IsMatch(line,@"\$\s*\d[\d,]*(?:\.\d+)?") &&
            Regex.IsMatch(line,@"\b(?:unit|dwelling|parcel|acre|sq\.?|square|bsf|sf)\b",RegexOptions.IgnoreCase))>=2;

    private static void CheckPages(string text,string metadata,int? count)
    {
        using var doc = JsonDocument.Parse(metadata);
        var meta = doc.RootElement;
        var labels = Regex.Matches(text,@"(?m)^<<<PAGE (\d+)>>>\r?$");
        if (count is null || count < 1 || count != meta.GetProperty("pdf_page_count").GetInt32() ||
            meta.GetProperty("extracted_first_page").GetInt32() != 1 ||
            meta.GetProperty("extracted_last_page").GetInt32() != count ||
            meta.GetProperty("text_char_count").GetInt32() != text.Length ||
            Regex.Count(text,@"<<<PAGE \d+>>>") != count ||
            labels.Count != count || labels.Where((m,i)=>m.Groups[1].Value != (i+1).ToString()).Any() ||
            !meta.GetProperty("empty_pages").EnumerateArray().Select(e=>e.GetInt32()).SequenceEqual(EmptyPages(text)))
            throw new InvalidDataException("The saved reading is incomplete. Read the PDF again.");
    }
}
