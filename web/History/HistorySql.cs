using System.Text.Json;

namespace MelloRoos.Web.History;

internal sealed partial class HistoryApi
{
    private sealed record SqlPreview(string Id,string Revision,string? Sql,bool Held,string Verdict,
        string? Reason,bool Draft);

    // Pin every revision under the requesting account before reading any artifacts.
    // A missing source file can be reported individually. A foreign run cannot.
    private SqlPreview[] SqlPreviews(string account,string? items)
    {
        var pairs = (items ?? "").Split(',');
        if (pairs.Length>20 || pairs.Any(p=>p.Length!=65 || p[32]!=':' ||
            !Guid.TryParseExact(p.AsSpan(0,32),"N",out _) || !Guid.TryParseExact(p.AsSpan(33),"N",out _)))
            throw HistoryError.Invalid("Choose 1 to 20 document runs with their saved revision IDs.");
        var selected = store.Use(account,s=>pairs.Select(pair=>{
            var run = s.Get(pair[..32]);
            return (run,version:run.Revision(pair[33..]));
        }).ToArray());
        return selected.Select(item=>PreviewSql(item.run,item.version)).ToArray();
    }

    private SqlPreview PreviewSql(DocumentRun run,VersionRef version)
    {
        bool held = SqlHeld(run,version.Id);
        var verdict = Latest(run,version.Id)?.DecisionValue ?? "Unchecked";
        SqlPreview Result(string? sql,string? reason,bool draft=false)
        {
            if (held && sql!=null)
                sql = "-- SQL HOLD on this revision. A material error was confirmed. Do not execute.\n"+sql;
            return new(run.Id,version.Id,sql,held,verdict,reason,draft);
        }

        BamlCfdReviewResult data;
        try { data = store.Read<BamlCfdReviewResult>(version.Content); }
        catch (Exception e) when (e is IOException or InvalidDataException or JsonException or UnauthorizedAccessException)
        {
            return Result(null,"Saved review unavailable. Check the history backup.");
        }
        if (data.RawReview.ValueKind!=JsonValueKind.Object || !data.RawReview.TryGetProperty("cfd_schedules",out _))
            return Result(null,"Archived schema. No current SQL was generated.");
        if (data.ValidationError is { } error)
        {
            var sql = DraftSql(data.RawReview);
            return Result(sql,sql==null ? "No draft rows available. "+error : error,true);
        }
        // Imports pass through server normalization before they can have generated inserts.
        if (string.IsNullOrWhiteSpace(data.InsertsSql))
            return Result(null,"No SQL was generated for this revision.");
        return Result(data.InsertsSql,held ? "This revision is on hold for a confirmed material error." : null);
    }

    // Drafts have no validated rows. Keep even overlong or malformed values intact
    // and expose the links alongside the complete saved row in two read-only queries.
    private static string? DraftSql(JsonElement review)
    {
        var queries = new List<string>();
        foreach (var table in new[]{"cfd_schedules","cfd_rates"})
        {
            if (!review.TryGetProperty(table,out var rows) || rows.ValueKind!=JsonValueKind.Array ||
                rows.GetArrayLength()==0 || rows.EnumerateArray().Any(r=>r.ValueKind!=JsonValueKind.Object))
                continue;
            // Compact JSON escapes line breaks (including a standalone GO). Do not
            // let SQLCMD interpret a variable in source text before SQL parses it.
            var json = JsonSerializer.Serialize(rows).Replace("'","''").Replace("$(",@"\u0024(");
            var rateKey = table=="cfd_rates" ? "JSON_VALUE([value], '$.rate_key') AS [rate_key], " : "";
            queries.Add($"SELECT CONVERT(int,[key])+1 AS [row_number], JSON_VALUE([value], '$.schedule_key') AS [schedule_key], "+
                $"{rateKey}[value] AS [{table}]\nFROM OPENJSON(N'{json}')\nORDER BY CONVERT(int,[key]);");
        }
        return queries.Count==0 ? null :
            "-- DRAFT. Validation failed. Read-only source rows for review. No inserts were generated.\n"+
            string.Join("\n\n",queries)+"\n";
    }
}
