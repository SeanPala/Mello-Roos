using System.Text.Json;
using System.Text.Json.Serialization;

namespace MelloRoos.Web;

public sealed record SqlRun(
    Guid Id,
    string OriginalPath,
    int DebtId,
    DateOnly RunDate,
    string ExtractionJson,
    string Sql,
    string ApprovedBy,
    DateTimeOffset ApprovedAt,
    string? SqlRunBy = null,
    DateTimeOffset? SqlRunAt = null,
    IReadOnlyList<ExtractionModel>? Models = null,
    ExtractionUsage? Usage = null,
    SourcePageLog? SourcePages = null)
{
    [JsonIgnore]
    public SqlRunSummary Summary => new(Id, OriginalPath, DebtId, ApprovedBy, ApprovedAt, SqlRunBy, SqlRunAt, Usage, SourcePages?.SuggestedPage is not null || SourcePages?.Anchors.Count > 0);
}

public sealed record SqlRunSummary(
    Guid Id, string OriginalPath, int DebtId, string ApprovedBy, DateTimeOffset ApprovedAt,
    string? SqlRunBy, DateTimeOffset? SqlRunAt, ExtractionUsage? Usage, bool HasSourcePages);

public sealed class SqlRunStore(string directory)
{
    private readonly Lock gate = new();

    public SqlRun? Find(Guid id)
    {
        lock (gate)
        {
            var path = RecordPath(id);
            return File.Exists(path) ? Read(path) : null;
        }
    }

    public SqlRunSummary[] List()
    {
        lock (gate)
        {
            if (!Directory.Exists(directory))
                return [];

            return Directory.EnumerateFiles(directory, "*.json")
                .Select(Read).Select(run => run.Summary)
                .OrderByDescending(run => run.SqlRunAt ?? run.ApprovedAt).ToArray();
        }
    }

    public SqlRun Approve(SqlRun candidate)
    {
        lock (gate)
        {
            if (Find(candidate.Id) is { } saved)
                return saved;

            Write(candidate);
            return candidate;
        }
    }

    public SqlRun? MarkRun(Guid id, string actor)
    {
        lock (gate)
        {
            var saved = Find(id);
            if (saved is null || saved.SqlRunAt is not null)
                return saved;

            var completed = saved with { SqlRunAt = DateTimeOffset.UtcNow, SqlRunBy = actor };
            Write(completed);
            return completed;
        }
    }

    private string RecordPath(Guid id) => Path.Combine(directory, $"{id:N}.json");

    private static SqlRun Read(string path) => JsonSerializer.Deserialize<SqlRun>(File.ReadAllText(path))
        ?? throw new InvalidDataException("The saved SQL run is empty.");

    private void Write(SqlRun run)
    {
        Directory.CreateDirectory(directory);
        var path = RecordPath(run.Id);
        var temporary = path + ".tmp";
        try
        {
            File.WriteAllText(temporary, JsonSerializer.Serialize(run));
            File.Move(temporary, path, overwrite: true);
        }
        finally
        {
            File.Delete(temporary);
        }
    }
}
