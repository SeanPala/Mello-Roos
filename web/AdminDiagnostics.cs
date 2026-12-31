using System.Text.Json;
using System.Text.RegularExpressions;
using MelloRoos.Web.History;
using Microsoft.Data.Sqlite;

namespace MelloRoos.Web;

internal static class AdminDiagnostics
{
    private record Backup(string Status, DateTimeOffset? CheckedAt = null, DateTimeOffset? SnapshotAt = null);

    private static Backup BackupState(HistoryStore? history)
    {
        if (history == null) return new("disabled");
        try
        {
            var file = new FileInfo(Path.Combine(history.Root,"backup-status.json"));
            if (!file.Exists || file.Length > 4096 || file.LinkTarget != null) return new("unknown");
            using var doc = JsonDocument.Parse(File.ReadAllBytes(file.FullName));
            var marker = doc.RootElement.Deserialize<Backup>(HistoryStore.Json);
            var now = DateTimeOffset.UtcNow;
            if (marker is not { Status: "verified" or "failed", CheckedAt: { } check } ||
                check > now || marker.SnapshotAt > check) return new("unknown");
            if (marker.Status == "failed") return marker with { Status = "degraded" };
            if (marker.SnapshotAt is not { } snapshot ||
                !doc.RootElement.TryGetProperty("database", out var digest) ||
                digest.ValueKind != JsonValueKind.String ||
                !Regex.IsMatch(digest.GetString()!, @"\A[A-F0-9]{64}\z")) return new("unknown");
            if (now - snapshot > TimeSpan.FromHours(26)) return marker with { Status = "stale" };
            return now - check > TimeSpan.FromHours(2) ? marker with { Status = "degraded" } : marker;
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or JsonException)
        { return new("unknown"); }
    }

    [System.Runtime.InteropServices.DllImport("libc")] private static extern int access(string path,int mode);

    // Check execute access for the service account, not just any execute bit.
    internal static bool Executable(string path) =>
        File.Exists(path) && (OperatingSystem.IsWindows() || access(path,1) == 0);

    internal static bool Installed(string tool) => Path.IsPathFullyQualified(tool) ? Executable(tool) :
        (Environment.GetEnvironmentVariable("PATH") ?? "").Split(Path.PathSeparator)
            .Where(Path.IsPathFullyQualified).Any(dir => Executable(Path.Combine(dir,tool)));

    private static Dictionary<string,bool> Tools()
    {
        bool Asset(string name) => File.Exists(Path.Combine(AppContext.BaseDirectory,name));
        return new()
        {
            ["cfd-review"] = Executable(Path.Combine(AppContext.BaseDirectory,"cfd-review")),
            ["workflow-tools"] = Executable(Path.Combine(AppContext.BaseDirectory,"workflow-tools")),
            ["staged templates"] = Asset("baml_src/staged/extraction.baml") && Asset("baml_src/staged/extraction_prompt.baml"),
            ["exporter"] = Asset("scripts/export_cfd_rate_review.py") && Asset("catalog/calculation_types.json"),
            ["backup"] = Asset("scripts/history_backup.py"),
            ["python3"] = Installed(Environment.GetEnvironmentVariable("MELLOROOS_PYTHON_PATH") ?? "python3"),
            ["pdftotext"] = Installed("pdftotext"), ["pdftoppm"] = Installed("pdftoppm"),
            ["pdfinfo"] = Installed("pdfinfo"), ["tesseract"] = Installed("tesseract")
        };
    }

    private static bool Check(Action test)
    {
        try { test(); return true; }
        catch (Exception e) when (e is not OutOfMemoryException) { return false; }
    }

    private static string? Version()
    {
        var file = new FileInfo(Path.Combine(AppContext.BaseDirectory,"release.sha"));
        if (!file.Exists || file.Length > 64) return null;
        var sha = File.ReadAllText(file.FullName).Trim();
        return Regex.IsMatch(sha,@"\A[a-f0-9]{40}\z") ? sha : null;
    }

    public static void Map(WebApplication app, ReviewerAccess access, ReleaseMaintenance maintenance,
        HistoryStore? history, HistoryWorker? worker, bool readOnly, Func<int> pendingResults,
        Func<bool> busy, string workbook, string? library, string? keys, bool workbookOnly)
    {
        // Resolve once, before an operator can move the current symlink.
        var release = Version();
        app.MapGet("/admin.html", (HttpContext ctx) =>
        {
            if (!access.IsAdmin(ctx)) return Results.StatusCode(403);
            ctx.Response.Headers.CacheControl = "private, no-store";
            return Results.Stream(typeof(AdminDiagnostics).Assembly.GetManifestResourceStream("Admin.html")!, "text/html; charset=utf-8");
        });
        app.MapGet("/api/admin/diagnostics", (HttpContext ctx) =>
        {
            if (!access.IsAdmin(ctx)) return Results.StatusCode(403);
            ctx.Response.Headers.CacheControl = "private, no-store";
            var mode = history == null ? "browser" : readOnly ? "recovery" : "pilot";
            var tools = Tools();
            var checks = new
            {
                workbook = workbookOnly && Check(() => ActiveDebtListing.Load(workbook)),
                library = library != null && Check(() => Directory.EnumerateFileSystemEntries(library).Any()),
                sessionKeys = Directory.Exists(keys),
                connectorsOff = !WorkflowProviders.Enabled("jev") && !WorkflowProviders.Enabled("clairic"),
                pilotRestricted = history == null || access.PilotRestricted
            };
            Dictionary<string,long>? counts = null;
            long? free = null, capacity = null;
            try
            {
                counts = history?.QueueCounts();
                free = history?.FreeBytes;
                if (history != null) capacity = new DriveInfo(history.Root).TotalSize;
            }
            catch (Exception e) when (e is IOException or SqliteException or UnauthorizedAccessException) { }
            var held = maintenance.Held;
            var activeRequests = maintenance.ActiveRequests;
            var unclaimed = pendingResults();
            var extracting = busy();
            var state = history == null ? "disabled" : readOnly ? "read-only" : worker!.State;
            var quiet = held && activeRequests == 0 && unclaimed == 0 && !extracting;
            var stopped = quiet && state == "held" && counts != null && counts.GetValueOrDefault("running") == 0;
            var drained = quiet && (mode != "pilot" || stopped && counts!.GetValueOrDefault("queued") == 0);
            var resumeReady = mode == "pilot" && stopped && tools["python3"] && tools["pdfinfo"] &&
                tools["pdftotext"] && tools["pdftoppm"] && tools["tesseract"] &&
                worker!.CanResumeQueue(counts!.GetValueOrDefault("queued"));
            return Results.Ok(new
            {
                release, mode, tools, checks, solePilot = access.SolePilot(ctx.User.Identity!.Name!),
                storage = new { freeBytes = free, capacityBytes = capacity, reserveBytes = history?.ReserveBytes },
                queue = new { state, counts, activeRequests, unclaimed, extracting, held, drained, resumeReady },
                backup = BackupState(history)
            });
        });
    }
}
