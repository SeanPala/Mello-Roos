using Microsoft.Data.Sqlite;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Runtime.InteropServices;

namespace MelloRoos.Web.History;

// A run is the unit of optimistic concurrency. Keep large, immutable values out of
// queue rows. All references are committed after their files have been published.
internal sealed record DocumentInput(string Name, string? RelativePath = null, int? DebtId = null,
    bool Direct = false, string? Digest = null, string? FromRun = null, string Reading = "automatic",
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] int? ManualDebtId = null);
internal sealed record VersionRef(string Id, string Content, DateTimeOffset At, string By, string Kind,
    string? RequestId = null, string? RequestHash = null);
internal sealed record Activity(DateTimeOffset At, string By, string Kind, string? Revision, object? Detail);
internal sealed record Prepared(string Id, string Pdf, string Text, string Metadata, string Settings,
    long DurationMs, DateTimeOffset At, string OwnerRun);
internal sealed record Candidate(string Step, string Model, string Raw, string? Result, string[] Inputs,
    long DurationMs, string? Snapshot, string Kind, string? Assessment = null);

internal sealed class DocumentRun
{
    public required string Id { get; init; }
    public required string Batch { get; init; }
    public required int Position { get; init; }
    public required DocumentInput Input { get; init; }
    public required string Model { get; init; }
    public required string Engine { get; init; }
    public string? Configuration { get; init; }
    public bool Personal { get; init; }
    public DateTimeOffset Created { get; init; } = DateTimeOffset.UtcNow;
    public string Status { get; set; } = "uploading";
    public string? Pdf { get; set; }
    public string? VerifiedPath { get; set; }
    public int[]? VerifiedDebtIds { get; set; }
    public string? OutputGroup { get; set; }
    public string? DebtPurpose { get; set; }
    public int? AssignedDebtId { get; set; }
    internal int[] DebtIds => VerifiedDebtIds ?? ((Input.ManualDebtId ?? Input.DebtId) is int id ? [id] : []);
    public string? Attempt { get; set; }
    public DateTimeOffset? Started { get; set; }
    public string? Error { get; set; }
    public string? LastCompleted { get; set; }
    public Prepared? Snapshot { get; set; }
    public bool ConfirmedRead { get; set; }
    public bool Aside { get; set; }
    public string? Import { get; set; }
    public string? ImportedDraft { get; set; }
    public string? OriginalPrediction { get; set; }
    public List<VersionRef> Versions { get; init; } = [];
    public List<Activity> Events { get; init; } = [];
    public List<Candidate> Candidates { get; init; } = [];
    public List<Decision> Decisions { get; init; } = [];
    public List<Finding> Findings { get; init; } = [];
    public bool ResultApproved => Head!=null && Events.LastOrDefault(e=>e.Revision==Head &&
        e.Kind is "Result approved" or "Approval removed" or "Finding hold")?.Kind=="Result approved";
    public string? Head => Versions.LastOrDefault()?.Id;
    public void Log(string by, string kind, object? detail = null, string? revision = null) =>
        Events.Add(new(DateTimeOffset.UtcNow, by, kind, revision, detail));
    public VersionRef Revision(string? id) =>
        Versions.FirstOrDefault(v => v.Id == (id ?? Head)) ?? throw HistoryError.Missing();
}

internal sealed class HistoryError(int status, string message) : Exception(message)
{
    public int Status { get; } = status;
    public static HistoryError Missing() => new(404, "No such saved item.");
    public static HistoryError Conflict(string message) => new(409, message);
    public static HistoryError Invalid(string message) => new(400, message);
}

internal sealed class HistoryStore
{
    public static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);
    public static string NewId() => Guid.NewGuid().ToString("N");
    public static string Encode(object value) => JsonSerializer.Serialize(value, Json);
    public static T Decode<T>(string json) => JsonSerializer.Deserialize<T>(json, Json)
        ?? throw new InvalidDataException("Empty history record.");
    public static string Hash(string text) => Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(text)));

    private readonly string directory;
    private readonly string connectionString;
    private readonly long reserve;
    private readonly bool readOnly;
    public HistoryStore(string root,bool readOnly=false)
    {
        this.readOnly=readOnly;
        directory = Path.Combine(Path.GetFullPath(root), "objects");
        if (!readOnly) Directory.CreateDirectory(directory);
        if (!readOnly && !OperatingSystem.IsWindows())
        {
            File.SetUnixFileMode(root, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
            File.SetUnixFileMode(directory, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
        }
        reserve = long.TryParse(Environment.GetEnvironmentVariable("MELLOROOS_HISTORY_RESERVE_BYTES"), out var bytes)
            ? Math.Max(0, bytes) : 128L * 1024 * 1024;
        connectionString = new SqliteConnectionStringBuilder {
            DataSource = Path.Combine(root, "history.db"), DefaultTimeout = 10,
            Mode = readOnly ? SqliteOpenMode.ReadOnly : SqliteOpenMode.ReadWriteCreate
        }.ToString();
        using var db = Connect();
        using var command = db.CreateCommand();
        command.CommandText = "PRAGMA user_version";
        var version=(long)command.ExecuteScalar()!;
        if (version > 1)
            throw new InvalidOperationException("This history requires a newer application. Leave the store intact.");
        if (readOnly)
        {
            if (version!=1 || !Directory.Exists(directory))
                throw new InvalidOperationException("Select a verified, complete history store for recovery.");
            return;
        }
        command.CommandText = """
            PRAGMA journal_mode=WAL;
            BEGIN IMMEDIATE;
            CREATE TABLE IF NOT EXISTS runs (
                account TEXT NOT NULL, id TEXT NOT NULL, batch TEXT NOT NULL, position INTEGER NOT NULL,
                state TEXT NOT NULL, created TEXT NOT NULL, pdf TEXT, body TEXT NOT NULL,
                PRIMARY KEY(account,id), UNIQUE(account,batch,position));
            CREATE INDEX IF NOT EXISTS queue ON runs(state,created,position);
            CREATE INDEX IF NOT EXISTS by_pdf ON runs(account,pdf);
            CREATE TABLE IF NOT EXISTS records (
                account TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL, body TEXT NOT NULL,
                PRIMARY KEY(account,kind,id));
            PRAGMA user_version=1;
            COMMIT;
            """;
        command.ExecuteNonQuery();
    }

    private SqliteConnection Connect()
    {
        var db = new SqliteConnection(connectionString);
        db.Open();
        using var cmd = db.CreateCommand();
        cmd.CommandText = "PRAGMA synchronous=FULL";
        cmd.ExecuteNonQuery();
        return db;
    }

    // An OS-owned lease survives a stale file but never a service exit.
    internal FileStream? OwnQueue() => readOnly ? null : new FileStream(
        Path.Combine(Root, "worker.lock"), FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None);
    internal string Root => Path.GetDirectoryName(directory)!;
    internal long ReserveBytes => reserve;
    internal long FreeBytes => new DriveInfo(directory).AvailableFreeSpace;
    public bool LowSpace => FreeBytes < reserve;

    // Only aggregate state leaves this method. The operator needs no account or run identifiers.
    internal Dictionary<string,long> QueueCounts()
    {
        using var db = Connect();
        using var command = db.CreateCommand();
        command.CommandText = """
            SELECT state, count(*) FROM runs
            WHERE state IN ('running','queued','paused','failed','uploading','confirm')
            GROUP BY state
            """;
        using var rows = command.ExecuteReader();
        Dictionary<string,long> counts = new();
        while (rows.Read()) counts.Add(rows.GetString(0),rows.GetInt64(1));
        return counts;
    }

    internal bool CanResumeQueue(long expected,Func<string,DocumentRun,bool> ready)
    {
        using var db = Connect();
        using var command = db.CreateCommand();
        command.CommandText = "SELECT account,id,body FROM runs WHERE state='queued'";
        using var rows = command.ExecuteReader();
        long checkedCount = 0;
        while (rows.Read())
        {
            var run = Decode<DocumentRun>(rows.GetString(2));
            if (run.Status != "queued" || run.Id != rows.GetString(1) || !ready(rows.GetString(0),run)) return false;
            checkedCount++;
        }
        return checkedCount == expected;
    }

    public void CheckSpace(long bytes = 0)
    {
        if (readOnly) throw new HistoryError(503,"History is currently read-only.");
        if (new DriveInfo(directory).AvailableFreeSpace < reserve + bytes)
            throw new HistoryError(507, "History storage is low. Uploads and processing are paused. Saved reviews remain readable.");
    }

    // SQLite's immediate transaction serializes compare-and-append across requests.
    public T Use<T>(string account, Func<HistorySession,T> work, bool write = false)
    {
        if (write) CheckSpace();
        using var db = Connect();
        using var transaction = db.BeginTransaction(deferred: !write);
        var result = work(new HistorySession(db, transaction, account));
        transaction.Commit();
        return result;
    }

    public DocumentRun Get(string account, string id) => Use(account, s => s.Get(id));
    public DocumentRun Change(string account, string id, Action<DocumentRun> edit) => Use(account, s => {
        var run = s.Get(id);
        edit(run);
        s.Save(run);
        return run;
    }, true);

    public (string Account,string Id)? Next()
    {
        using var db = Connect();
        using var cmd = db.CreateCommand();
        cmd.CommandText = "SELECT account,id FROM runs WHERE state='queued' ORDER BY created,position LIMIT 1";
        using var rows = cmd.ExecuteReader();
        return rows.Read() ? (rows.GetString(0),rows.GetString(1)) : null;
    }

    public void Recover()
    {
        using var db = Connect();
        using var cmd = db.CreateCommand();
        cmd.CommandText = "SELECT account,id FROM runs WHERE state='running'";
        List<(string,string)> abandoned = [];
        using (var rows = cmd.ExecuteReader())
            while (rows.Read()) abandoned.Add((rows.GetString(0),rows.GetString(1)));
        foreach (var (account,id) in abandoned)
            Change(account,id,run => {
                if (run.Status != "running") return;
                run.Log("system","Interrupted",new { run.Attempt, run.LastCompleted,
                    cost = "Unknown. An unanswered call may be charged again." });
                run.Status = "queued";
                run.Attempt = null;
            });
    }

    public string ObjectPath(string digest)
    {
        if (digest.Length != 64 || !digest.All(char.IsAsciiHexDigit))
            throw new InvalidDataException("Invalid object identifier.");
        return Path.Combine(directory, digest);
    }

    public string Verify(string digest)
    {
        var path = ObjectPath(digest);
        using var file = File.OpenRead(path);
        if (Convert.ToHexString(SHA256.HashData(file)) != digest)
            throw new InvalidDataException("Damaged saved file. Restore from backup.");
        return path;
    }

    public string Read(string digest) => File.ReadAllText(Verify(digest));
    public T Read<T>(string digest) => Decode<T>(Read(digest));
    public string Put(object value) => PutText(Encode(value));
    public string PutText(string text)
    {
        using var stream = new MemoryStream(Encoding.UTF8.GetBytes(text));
        return Publish(stream, false);
    }

    public string Publish(Stream input, bool pdf)
    {
        CheckSpace(input.CanSeek ? input.Length : 0);
        string temp = Path.Combine(directory,"." + NewId());
        try
        {
            string digest;
            using (var output = new FileStream(temp, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None))
            {
                input.CopyTo(output);
                output.Flush(true);
                output.Position = 0;
                if (pdf)
                {
                    Span<byte> header = stackalloc byte[5];
                    if (output.Length > 200L*1024*1024 || output.Read(header) != 5 || !header.SequenceEqual("%PDF-"u8))
                        throw HistoryError.Invalid("Choose a PDF under 200 MB.");
                    output.Position = 0;
                }
                digest = Convert.ToHexString(SHA256.HashData(output));
            }
            var target = ObjectPath(digest);
            try { File.Move(temp,target); }
            catch (IOException) when (File.Exists(target)) { Verify(digest); }
            if (OperatingSystem.IsLinux() || OperatingSystem.IsMacOS())
            {
                var fd = open(directory,0);
                if (fd < 0) throw new IOException("Could not open private storage.");
                try { if (fsync(fd) != 0) throw new IOException("Could not sync private storage."); }
                finally { close(fd); }
            }
            return digest;
        }
        finally { File.Delete(temp); }
    }

    [DllImport("libc")] private static extern int open(string path,int flags);
    [DllImport("libc")] private static extern int fsync(int fd);
    [DllImport("libc")] private static extern int close(int fd);
}

internal sealed class HistorySession(SqliteConnection db, SqliteTransaction transaction, string account)
{
    private SqliteCommand Command(string sql, params (string,object?)[] values)
    {
        var cmd = db.CreateCommand();
        cmd.Transaction = transaction;
        cmd.CommandText = sql;
        cmd.Parameters.AddWithValue("$account",account);
        foreach (var (name,value) in values) cmd.Parameters.AddWithValue("$"+name,value ?? DBNull.Value);
        return cmd;
    }

    public DocumentRun Get(string id)
    {
        using var cmd = Command("SELECT body FROM runs WHERE account=$account AND id=$id",("id",id));
        return HistoryStore.Decode<DocumentRun>(cmd.ExecuteScalar() as string ?? throw HistoryError.Missing());
    }

    public List<DocumentRun> List(string? batch = null, string? pdf = null)
    {
        using var cmd = Command("""
            SELECT body FROM runs WHERE account=$account AND ($batch IS NULL OR batch=$batch)
            AND ($pdf IS NULL OR pdf=$pdf) ORDER BY created DESC,position
            """,("batch",batch),("pdf",pdf));
        using var rows = cmd.ExecuteReader();
        List<DocumentRun> list = [];
        while (rows.Read()) list.Add(HistoryStore.Decode<DocumentRun>(rows.GetString(0)));
        return list;
    }

    // Additional results share the PDF and reading, but have their own revisions and verdicts.
    public void PublishOutputs(DocumentRun run, ReviewOutput[] outputs)
    {
        run.DebtPurpose = outputs[0].Data.DebtPurpose;
        run.AssignedDebtId = outputs[0].Data.AssignedDebtId;
        if (outputs.Length == 1) return;
        run.OutputGroup = run.Id;
        using var cmd = Command("SELECT max(position) FROM runs WHERE account=$account AND batch=$batch",("batch",run.Batch));
        var position = Convert.ToInt32(cmd.ExecuteScalar());
        foreach (var (data,content) in outputs.Skip(1))
        {
            var output = new DocumentRun {
                Id=HistoryStore.NewId(), Batch=run.Batch, Position=++position, Input=run.Input, OutputGroup=run.Id,
                Created=run.Created, Model=run.Model, Engine=run.Engine, Configuration=run.Configuration, Personal=run.Personal,
                Pdf=run.Pdf, Snapshot=run.Snapshot, VerifiedPath=run.VerifiedPath, VerifiedDebtIds=run.VerifiedDebtIds,
                DebtPurpose=data.DebtPurpose, AssignedDebtId=data.AssignedDebtId, LastCompleted="Validation",
                Status=data.ValidationError==null ? "complete" : "draft"
            };
            var kind = data.ValidationError==null ? run.Versions[^1].Kind : "Original draft";
            output.Versions.Add(new(HistoryStore.NewId(),content,DateTimeOffset.UtcNow,"system",kind));
            output.Log("system",kind,new {sourceRun=run.Id,output.DebtPurpose},output.Head);
            Save(output);
            run.Log("system","Additional result",new {output.Id,output.DebtPurpose},run.Head);
        }
    }

    public void Save(DocumentRun run)
    {
        using var cmd = Command("""
            INSERT INTO runs(account,id,batch,position,state,created,pdf,body)
            VALUES($account,$id,$batch,$position,$state,$created,$pdf,$body)
            ON CONFLICT(account,id) DO UPDATE SET state=excluded.state,pdf=excluded.pdf,body=excluded.body
            """,("id",run.Id),("batch",run.Batch),("position",run.Position),("state",run.Status),
            ("created",run.Created.ToString("O")),("pdf",run.Pdf),("body",HistoryStore.Encode(run)));
        cmd.ExecuteNonQuery();
    }

    public T? Find<T>(string kind,string id) where T:class
    {
        using var cmd = Command("SELECT body FROM records WHERE account=$account AND kind=$kind AND id=$id",
            ("kind",kind),("id",id));
        return cmd.ExecuteScalar() is string body ? HistoryStore.Decode<T>(body) : null;
    }

    public List<T> All<T>(string kind)
    {
        using var cmd = Command("SELECT body FROM records WHERE account=$account AND kind=$kind ORDER BY rowid DESC",("kind",kind));
        using var rows = cmd.ExecuteReader();
        List<T> list = [];
        while (rows.Read()) list.Add(HistoryStore.Decode<T>(rows.GetString(0)));
        return list;
    }

    public void Set(string kind,string id,object value)
    {
        using var cmd = Command("""
            INSERT INTO records(account,kind,id,body) VALUES($account,$kind,$id,$body)
            ON CONFLICT(account,kind,id) DO UPDATE SET body=excluded.body
            """,("kind",kind),("id",id),("body",HistoryStore.Encode(value)));
        cmd.ExecuteNonQuery();
    }
}
