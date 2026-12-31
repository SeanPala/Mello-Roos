using System.Text.Json;
using System.Text.Json.Nodes;
using static MelloRoos.Web.History.HistoryStore;

namespace MelloRoos.Web.History;

internal sealed record ImportedRecord(string Id,string Fingerprint);
internal sealed partial class HistoryApi
{
    private static void CheckImport(JsonNode? node)
    {
        if (node is JsonObject fields)
            foreach (var (key,value) in fields)
            {
                var normalized=key.Replace("_","").Replace("-","").ToLowerInvariant();
                if (normalized.Contains("apikey") || normalized.Contains("password") || normalized.Contains("secret") ||
                    normalized is "authorization" or "token" or "accesstoken" or "refreshtoken" or "authtoken")
                    throw HistoryError.Invalid("Remove credentials before importing.");
                CheckImport(value);
            }
        if (node is JsonArray array)
            foreach (var child in array) CheckImport(child);
    }

    private async Task<IResult> Import(HttpContext ctx)
    {
        try { return await ImportRecord(ctx); }
        catch (Exception e) when (e is InvalidOperationException or FormatException or OverflowException)
        { throw HistoryError.Invalid("Unsupported browser record. Local data kept."); }
    }

    private async Task<IResult> ImportRecord(HttpContext ctx)
    {
        var account = Account(ctx);
        if (!ctx.Request.HasFormContentType) throw HistoryError.Invalid("Upload one saved record at a time.");
        var form = await ctx.Request.ReadFormAsync(ctx.RequestAborted);
        var text = form["record"].ToString();
        if (text.Length is < 2 or > 10_000_000 || JsonNode.Parse(text) is not JsonObject record)
            throw HistoryError.Invalid("Invalid browser record.");
        CheckImport(record);
        if (record["pending"]?.GetValue<bool>()==true)
            throw HistoryError.Invalid("Reconnect the pending job in browser mode before importing.");
        var localId = record["id"]?.GetValue<string>();
        if (string.IsNullOrWhiteSpace(localId) || record["data"] is not JsonObject data ||
            data["rawReview"] is not JsonObject raw || raw["cfd_rates"] is not JsonArray ||
            raw["cfd_schedules"] is not JsonArray && raw["cfd_rate_schedules"] is not JsonArray)
            throw HistoryError.Invalid("Unsupported or incomplete record. Local data kept.");
        if (raw["cfd_schedules"] != null && raw["cfd_schedules"] is not JsonArray ||
            raw["cfd_rates"]!.AsArray().Any(r=>r is not JsonObject) ||
            raw["cfd_schedules"] is JsonArray schedules && schedules.Any(r=>r is not JsonObject))
            throw HistoryError.Invalid("Invalid linked rows. Local data kept.");
        var upload = form.Files.GetFile("pdf");
        var name = Path.GetFileName((upload?.FileName ?? raw["review_context"]?["source_ref"]?.GetValue<string>() ??
            "Missing source.pdf").Replace('\\','/'));
        string? pdf=null;
        if (upload!=null)
        {
            using var stream = upload.OpenReadStream();
            pdf=store.Publish(stream,true);
            if (data["sourceHash"]?.GetValue<string>() is {Length:64} hash && !hash.Equals(pdf,StringComparison.OrdinalIgnoreCase))
                throw HistoryError.Invalid("The browser PDF differs from the saved source hash.");
        }
        var fingerprint=Hash(text+"\n"+pdf);
        var sourceId=Hash(localId);
        var existing = store.Use(account,s=>s.Find<ImportedRecord>("import",sourceId));
        if (existing!=null) return ImportResult(existing,fingerprint);
        var date=record["finishedAt"]?.GetValue<long>() is long ts && ts>=0 && ts<=253402300799999
            ? DateTimeOffset.FromUnixTimeMilliseconds(ts) : DateTimeOffset.UtcNow;
        var archived=raw["cfd_schedules"]==null;
        var draft=data["validationError"]?.GetValue<string>();
        if (string.IsNullOrWhiteSpace(draft)) draft=null;
        BamlCfdReviewResult result;
        if (!archived && draft==null)
        {
            try { result=await BamlCfdReviewRunner.NormalizeAsync(raw.ToJsonString(),ctx.RequestAborted); }
            catch (Exception ex) when (ex is InvalidOperationException or ArgumentException)
            { throw HistoryError.Invalid("Review failed validation. Repair the original in browser mode and retry."); }
        }
        else
        {
            // Never accept executable SQL or verified IDs supplied by a browser.
            JsonElement Object(string key)=>JsonSerializer.SerializeToElement(data[key] as JsonObject ?? new JsonObject());
            result=new BamlCfdReviewResult(JsonSerializer.SerializeToElement(raw),Object("sqlRows"),
                Object("legacyRows"),Object("reviewContext"),Object("manifest"),"","",0,0,[])
                {ValidationError=archived ? null : draft};
        }
        result=result with {SourceHash=pdf,ExtractionModel=data["extractionModel"]?.GetValue<string>(),
            VerifiedDebtId=null,VerifiedSourcePath=null};
        var content=store.Put(result);
        var run=new DocumentRun {
            Id=NewId(), Batch=NewId(), Position=0, Created=date, Engine="browser",
            Model=result.ExtractionModel ?? "Earlier save", Import=sourceId, Pdf=pdf,
            Input=new(name,record["relativePath"]?.GetValue<string>()),
            Status=archived ? "archived" : draft==null ? "complete" : "draft", Aside=data["setAside"]?.GetValue<bool>() ?? false,
            ImportedDraft=record["originalDraft"] is { } original ? store.Put(original) : null,
            OriginalPrediction=record["prediction"] is { } prediction ? store.Put(prediction) : null
        };
        run.Versions.Add(new(NewId(),content,date,"browser","Earliest saved review"));
        run.Log(account,"Imported browser record",new {missingPdf=pdf==null,preparedText="Unavailable",archived},run.Head);
        if (record["history"] is JsonArray history)
            foreach (var check in history)
                run.Log("browser","Earlier check · inspected version unknown",check);
        if (record["findings"] is JsonArray findings)
            run.Log("browser","Earlier findings · inspected version unknown",findings);
        foreach (string key in new[]{"notes","approval","sample","revisions","versions"})
            if (record[key]!=null) run.Log("browser","Original browser "+key,record[key]);
        if (data["pendingCorrection"] is JsonObject pending)
            run.Log("browser","Pending correction",pending,run.Head);
        return store.Use(account,s=>{
            if (s.Find<ImportedRecord>("import",sourceId) is { } prior) return ImportResult(prior,fingerprint);
            s.Save(run);
            s.Set("import",sourceId,new ImportedRecord(run.Id,fingerprint));
            return Results.Ok(new {id=run.Id,imported=true,missingPdf=pdf==null});
        },true);
    }

    private static IResult ImportResult(ImportedRecord prior,string fingerprint) =>
        prior.Fingerprint!=fingerprint ? Results.Conflict(new {error="This local record changed after import. Both copies were kept."})
            : Results.Ok(new {id=prior.Id,imported=false});
}
