using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using MelloRoos.Finder;

if (args.Contains("--check"))
    return FinderCheck.Run();

var listen = ListenUrl();
var builder = WebApplication.CreateBuilder(args);
builder.WebHost.UseUrls(listen);

var app = builder.Build();
app.UseDefaultFiles();
app.UseStaticFiles();

app.MapPost("/api/scan", (ScanRequest req) =>
{
    var path = req.Path?.Trim();
    if (string.IsNullOrWhiteSpace(path))
        return Results.BadRequest(new { error = "Enter a folder path." });
    if (!Directory.Exists(path))
        return Results.BadRequest(new { error = "That folder does not exist on this computer." });

    try
    {
        var scan = ActiveRmaFinder.Scan(path);
        return Results.Ok(new
        {
            root = Path.GetFullPath(path),
            count = scan.Files.Count,
            files = scan.Files.Select(h => new
            {
                h.Name,
                h.RelativePath,
                h.FullPath,
                h.CfdFolder,
                h.Bytes,
                modified = h.Modified.ToString("yyyy-MM-dd HH:mm")
            }),
            missing = scan.MissingFolders.Select(f => new
            {
                f.Name,
                f.RelativePath,
                f.FullPath
            })
        });
    }
    catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
    {
        return Results.BadRequest(new { error = "Could not read that folder." });
    }
});

app.MapPost("/api/browse", () =>
{
    try
    {
        var picked = PickFolder();
        if (picked is null)
            return Results.Ok(new { cancelled = true });
        return Results.Ok(new { cancelled = false, path = picked });
    }
    catch (Exception ex)
    {
        app.Logger.LogWarning(ex, "Folder dialog failed");
        return Results.Json(
            new { error = "The folder window did not open. Paste the folder path instead." },
            statusCode: StatusCodes.Status501NotImplemented);
    }
});

var openBrowser = Environment.GetEnvironmentVariable("MELLOROOS_FINDER_NO_BROWSER") != "1";
app.Lifetime.ApplicationStarted.Register(() =>
{
    Console.WriteLine($"Active RMA finder is at {listen}");
    Console.WriteLine("Close this window to stop.");
    if (openBrowser)
        OpenBrowser(listen);
});

app.Run();
return 0;

static string ListenUrl()
{
    var chosen = Environment.GetEnvironmentVariable("MELLOROOS_FINDER_URL");
    if (!string.IsNullOrWhiteSpace(chosen))
        return chosen;

    for (var port = 5088; port <= 5097; port++)
    {
        if (PortFree(port))
            return $"http://127.0.0.1:{port}";
    }

    return "http://127.0.0.1:5088";
}

static bool PortFree(int port)
{
    try
    {
        var listener = new TcpListener(IPAddress.Loopback, port);
        listener.Start();
        listener.Stop();
        return true;
    }
    catch (SocketException)
    {
        return false;
    }
}

static void OpenBrowser(string url)
{
    try
    {
        Process.Start(new ProcessStartInfo { FileName = url, UseShellExecute = true });
    }
    catch
    {
        // The page is still served if the browser does not open.
    }
}

static string? PickFolder()
{
    if (OperatingSystem.IsWindows())
    {
        return RunPicker(
            "powershell.exe",
            "-NoProfile",
            "-STA",
            "-Command",
            """
            Add-Type -AssemblyName System.Windows.Forms
            $d = New-Object System.Windows.Forms.FolderBrowserDialog
            $d.Description = 'Select the folder that contains your RMA PDFs'
            $d.UseDescriptionForTitle = $true
            if ($d.ShowDialog() -eq 'OK') { Write-Output $d.SelectedPath }
            """);
    }

    if (OperatingSystem.IsMacOS())
    {
        return RunPicker(
            "osascript",
            "-e",
            "POSIX path of (choose folder with prompt \"Select the folder that contains your RMA PDFs\")");
    }

    throw new PlatformNotSupportedException("Paste the folder path.");
}

static string? RunPicker(string fileName, params string[] args)
{
    using var process = new Process();
    process.StartInfo = new ProcessStartInfo
    {
        FileName = fileName,
        RedirectStandardOutput = true,
        RedirectStandardError = true,
        UseShellExecute = false,
        CreateNoWindow = true
    };
    foreach (var arg in args)
        process.StartInfo.ArgumentList.Add(arg);

    process.Start();
    var output = process.StandardOutput.ReadToEnd();
    process.WaitForExit();
    if (process.ExitCode != 0)
        return null;

    var path = output.Trim().TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
    return path.Length == 0 ? null : path;
}

record ScanRequest(string? Path);
