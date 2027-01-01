using System.Collections.Concurrent;
using System.IO.Compression;
using System.Text;
using System.Net;
using System.Security.Claims;
using System.Text.Json;
using System.Threading.RateLimiting;
using MelloRoos;
using MelloRoos.Models;
using MelloRoos.Web;
using MelloRoos.Web.History;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Authentication.Cookies;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.HttpOverrides;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.Server.Kestrel.Core;
using Microsoft.Data.SqlClient;

const long MaxUploadBytes = 200L * 1024 * 1024;
var indentedJson = new JsonSerializerOptions { WriteIndented = true };
var requireLogin = string.Equals(Environment.GetEnvironmentVariable("MELLOROOS_WEB_REQUIRE_LOGIN"),
    "true", StringComparison.OrdinalIgnoreCase);
var behindLocalProxy = string.Equals(Environment.GetEnvironmentVariable("MELLOROOS_WEB_BEHIND_LOCAL_PROXY"),
    "true", StringComparison.OrdinalIgnoreCase);
var keyPath = Environment.GetEnvironmentVariable("MELLOROOS_WEB_KEY_PATH");
var lookupMode = Environment.GetEnvironmentVariable("MELLOROOS_DEBT_LOOKUP")?.Trim().ToLowerInvariant() ?? "workbook";
if (lookupMode is not ("workbook" or "sql"))
    throw new InvalidOperationException("Set MELLOROOS_DEBT_LOOKUP to workbook or sql.");
var sqlPathLookup = lookupMode == "sql";
var sqlDocuments = new SqlDebtDocuments(Environment.GetEnvironmentVariable(SqlDebtStatusLookup.ConnectionStringVariable) ?? "");
var checkDebtStatus = !sqlPathLookup && string.Equals(Environment.GetEnvironmentVariable("MELLOROOS_WEB_CHECK_DEBT_STATUS"),
    "true", StringComparison.OrdinalIgnoreCase);

var clientsPath = Environment.GetEnvironmentVariable("MELLOROOS_CLIENTS_PATH")
    ?? Path.GetFullPath(Path.Combine("data", "clients.json"));
var debtListingPath = Environment.GetEnvironmentVariable("MELLOROOS_DEBT_LISTING_PATH")
    ?? Path.Combine(Path.GetDirectoryName(Path.GetFullPath(clientsPath))!, "DebtId_Listing.xlsx");
var libraryRoot = Environment.GetEnvironmentVariable("MELLOROOS_RMA_LIBRARY_ROOT");
var rmaLibrary = string.IsNullOrWhiteSpace(libraryRoot) ? null : new ServerRmaLibrary(libraryRoot);

if (args.Length > 0 && args[0] == "client")
    return ClientAdmin.Run(new ClientStore(clientsPath), args[1..]);

if (args.Length > 0 && args[0] == "check-debt-documents")
{
    try
    {
        await sqlDocuments.ProbeAsync();
        Console.WriteLine("SQL connection, permissions, and DebtDocuments schema verified.");
        if (args.Length > 1)
        {
            if (SqlDebtDocuments.CanonicalPath(args[1]) is null)
            {
                Console.Error.WriteLine("Enter a full CA library RMA path, including the county and Docs folder.");
                return 1;
            }

            var matches = await sqlDocuments.FindAsync([args[1]], CancellationToken.None);
            var ids = matches.Single().CandidateDebtIds;
            Console.WriteLine(ids.Length == 0 ? "No exact DebtDocuments match for the test path."
                : $"Exact test path candidate IDs ({ids.Length}): {string.Join(", ", ids)}");
        }
        return 0;
    }
    catch (Exception ex) when (ex is SqlException or ArgumentException or InvalidOperationException or DebtStatusException)
    {
        Console.Error.WriteLine(SqlDebtDocuments.Explain(ex).Message);
        return 1;
    }
}

if (behindLocalProxy && !requireLogin)
    throw new InvalidOperationException("Hosted mode requires MELLOROOS_WEB_REQUIRE_LOGIN=true.");

var builder = WebApplication.CreateBuilder(args);
var store = new ClientStore(clientsPath);
var access = new ReviewerAccess(requireLogin);
builder.Services.AddSingleton(store);
builder.Services.AddSingleton(new ProviderModelCatalog(new HttpClient(new HttpClientHandler
{
    AllowAutoRedirect = false,
    UseCookies = false
})));
var sqlRuns = new SqlRunStore(Path.Combine(Path.GetDirectoryName(Path.GetFullPath(clientsPath))!, "sql-runs"));

builder.Services.Configure<KestrelServerOptions>(o => o.Limits.MaxRequestBodySize = MaxUploadBytes);
builder.Services.Configure<FormOptions>(o => o.MultipartBodyLengthLimit = MaxUploadBytes);

if (behindLocalProxy)
{
    builder.Services.Configure<ForwardedHeadersOptions>(options =>
    {
        options.ForwardedHeaders = ForwardedHeaders.XForwardedFor | ForwardedHeaders.XForwardedProto;
        options.ForwardLimit = 1;
        options.KnownIPNetworks.Clear();
        options.KnownProxies.Clear();
        options.KnownProxies.Add(IPAddress.Loopback);
    });
}

if (!string.IsNullOrWhiteSpace(keyPath))
{
    builder.Services.AddDataProtection()
        .SetApplicationName("MelloRoos.Web")
        .PersistKeysToFileSystem(Directory.CreateDirectory(keyPath));
}

builder.Services
    .AddAuthentication(CookieAuthenticationDefaults.AuthenticationScheme)
    .AddCookie(o =>
    {
        o.Cookie.Name = "mr_session";
        o.Cookie.HttpOnly = true;
        o.Cookie.SameSite = SameSiteMode.Strict;
        o.Cookie.SecurePolicy = behindLocalProxy ? CookieSecurePolicy.Always : CookieSecurePolicy.SameAsRequest;
        o.ExpireTimeSpan = TimeSpan.FromHours(12);
        o.SlidingExpiration = true;
        o.LoginPath = "/login.html";
        o.Events.OnRedirectToLogin = ctx =>
        {
            if (ctx.Request.Path.StartsWithSegments("/api"))
                ctx.Response.StatusCode = StatusCodes.Status401Unauthorized;
            else
                ctx.Response.Redirect(ctx.RedirectUri);
            return Task.CompletedTask;
        };
        // Re-check the account on every request so revoking a client cuts off live sessions too.
        o.Events.OnValidatePrincipal = async ctx =>
        {
            var name = ctx.Principal?.Identity?.Name;
            var account = name is null ? null : store.Find(name);
            if (account is null || !account.IsActive(ClientStore.Today()))
            {
                ctx.RejectPrincipal();
                await ctx.HttpContext.SignOutAsync();
            }
        };
    });
builder.Services.AddAuthorization();

builder.Services.AddRateLimiter(o =>
{
    o.RejectionStatusCode = StatusCodes.Status429TooManyRequests;
    o.AddPolicy("login", ctx => RateLimitPartition.GetFixedWindowLimiter(
        ctx.Connection.RemoteIpAddress?.ToString() ?? "unknown",
        _ => new FixedWindowRateLimiterOptions { PermitLimit = 10, Window = TimeSpan.FromMinutes(5) }));
});

var jobGate = new SemaphoreSlim(1, 1);
var maintenance = new ReleaseMaintenance();
var historyPath = Environment.GetEnvironmentVariable("MELLOROOS_HISTORY_PATH");
HistoryStore? historyStore = null;
HistoryWorker? historyWorker = null;
var historyReadOnly = false;
if (!string.IsNullOrWhiteSpace(historyPath))
{
    if (Environment.GetEnvironmentVariable("MELLOROOS_HISTORY_READ_ONLY") is { Length: > 0 } setting &&
        !bool.TryParse(setting, out historyReadOnly))
        throw new InvalidOperationException("Set MELLOROOS_HISTORY_READ_ONLY to true or false.");
    var directory = Path.GetFullPath(historyPath);
    if (!Path.IsPathFullyQualified(historyPath) || directory.StartsWith(builder.Environment.WebRootPath + Path.DirectorySeparatorChar, StringComparison.Ordinal)
        || directory == builder.Environment.WebRootPath)
        throw new InvalidOperationException("Choose an absolute, private history path outside the web root.");
    historyStore = new HistoryStore(Path.Combine(directory,"history-v1"), historyReadOnly);
    builder.Services.AddSingleton(sp => new HistoryWorker(historyStore,jobGate,maintenance,
        account => access.CanUseHistory(account) && (!requireLogin || store.Find(account)?.IsActive(ClientStore.Today()) == true),
        sp.GetRequiredService<ILogger<HistoryWorker>>()));
    if (!historyReadOnly) builder.Services.AddHostedService(sp => sp.GetRequiredService<HistoryWorker>());
}
using var queueOwner = historyStore?.OwnQueue();
var app = builder.Build();
if (historyStore != null) historyWorker = app.Services.GetRequiredService<HistoryWorker>();

if (behindLocalProxy)
{
    app.UseForwardedHeaders();
    app.Use(async (ctx, next) =>
    {
        if (!ctx.Request.IsHttps)
        {
            ctx.Response.StatusCode = StatusCodes.Status403Forbidden;
            return;
        }
        await next();
    });
}

app.UseRateLimiter();
app.UseAuthentication();
app.UseAuthorization();

app.Use(async (ctx, next) =>
{
    if (!requireLogin)
    {
        var origin = ctx.Request.Headers.Origin;
        var localOrigin = $"{ctx.Request.Scheme}://{ctx.Request.Host}";
        if (ctx.Connection.RemoteIpAddress is not { } address || !IsLoopback(address)
            || !IsLocalHost(ctx.Request.Host.Host)
            || (origin.Count > 0 && !string.Equals(origin.ToString(), localOrigin, StringComparison.OrdinalIgnoreCase)))
        {
            ctx.Response.StatusCode = StatusCodes.Status403Forbidden;
            return;
        }
        await next();
        return;
    }
    var path = ctx.Request.Path;
    var isPublic = path == "/login.html" || path.StartsWithSegments("/api/login") || path == "/app.css";
    if (!isPublic && ctx.User.Identity?.IsAuthenticated != true)
    {
        await ctx.ChallengeAsync();
        return;
    }
    await next();
});

// Apply the same boundary to every history operation, including file reads
// and uploads, before serving static files or binding request bodies.
app.Use(async (ctx, next) =>
{
    var path = ctx.Request.Path;
    var history = historyStore != null && path.StartsWithSegments("/api/history");
    var admin = path.StartsWithSegments("/api/admin") || path.StartsWithSegments("/admin.html");
    if (history || admin)
    {
        ctx.Response.Headers.CacheControl = "private, no-store";
        if (history ? !access.CanUseHistory(HistoryApi.Account(ctx)) : !access.IsAdmin(ctx))
        {
            ctx.Response.StatusCode = StatusCodes.Status403Forbidden;
            return;
        }
    }
    await next();
});

app.UseDefaultFiles(new DefaultFilesOptions { DefaultFileNames = ["cfd-review.html", "index.html"] });
app.UseStaticFiles();
app.Use(maintenance.GuardAsync);

app.MapPost("/api/login", async (LoginRequest req, HttpContext ctx, ClientStore clients) =>
{
    if (!requireLogin)
        return Results.NotFound();
    var account = clients.Authenticate(req.Name ?? "", req.Password ?? "");
    if (account is null)
        return Results.Unauthorized();

    var identity = new ClaimsIdentity([new Claim(ClaimTypes.Name, account.Name)], CookieAuthenticationDefaults.AuthenticationScheme);
    await ctx.SignInAsync(new ClaimsPrincipal(identity));
    return Results.Ok(new { account.Name, account.ExpiresOn });
}).RequireRateLimiting("login");

app.MapPost("/api/logout", async (HttpContext ctx) =>
{
    await ctx.SignOutAsync();
    return Results.Ok();
});

app.MapGet("/api/me", (HttpContext ctx, ClientStore clients) =>
{
    ctx.Response.Headers.CacheControl = "private, no-store";
    var historyEnabled = historyStore != null && access.CanUseHistory(HistoryApi.Account(ctx));
    var readOnly = historyEnabled && historyReadOnly;
    var admin = access.IsAdmin(ctx);
    if (!requireLogin)
        return Results.Ok(new { requireLogin, historyEnabled, historyReadOnly = readOnly, admin, lookupSource = lookupMode });
    var account = clients.Find(ctx.User.Identity!.Name!)!;
    return Results.Ok(new { requireLogin, historyEnabled, historyReadOnly = readOnly, admin,
        account.Name, account.ExpiresOn, lookupSource = lookupMode });
});

if (historyStore != null)
    new HistoryApi(historyStore,historyWorker!,rmaLibrary,MatchLibraryPdfAsync,CanSendPersonalKey,historyReadOnly).Map(app);

var reviewRuns = new ConcurrentDictionary<(string Account, Guid Id), ReviewRun>();
AdminDiagnostics.Map(app, access, maintenance, historyStore, historyWorker, historyReadOnly,
    () => reviewRuns.Values.Count(run => run.Background && !run.Collected && !run.Expired),
    () => jobGate.CurrentCount == 0, debtListingPath, libraryRoot, keyPath, !sqlPathLookup && !checkDebtStatus);
// Expire unclaimed results even when no browsers are polling. Do not retain
// worker closures (which can contain a personal key) during this window.
using var reviewCleanup = new Timer(_ =>
{
    foreach (var entry in reviewRuns)
        if (entry.Value.Expired) reviewRuns.TryRemove(entry);
}, null, TimeSpan.FromMinutes(1), TimeSpan.FromMinutes(1));

var extractionProgress = new ConcurrentDictionary<(string Account, Guid Id), string>();

app.MapGet("/api/extract/{id:guid}/progress", (Guid id, HttpContext ctx, int? after) =>
{
    ctx.Response.Headers.CacheControl = "no-store";
    var key = (ctx.User.Identity?.Name ?? "", id);
    if (reviewRuns.TryGetValue(key, out var run)) return Results.Ok(run.Snapshot(after ?? 0));
    return extractionProgress.TryGetValue(key, out var step)
        ? Results.Ok(new { step })
        : Results.NotFound();
});

app.MapPost("/api/folder/scan", async (FolderScanRequest req, CancellationToken ct) =>
{
    if (req.Paths is null || req.Paths.Any(path => string.IsNullOrWhiteSpace(path)))
        return Results.BadRequest(new { error = "Select a folder with valid file paths." });
    if (sqlPathLookup)
    {
        try
        {
            var matched = await FindSqlPathsAsync(req.Paths.Distinct(StringComparer.Ordinal), ct);
            return Results.Ok(new { files = matched, sqlStatusEnabled = false, lookupSource = lookupMode });
        }
        catch (DebtStatusException ex)
        {
            return DebtStatusError(ex);
        }
    }

    if (LoadDebtListing() is not { } listing)
        return DebtListingUnavailable();

    var files = req.Paths.Distinct(StringComparer.Ordinal)
        .Select(listing.Find)
        .OfType<FolderRma>()
        .OrderBy(file => file.RelativePath, StringComparer.OrdinalIgnoreCase)
        .ToArray();
    var lookup = checkDebtStatus ? SqlDebtStatusLookup.FromEnvironment() : null;
    if (lookup is null)
        return Results.Ok(new { files, sqlStatusEnabled = false, lookupSource = lookupMode });

    try
    {
        var statuses = await lookup.GetStatusesAsync(files.SelectMany(file => file.CandidateDebtIds), ct);
        files = files.Select(file => file.WithVerifiedStatuses(statuses)).ToArray();
        return Results.Ok(new { files, sqlStatusEnabled = true, lookupSource = lookupMode });
    }
    catch (DebtStatusException ex)
    {
        return DebtStatusError(ex);
    }
});

async Task<Dictionary<string,FolderRma>> LibraryMatchesAsync(IEnumerable<string> paths, CancellationToken ct)
{
    if (sqlPathLookup)
        return (await FindSqlPathsAsync(paths, ct)).ToDictionary(file => file.RelativePath);
    if (LoadDebtListing() is not { } listing) return [];
    return paths.Select(listing.FindExact).OfType<FolderRma>().ToDictionary(file => file.RelativePath);
}

async Task<FolderRma?> MatchLibraryPdfAsync(string path, int? chosen, int? manual, CancellationToken ct)
{
    var match = (await LibraryMatchesAsync([path], ct)).GetValueOrDefault(path);
    if (chosen is int id && match?.MatchPaths.ContainsKey(id) != true)
        throw new DebtStatusException("The selected Debt ID no longer matches this exact path.");
    if (match is not { CandidateDebtIds.Length: > 0 }) return null;
    if (manual != null)
        throw new DebtStatusException("This PDF has matching Debt IDs. Refresh the library to review them.");
    return match;
}

app.MapGet("/api/library", async (string? path, HttpContext ctx) =>
{
    ctx.Response.Headers.CacheControl = "no-store";
    if (rmaLibrary is null)
        return Results.Problem("The RMA library is not configured.", statusCode: 503);
    try
    {
        var contents = rmaLibrary.List(path ?? "");
        var matches = await LibraryMatchesAsync(contents.Where(e => !e.IsDirectory).Select(e => e.RelativePath), ctx.RequestAborted);
        var entries = contents.Select(entry => new
        {
            entry.RelativePath,
            entry.Name,
            entry.IsDirectory,
            Match = matches.GetValueOrDefault(entry.RelativePath)
        }).ToArray();
        return Results.Ok(new { path = path ?? "", entries, lookupSource = lookupMode });
    }
    catch (DebtStatusException ex) { return DebtStatusError(ex); }
    catch (Exception ex) when (ex is ArgumentException or DirectoryNotFoundException or IOException or UnauthorizedAccessException)
    {
        return Results.BadRequest(new { error = ex.Message });
    }
});

app.MapGet("/api/library/scan", async (string? path, HttpContext ctx) =>
{
    ctx.Response.Headers.CacheControl = "no-store";
    if (rmaLibrary is null)
        return Results.Problem("The RMA library is not configured.", statusCode: 503);
    try
    {
        var contents = rmaLibrary.ListRmasBelow(path ?? "");
        var matches = await LibraryMatchesAsync(contents.Select(e => e.RelativePath), ctx.RequestAborted);
        var files = contents
            .Select(file => new { file.RelativePath, file.Name, Match = matches.GetValueOrDefault(file.RelativePath) })
            .ToArray();
        return Results.Ok(new { path = path ?? "", files, lookupSource = lookupMode });
    }
    catch (DebtStatusException ex) { return DebtStatusError(ex); }
    catch (Exception ex) when (ex is ArgumentException or DirectoryNotFoundException or IOException
        or UnauthorizedAccessException or InvalidOperationException)
    {
        return Results.BadRequest(new { error = ex.Message });
    }
});

app.MapPost("/api/library/lookup", async (LibraryPathRequest input, HttpContext ctx) =>
{
    ctx.Response.Headers.CacheControl = "no-store";
    if (rmaLibrary is null)
        return Results.Problem("The RMA library is not configured.", statusCode: 503);
    try
    {
        var file = rmaLibrary.LookupPdf(input.Path ?? "");
        var match = await MatchLibraryPdfAsync(file.RelativePath, null, null, ctx.RequestAborted);
        return Results.Ok(new { file.RelativePath, file.Name, match });
    }
    catch (DebtStatusException ex) { return DebtStatusError(ex); }
    catch (Exception ex) when (ex is ArgumentException or FileNotFoundException or IOException or UnauthorizedAccessException)
    {
        return Results.BadRequest(new { error = ex.Message });
    }
});

app.MapGet("/api/library/pdf", (string path, HttpContext ctx) =>
{
    ctx.Response.Headers.CacheControl = "no-store";
    if (rmaLibrary is null)
        return Results.Problem("The RMA library is not configured.", statusCode: 503);
    try
    {
        var file = rmaLibrary.Pdf(path);
        return Results.File(file.OpenRead(), "application/pdf", enableRangeProcessing: true);
    }
    catch (Exception ex) when (ex is ArgumentException or FileNotFoundException or IOException or UnauthorizedAccessException)
    {
        return Results.BadRequest(new { error = ex.Message });
    }
});

app.MapPost("/api/models/discover", async (ModelDiscoveryRequest input, HttpContext ctx,
    ProviderModelCatalog catalog, CancellationToken ct) =>
{
    ctx.Response.Headers.CacheControl = "no-store";
    if (!CanSendPersonalKey(ctx.Request))
        return Results.BadRequest(new { error = "Use HTTPS to send an API key." });

    var key = input.ApiKey?.Trim() ?? "";
    if (!ProviderModelCatalog.IsValidKey(key))
        return Results.BadRequest(new { error = "Enter a valid API key." });

    var detected = ProviderModelCatalog.Identify(key);
    var provider = string.IsNullOrWhiteSpace(input.Provider) ? detected : input.Provider;
    if (provider is null)
        return Results.BadRequest(new { error = "This key format is unfamiliar. Select its provider and try again." });
    if (ProviderModelCatalog.ExtractionProvider(provider) is null && provider != "cursor")
        return Results.BadRequest(new { error = "Select a supported provider." });
    if (detected is not null && provider != detected)
        return Results.BadRequest(new { error = "The API key format does not match the selected provider." });

    try
    {
        return Results.Ok(await catalog.DiscoverAsync(provider, key, ct));
    }
    catch (HttpRequestException ex) when (ex.StatusCode is HttpStatusCode.Unauthorized or HttpStatusCode.Forbidden)
    {
        return Results.UnprocessableEntity(new { error = "The provider rejected the API key or denied access to its model list." });
    }
    catch (HttpRequestException ex) when (ex.StatusCode == HttpStatusCode.TooManyRequests)
    {
        return Results.Problem("The provider rate-limited model discovery. Try again shortly.", statusCode: 429);
    }
    catch (Exception ex) when ((ex is HttpRequestException or JsonException or KeyNotFoundException
            or InvalidOperationException or OperationCanceledException) && !ct.IsCancellationRequested)
    {
        return Results.Problem("Could not load the provider's model list. Try again.", statusCode: 502);
    }
});

app.MapPost("/api/extract", (HttpRequest request, CancellationToken ct) =>
    RunExtractionAsync(request, false, ct)).DisableAntiforgery();
app.MapPost("/api/extract/personal", (HttpRequest request, CancellationToken ct) =>
    RunExtractionAsync(request, true, ct)).DisableAntiforgery();

app.MapGet("/api/extract/{id:guid}/result", (Guid id, HttpContext ctx) =>
{
    ctx.Response.Headers.CacheControl = "no-store";
    if (!reviewRuns.TryGetValue((ctx.User.Identity?.Name ?? "", id), out var run) || !run.Background)
        return Results.NotFound();
    if (run.Result is not { } result) return Results.Accepted();
    ctx.Response.OnCompleted(() => { run.Collected = true; return Task.CompletedTask; });
    return result;
});

app.MapPost("/api/extract/{id:guid}/cancel", (Guid id, HttpContext ctx) =>
{
    if (!reviewRuns.TryGetValue((ctx.User.Identity?.Name ?? "", id), out var run))
        return Results.NotFound();
    if (run.Result is not null) return Results.Conflict();
    run.Stop();
    return Results.Accepted();
});

async Task<IResult> RunReviewAsync(HttpRequest request, string initial, Func<ReviewRun, Task<IResult>> execute)
{
    var tracked = Guid.TryParse(request.Headers["X-Extraction-Run"], out var id);
    var background = request.Headers["Prefer"] == "respond-async";
    if (background && !tracked)
        return Results.BadRequest(new { error = "A run identifier is required for background processing." });
    var key = (request.HttpContext.User.Identity?.Name ?? "", id);
    var run = new ReviewRun(background ? app.Lifetime.ApplicationStopping : request.HttpContext.RequestAborted, background);
    var registered = false;
    try
    {
        run.Begin(initial, 300);
        if (tracked)
        {
            registered = reviewRuns.TryAdd(key, run);
            if (!registered) return Results.Conflict(new { error = "This extraction is already registered." });
        }
        return await execute(run);
    }
    catch (Exception ex)
    {
        if (run.History.Length == 0) throw;
        return ReviewFailure(run, id, ex);
    }
    finally
    {
        if (!run.Started)
        {
            if (registered) reviewRuns.TryRemove(key, out _);
            run.Dispose();
        }
    }
}

IResult ReviewFailure(ReviewRun run, Guid id, Exception ex)
{
    var step = run.Current;
    var timeout = run.TimedOut || ex is TimeoutException;
    var cancelled = run.Token.IsCancellationRequested && !timeout;
    var reason = run.TimedOut ? $"No progress for {step.LimitSeconds} seconds. Retry or skip this PDF."
        : cancelled ? "Extraction stopped."
        : ex is System.ComponentModel.Win32Exception ? "Could not start the required tool. Check the server installation."
        : ex.Message;
    app.Logger.LogWarning("CFD review {RunId} at {Step} ({ErrorType})", id, step.Step, ex.GetType().Name);
    return Results.Json(new { error = $"{step.Step} — {reason}", steps = run.History },
        statusCode: timeout ? 504 : cancelled ? 499 : 422);
}

async Task<IResult> ProcessReviewAsync(ReviewRun run, string path, string name, string model,
    string? apiKey, int[] debtIds, string? documentLink)
{
    var ct = run.Token;
    await jobGate.WaitAsync(ct);
    try
    {
        var result = await BamlCfdReviewRunner.ExtractAsync(path, name, model, apiKey, ct, run, debtIds, documentLink);
        return ReviewResponse(result, run);
    }
    finally
    {
        jobGate.Release();
    }
}

Task<IResult> StartReviewAsync(HttpRequest request, ReviewRun run, DirectoryInfo directory,
    string path, string name, string model, string? apiKey, FolderRma? match, int? manualDebtId)
{
    int[] debtIds = match?.CandidateDebtIds ?? (manualDebtId is int debt ? [debt] : []);
    var documentLink = match?.MatchPaths.Values.FirstOrDefault();
    run.Begin("Waiting for an available extractor", 1800);
    if (!run.Background)
        return ProcessReviewAsync(run, path, name, model, apiKey, debtIds, documentLink);

    var id = Guid.Parse(request.Headers["X-Extraction-Run"].ToString());
    run.Start(async () =>
    {
        try
        {
            return await ProcessReviewAsync(run, path, name, model, apiKey, debtIds, documentLink);
        }
        catch (Exception ex)
        {
            return ReviewFailure(run, id, ex);
        }
        finally
        {
            try { directory.Delete(recursive: true); }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                app.Logger.LogWarning("Could not clean up temporary PDF for {RunId}", id);
            }
        }
    });
    return Task.FromResult(Results.Accepted($"/api/extract/{id}/result", new { id }));
}

static IResult ReviewResponse(BamlCfdReviewResult result, ReviewRun run)
{
    if (result.ValidationError is { } error)
    {
        run.Report("Sending draft for manual correction");
        return Results.UnprocessableEntity(new { error, draft = result, steps = run.History });
    }
    run.Report("Sending validated review to browser");
    return Results.Ok(result with { Steps = run.History });
}

app.MapPost("/api/cfd-review", (HttpRequest request) =>
    RunReviewAsync(request, "Receiving uploaded PDF", run => UploadReviewAsync(request, run))).DisableAntiforgery();

async Task<IResult> UploadReviewAsync(HttpRequest request, ReviewRun run)
{
    var ct = run.Token;
    if (!request.HasFormContentType)
        return Results.BadRequest(new { error = "Submit an RMA PDF as form data." });
    var form = await request.ReadFormAsync(ct);
    run.Report("Checking PDF and Debt ID");
    var pdf = form.Files.GetFile("pdf");
    if (pdf is null || pdf.Length == 0 || pdf.Length > MaxUploadBytes)
        return Results.BadRequest(new { error = "Attach an RMA PDF under 200 MB." });
    var model = form["model"].ToString().Trim();
    if (model.Length == 0) model = "gpt-6-luna";
    var apiKey = form["apiKey"].ToString().Trim();
    if (apiKey.Length > 0 && !CanSendPersonalKey(request))
        return Results.BadRequest(new { error = "Use HTTPS to send a personal API key." });
    var sourceRef = Path.GetFileName(pdf.FileName);
    if (sourceRef.Length is 0 or > 255 || sourceRef.Any(char.IsControl))
        return Results.BadRequest(new { error = "Choose a PDF with a valid filename." });
    var relativePath = form["relativePath"].ToString().Trim();
    var debtIdText = form["debtId"].ToString().Trim();
    var manual = form["manualDebtId"].ToString().Trim();
    int? manualDebtId = null;
    FolderRma? match = null;
    if (manual.Length > 0)
    {
        if (debtIdText.Length > 0 || !int.TryParse(manual, out var id) || id <= 0)
            return Results.BadRequest(new { error = "Provide one positive manual Debt ID or leave it blank." });
        manualDebtId = id;
    }
    if (relativePath.Length > 0 || debtIdText.Length > 0)
    {
        if (!string.Equals(relativePath.Split(['/', '\\'])[^1], sourceRef,
                StringComparison.Ordinal))
            return Results.BadRequest(new { error = "The PDF filename does not match its folder path." });

        try
        {
            int? chosen = null;
            if (debtIdText.Length > 0)
            {
                if (!int.TryParse(debtIdText, out var id) || id <= 0)
                    return Results.BadRequest(new { error = "Provide a positive Debt ID." });
                chosen = id;
                // A selected folder suffix can span counties. Expand the chosen path before collecting IDs.
                if (!sqlPathLookup)
                {
                    if (LoadDebtListing() is not { } listing) return DebtListingUnavailable();
                    if (listing.OriginalPath(relativePath, id) is not { } fullPath)
                        return Results.BadRequest(new { error = "The selected Debt ID has no stored document path." });
                    relativePath = fullPath;
                }
            }
            match = await MatchLibraryPdfAsync(relativePath, chosen, manualDebtId, ct);
            if (match != null && checkDebtStatus)
                foreach (var id in match.CandidateDebtIds)
                    await SqlDebtStatusLookup.RequireActiveIfConfiguredAsync(id, ct);
        }
        catch (DebtStatusException ex)
        {
            return DebtStatusError(ex);
        }
    }
    DirectoryInfo? directory = null;
    try
    {
        run.Report("Saving uploaded PDF for extraction");
        directory = Directory.CreateTempSubdirectory("mr-cfd-upload-");
        var path = Path.Combine(directory.FullName, "input.pdf");
        await using (var output = File.Create(path))
            await pdf.CopyToAsync(output, ct);
        return await StartReviewAsync(request, run, directory, path, sourceRef, model,
            apiKey.Length == 0 ? null : apiKey, match, manualDebtId);
    }
    finally
    {
        if (!run.Started) directory?.Delete(recursive: true);
    }
}

app.MapPost("/api/cfd-review/library", (LibraryReviewRequest input, HttpRequest request) =>
    RunReviewAsync(request, "Checking library path and Debt ID", run => LibraryReviewAsync(input, request, run)));

async Task<IResult> LibraryReviewAsync(LibraryReviewRequest input, HttpRequest request, ReviewRun run)
{
    var ct = run.Token;
    if (rmaLibrary is null)
        return Results.Problem("The RMA library is not configured.", statusCode: 503);
    if (string.IsNullOrWhiteSpace(input.RelativePath))
        return Results.BadRequest(new { error = "Choose a PDF inside the CA library." });
    if (input.DebtId is <= 0 || input.ManualDebtId is <= 0 || input.DebtId != null && input.ManualDebtId != null)
        return Results.BadRequest(new { error = "Provide one positive Debt ID or leave it blank." });
    if (!string.IsNullOrEmpty(input.ApiKey) && !CanSendPersonalKey(request))
        return Results.BadRequest(new { error = "Use HTTPS to send a personal API key." });
    FileInfo file;
    FolderRma? match;
    try
    {
        file = rmaLibrary.Pdf(input.RelativePath);
        if (file.Length is 0 or > MaxUploadBytes)
            return Results.BadRequest(new { error = "Choose an RMA PDF under 200 MB." });
        match = await MatchLibraryPdfAsync(input.RelativePath, input.DebtId, input.ManualDebtId, ct);
    }
    catch (DebtStatusException ex) { return DebtStatusError(ex); }
    catch (Exception ex) when (ex is ArgumentException or FileNotFoundException or IOException or UnauthorizedAccessException)
    {
        return Results.BadRequest(new { error = ex.Message });
    }

    DirectoryInfo? directory = null;
    try
    {
        run.Report("Copying library PDF for extraction");
        directory = Directory.CreateTempSubdirectory("mr-cfd-library-");
        var snapshot = Path.Combine(directory.FullName, "input.pdf");
        await using (var source = file.OpenRead())
        await using (var target = File.Create(snapshot))
            await source.CopyToAsync(target, ct);
        return await StartReviewAsync(request, run, directory, snapshot, file.Name,
            string.IsNullOrWhiteSpace(input.Model) ? "gpt-6-luna" : input.Model,
            string.IsNullOrWhiteSpace(input.ApiKey) ? null : input.ApiKey, match, input.ManualDebtId);
    }
    finally
    {
        if (!run.Started) directory?.Delete(recursive: true);
    }
}

app.MapPost("/api/cfd-review/validate", async (CfdReviewValidationRequest input, CancellationToken ct) =>
{
    try
    {
        if (input.RepairDebtCount is not (0 or > 1))
            return Results.Ok(await BamlCfdReviewRunner.NormalizeAsync(input.ReviewJson, ct));
        var repaired = await BamlCfdReviewRunner.NormalizeAsync(DebtResults.WithoutModelIds(input.ReviewJson), ct);
        var outputs = await DebtResults.SplitAsync(repaired, [], null, ct, repairDebtCount:input.RepairDebtCount);
        return Results.Ok(outputs[0] with { AdditionalResults = outputs.Length > 1 ? outputs[1..] : null });
    }
    catch (Exception ex) when (ex is JsonException or ArgumentException or InvalidOperationException)
    {
        return Results.BadRequest(new { error = ex.Message });
    }
});

app.MapPost("/api/cfd-review/legacy/validate", async (CfdLegacyValidationRequest input, CancellationToken ct) =>
{
    try
    {
        return Results.Ok(await BamlCfdReviewRunner.NormalizeLegacyAsync(input.LegacyJson, input.SourceRef, ct));
    }
    catch (Exception ex) when (ex is JsonException or ArgumentException or InvalidOperationException)
    {
        return Results.BadRequest(new { error = ex.Message });
    }
});

async Task<IResult> RunExtractionAsync(HttpRequest request, bool personal, CancellationToken ct)
{
    if (personal && !CanSendPersonalKey(request))
        return Results.BadRequest(new { error = "Use HTTPS to send an API key." });

    if (!Guid.TryParse(request.Headers["X-Extraction-Run"], out var id))
        return await ExtractAsync(request, personal, null, ct);

    var key = (request.HttpContext.User.Identity?.Name ?? "", id);
    if (!extractionProgress.TryAdd(key, "Uploading PDF to the extractor server"))
        return Results.Conflict(new { error = "An extraction with this run identifier is already active." });

    try
    {
        return await ExtractAsync(request, personal, step => extractionProgress[key] = step, ct);
    }
    finally
    {
        extractionProgress.TryRemove(key, out _);
    }
}

static bool CanSendPersonalKey(HttpRequest request) => request.IsHttps
    || (request.HttpContext.Connection.RemoteIpAddress is { } address
        && IsLoopback(address) && IsLocalHost(request.Host.Host));

async Task<IResult> ExtractAsync(HttpRequest request, bool personal, Action<string>? report, CancellationToken ct)
{
    if (!request.HasFormContentType)
        return Results.BadRequest(new { error = "Submit an RMA PDF as form data." });

    var form = await request.ReadFormAsync(ct);
    PersonalExtractionModel? personalModel = null;
    if (personal)
    {
        var provider = form["modelProvider"].ToString();
        var model = form["modelId"].ToString();
        var key = form["modelApiKey"].ToString();
        if (ProviderModelCatalog.ExtractionProvider(provider) is not { } extractionProvider)
            return Results.BadRequest(new { error = "Choose an extraction model from OpenAI, Anthropic, or Gemini." });
        if (!ProviderModelCatalog.IsValidKey(key) || !ProviderModelCatalog.IsValidModel(model)
            || (ProviderModelCatalog.Identify(key) is { } detected && detected != provider))
            return Results.BadRequest(new { error = "Enter a matching API key and select a model from its catalog." });

        personalModel = new PersonalExtractionModel(extractionProvider, model, key);
    }
    var jev = form["systemOneJev"].ToString().Trim();
    var clairic = form["systemOneClairic"].ToString().Trim();
    if ((jev.Length > 0 && !ProviderModelCatalog.IsValidModel(jev))
        || (clairic.Length > 0 && !ProviderModelCatalog.IsValidModel(clairic)))
        return Results.BadRequest(new { error = "Check the optional System One model IDs." });

    var pdf = form.Files.GetFile("pdf");
    if (pdf is null || pdf.Length == 0)
        return Results.BadRequest(new { error = "Attach an RMA PDF." });
    if (!int.TryParse(form["debtId"], out var debtId) || debtId <= 0)
        return Results.BadRequest(new { error = "debt_id must be a positive whole number." });
    if (!TryParseRunDate(form["runDate"], out var runDate))
        return Results.BadRequest(new { error = "Run date must be yyyy-MM-dd." });

    report?.Invoke("Checking the PDF and its Debt ID");
    var relativePath = form.ContainsKey("relativePath") ? form["relativePath"].ToString() : null;
    var matchRequired = sqlPathLookup || form["pathMatchRequired"] == "true" || form["workbookMatchRequired"] == "true";
    if (matchRequired && string.IsNullOrWhiteSpace(relativePath))
        return Results.BadRequest(new { error = sqlPathLookup
            ? "Enter the CA library path so SQL Server can look up this PDF." : "A workbook path is required for a folder extraction." });
    try
    {
        if (relativePath is not null)
        {
            if (!string.Equals(relativePath.Split('/')[^1], pdf.FileName, StringComparison.Ordinal))
                return Results.BadRequest(new { error = "The uploaded PDF does not match its folder path." });
            if (await ValidateFolderBindingAsync(relativePath, debtId, ct, matchRequired: matchRequired) is { } error)
                return error;
        }
    }
    catch (DebtStatusException ex)
    {
        return DebtStatusError(ex);
    }

    var usage = new ExtractionRunUsage();
    var workDir = Directory.CreateTempSubdirectory("mr-job-");
    try
    {
        var pdfPath = Path.Combine(workDir.FullName, "input.pdf");
        await using (var fs = File.Create(pdfPath))
            await pdf.CopyToAsync(fs, ct);

        report?.Invoke("Waiting for the extractor");
        await jobGate.WaitAsync(ct);
        try
        {
            var result = await Pipeline.RunExtractAsync(new PipelineOptions
            {
                PdfPath = pdfPath,
                DebtId = debtId,
                RunDate = runDate,
                ForceOcr = form["forceOcr"] == "true",
                Dpi = 200,
                TesseractPsm = "1",
                ReportProgress = report,
                PersonalModel = personalModel,
                CheckDebtStatus = checkDebtStatus,
                Usage = usage,
                LlmProvider = personalModel?.Provider ?? LlmExtractor.DefaultProvider,
                VisionProvider = personalModel?.Provider ?? LlmExtractor.DefaultProvider,
                LlmModel = personalModel?.Model ?? LlmExtractor.DefaultOpenAiModel,
                VisionModel = personalModel?.Model ?? LlmExtractor.DefaultOpenAiVisionModel
            }, ct);

            report?.Invoke("Preparing the review result");
            var sourcePages = SourcePageLog.Locate(result.Extraction, result.TextResult?.Text,
                result.Discovery?.ExtractFirst ?? 1, result.Discovery?.TableFirst);
            return Results.Ok(new
            {
                reviewRequired = result.ReviewRequired,
                confidence = result.Extraction.ExtractionConfidence,
                models = result.Extraction.Models,
                usage = usage.Snapshot(),
                providerIssues = usage.Issues,
                systemOneModels = jev.Length == 0 && clairic.Length == 0 ? null : new { jev, clairic },
                flags = result.Extraction.Flags,
                partialExtraction = result.Extraction.Flags.Any(flag => flag.StartsWith("partial_", StringComparison.Ordinal)),
                rowCount = result.Escalated.Count,
                runDate = runDate.ToString("yyyy-MM-dd"),
                extractionJson = JsonSerializer.Serialize(result.Extraction, indentedJson),
                computed = ReviewAmounts(result.Extraction, result.Escalated),
                suggestedSourcePage = sourcePages.SuggestedPage,
                sourcePages,
                sql = result.Sql
            });
        }
        finally
        {
            jobGate.Release();
        }
    }
    catch (DebtStatusException ex)
    {
        return DebtStatusError(ex);
    }
    catch (ModelProviderException ex)
    {
        return Results.Json(new { error = ex.Message, usage = usage.Snapshot(), providerIssues = usage.Issues },
            statusCode: ex.Kind == "rate_limit" ? 429 : 422);
    }
    catch (PersonalModelRequestException ex)
    {
        return Results.UnprocessableEntity(new { error = ex.Message, usage = usage.Snapshot(), providerIssues = usage.Issues });
    }
    catch (Exception ex) when (ex is not OperationCanceledException)
    {
        if (personal)
            app.Logger.LogError("Personal extraction failed ({ErrorType})", ex.GetType().Name);
        else
            app.Logger.LogError(ex, "Extraction failed");
        return Results.Json(new
        {
            error = "Extraction failed. Check the PDF and try again.",
            usage = usage.Snapshot(),
            providerIssues = usage.Issues
        }, statusCode: 500);
    }
    finally
    {
        workDir.Delete(recursive: true);
    }
}

var sourcePreviewGate = new SemaphoreSlim(2, 2);
app.MapPost("/api/source-page", async (HttpContext ctx, CancellationToken ct) =>
{
    ctx.Response.Headers.CacheControl = "no-store";
    await sourcePreviewGate.WaitAsync(ct);
    try
    {
        var form = await ctx.Request.ReadFormAsync(ct);
        var pdf = form.Files.GetFile("pdf");
        if (pdf is null || pdf.Length == 0 || !int.TryParse(form["page"], out var pageNumber) || pageNumber < 1)
            return Results.BadRequest(new { error = "Select a PDF and a valid page number." });

        var workDir = Directory.CreateTempSubdirectory("mr-source-");
        try
        {
            var path = Path.Combine(workDir.FullName, "source.pdf");
            await using (var output = File.Create(path))
                await pdf.CopyToAsync(output, ct);

            if (TextAcquisition.GetPageCount(path) is not int pageCount)
                return Results.BadRequest(new { error = "This PDF could not be opened. Download it to review the source." });
            if (pageNumber > pageCount)
                return Results.BadRequest(new { error = $"This PDF has {pageCount} pages." });

            ct.ThrowIfCancellationRequested();
            var image = PdfPageImages.Render(path, pageNumber, pageNumber, dpi: 150).Single();
            Directory.Delete(Path.GetDirectoryName(image.FilePath)!, recursive: true);
            ctx.Response.Headers["X-Pdf-Page-Count"] = pageCount.ToString();
            return Results.File(image.Bytes, "image/png");
        }
        finally
        {
            workDir.Delete(recursive: true);
        }
    }
    catch (Exception ex) when (ex is IOException or InvalidOperationException or System.ComponentModel.Win32Exception)
    {
        app.Logger.LogWarning(ex, "Could not render the source PDF page.");
        return Results.Problem("Could not render this PDF page. Download the source PDF to continue reviewing.");
    }
    finally
    {
        sourcePreviewGate.Release();
    }
}).DisableAntiforgery();

app.MapPost("/api/source-locations", async (HttpContext ctx, CancellationToken ct) =>
{
    ctx.Response.Headers.CacheControl = "no-store";
    await sourcePreviewGate.WaitAsync(ct);
    try
    {
        var form = await ctx.Request.ReadFormAsync(ct);
        var pdf = form.Files.GetFile("pdf");
        if (pdf is null || pdf.Length == 0 || string.IsNullOrWhiteSpace(form["extractionJson"]))
            return Results.BadRequest(new { error = "A saved PDF and its extraction are needed to locate source pages." });

        ExtractionResult extraction;
        try
        {
            extraction = LlmExtractor.Deserialize(form["extractionJson"].ToString());
        }
        catch (Exception ex) when (ex is JsonException or InvalidOperationException)
        {
            return Results.BadRequest(new { error = "The saved extraction could not be read." });
        }
        var workDir = Directory.CreateTempSubdirectory("mr-source-locations-");
        try
        {
            var path = Path.Combine(workDir.FullName, "source.pdf");
            await using (var output = File.Create(path))
                await pdf.CopyToAsync(output, ct);
            ct.ThrowIfCancellationRequested();
            var log = SourcePageLog.Locate(extraction, TextAcquisition.ReadSelectableText(path));
            return Results.Ok(log);
        }
        finally
        {
            workDir.Delete(recursive: true);
        }
    }
    catch (Exception ex) when (ex is IOException or InvalidOperationException or System.ComponentModel.Win32Exception)
    {
        app.Logger.LogWarning(ex, "Could not read the source PDF for page matching.");
        return Results.Problem("Could not read searchable text from this PDF.");
    }
    finally
    {
        sourcePreviewGate.Release();
    }
}).DisableAntiforgery();

app.MapPost("/api/escalate", async (EscalateRequest req, CancellationToken ct) =>
{
    if (req.DebtId <= 0)
        return Results.BadRequest(new { error = "debt_id must be a positive whole number." });
    if (!TryParseRunDate(req.RunDate, out var runDate))
        return Results.BadRequest(new { error = "Run date must be yyyy-MM-dd." });

    if (sqlPathLookup && string.IsNullOrWhiteSpace(req.RelativePath))
        return Results.BadRequest(new { error = "A matched CA library path is required in SQL Server mode." });

    try
    {
        if (req.RelativePath is not null
            && await ValidateFolderBindingAsync(req.RelativePath, req.DebtId, ct) is { } error)
            return error;
        if (checkDebtStatus) await SqlDebtStatusLookup.RequireActiveIfConfiguredAsync(req.DebtId, ct);
        var extraction = LlmExtractor.Deserialize(req.ExtractionJson);
        var escalated = EscalationService.Apply(extraction, runDate);
        var partialExtraction = ExtractionCompleteness.UpdateCurrentMaximumFlags(extraction, escalated);
        var sql = CfdExtractionProjection.GenerateSql(extraction, req.DebtId, runDate);
        return Results.Ok(new
        {
            rowCount = escalated.Count,
            flags = extraction.Flags,
            reviewRequired = Pipeline.NeedsReview(extraction),
            partialExtraction,
            computed = ReviewAmounts(extraction, escalated),
            extractionJson = JsonSerializer.Serialize(extraction, indentedJson),
            sql
        });
    }
    catch (DebtStatusException ex)
    {
        return DebtStatusError(ex);
    }
    catch (Exception ex) when (ex is not OperationCanceledException)
    {
        return Results.BadRequest(new { error = $"Could not read the JSON: {ex.Message}" });
    }
});

// The app-wide access middleware also covers these endpoints in local and hosted modes.
app.MapGet("/api/sql-runs", (HttpContext ctx) =>
{
    ctx.Response.Headers.CacheControl = "no-store";
    return Results.Ok(sqlRuns.List());
});

app.MapGet("/api/sql-runs/{id:guid}", (Guid id, HttpContext ctx) =>
{
    ctx.Response.Headers.CacheControl = "no-store";
    return sqlRuns.Find(id) is { } run ? Results.Ok(run) : Results.NotFound();
});

app.MapGet("/api/sql-runs/{id:guid}/rates.csv", (Guid id, HttpContext ctx) =>
{
    ctx.Response.Headers.CacheControl = "no-store";
    return sqlRuns.Find(id) is { } run
        ? CsvFile(ApprovedRateCsv.Rates(run), $"{run.DebtId}-cfd_rates.csv")
        : Results.NotFound();
});

app.MapGet("/api/sql-runs/{id:guid}/types.csv", (Guid id, HttpContext ctx) =>
{
    ctx.Response.Headers.CacheControl = "no-store";
    return sqlRuns.Find(id) is { } run
        ? CsvFile(ApprovedRateCsv.Types(run), $"{run.DebtId}-cfd_types.csv")
        : Results.NotFound();
});

app.MapGet("/api/sql-runs/{id:guid}/cfd.zip", (Guid id, HttpContext ctx) =>
{
    ctx.Response.Headers.CacheControl = "no-store";
    return sqlRuns.Find(id) is { } run ? CfdZip([run], $"{run.DebtId}-cfd.zip") : Results.NotFound();
});

app.MapPost("/api/sql-runs/export-rates", (RateExportRequest request, HttpContext ctx) =>
{
    ctx.Response.Headers.CacheControl = "no-store";
    var ids = request.Ids?.Distinct().ToArray() ?? [];
    if (ids.Length == 0 || ids.Length > 5000)
        return Results.BadRequest(new { error = "Select between 1 and 5,000 approved runs to export." });

    var runs = ids.Select(sqlRuns.Find).ToArray();
    if (runs.Any(run => run is null))
        return Results.NotFound(new { error = "One or more approved runs could not be found. Refresh the results before exporting." });

    using var output = new MemoryStream();
    using (var zip = new ZipArchive(output, ZipArchiveMode.Create, leaveOpen: true))
    {
        foreach (var run in runs.OfType<SqlRun>())
        {
            WriteZipCsv(zip, $"{run.DebtId}-{run.Id:N}-cfd_types.csv", ApprovedRateCsv.Types(run));
            WriteZipCsv(zip, $"{run.DebtId}-{run.Id:N}-cfd_rates.csv", ApprovedRateCsv.Rates(run));
        }
    }
    return Results.File(output.ToArray(), "application/zip", "approved-cfd.zip");
});

app.MapPut("/api/sql-runs/{id:guid}/approve", async (
    Guid id, ApproveRunRequest req, HttpContext ctx, CancellationToken ct) =>
{
    var path = req.OriginalPath?.Trim();
    if (string.IsNullOrWhiteSpace(path) || path.Length > 2048 || path.Any(char.IsControl))
        return Results.BadRequest(new { error = "Enter the original RMA file path." });
    if (req.DebtId <= 0 || !TryParseRunDate(req.RunDate, out var runDate))
        return Results.BadRequest(new { error = "Use a positive debt_id and a valid run date." });

    try
    {
        if (sqlPathLookup)
        {
            var matched = await FindSqlPathsAsync([req.RelativePath ?? path], ct);
            if (matched.SingleOrDefault()?.MatchPaths.GetValueOrDefault(req.DebtId) is not { } documentLink)
                return SqlPathMismatch();
            path = documentLink;
        }
        else if (req.RelativePath is { } relativePath)
        {
            if (LoadDebtListing() is not { } listing)
                return DebtListingUnavailable();
            if (await ValidateFolderBindingAsync(relativePath, req.DebtId, ct, listing) is { } error)
                return error;
            path = listing.OriginalPath(relativePath, req.DebtId) ?? relativePath;
        }
        if (checkDebtStatus) await SqlDebtStatusLookup.RequireActiveIfConfiguredAsync(req.DebtId, ct);
        var extraction = LlmExtractor.Deserialize(req.ExtractionJson);
        var rows = EscalationService.Apply(extraction, runDate);
        var json = JsonSerializer.Serialize(extraction, indentedJson);
        var actor = ctx.User.Identity?.Name ?? "Local operator";
        var candidate = new SqlRun(id, path, req.DebtId, runDate, json, CfdExtractionProjection.GenerateSql(extraction, req.DebtId, runDate),
            actor, DateTimeOffset.UtcNow, Models: req.Models, Usage: req.Usage, SourcePages: req.SourcePages);
        var saved = sqlRuns.Approve(candidate);
        if (saved.ExtractionJson != json || saved.OriginalPath != path || saved.DebtId != req.DebtId || saved.RunDate != runDate)
            return Results.Conflict(new { error = "An approved snapshot already exists for this result. Open it in SQL run history." });
        return Results.Ok(saved);
    }
    catch (DebtStatusException ex)
    {
        return DebtStatusError(ex);
    }
    catch (Exception ex) when (ex is JsonException or ArgumentException or InvalidOperationException)
    {
        return Results.BadRequest(new { error = "Could not approve the extraction. Check the extraction JSON and run date." });
    }
});

app.MapPut("/api/sql-runs/{id:guid}/run", (Guid id, HttpContext ctx) =>
    sqlRuns.MarkRun(id, ctx.User.Identity?.Name ?? "Local operator") is { } run
        ? Results.Ok(run)
        : Results.NotFound());

app.Run();
return 0;

static object ReviewAmounts(ExtractionResult extraction, IReadOnlyList<EscalatedRateClass> escalated)
{
    var byRate = new Dictionary<RateClass, EscalatedRateClass>();
    foreach (var row in escalated)
        byRate[row.RateClass] = row;

    object? AmountsFor(RateClass rate) => byRate.TryGetValue(rate, out var row)
        ? new { maximum = row.CurrentMaxTaxRate, backup = row.CurrentBackupTaxRate }
        : null;

    return new
    {
        rateClasses = extraction.RateClasses.Select(AmountsFor).ToArray(),
        oneTimeTaxes = extraction.OneTimeTaxes.Select(AmountsFor).ToArray()
    };
}

async Task<IResult?> ValidateFolderBindingAsync(
    string relativePath, int debtId, CancellationToken ct, ActiveDebtListing? listing = null, bool matchRequired = false)
{
    if (sqlPathLookup)
    {
        var matches = await FindSqlPathsAsync([relativePath], ct);
        return matches.SingleOrDefault()?.MatchPaths.ContainsKey(debtId) == true ? null : SqlPathMismatch();
    }

    listing ??= LoadDebtListing();
    if (listing is null)
        return DebtListingUnavailable();
    if (listing.Find(relativePath) is not { } file)
        return Results.BadRequest(new { error = "The folder path does not identify an eligible RMA PDF." });
    if (file.CandidateDebtIds.Contains(debtId))
        return null;
    if (file.CandidateDebtIds.Length == 0 && !matchRequired)
        return null;
    if (matchRequired || !checkDebtStatus)
        return Results.BadRequest(new { error = "No matching debt_id for this PDF in the workbook. Scan the folder again if the workbook changed." });

    // Manual entry is allowed when SQL verification has ruled out every workbook candidate.
    if (SqlDebtStatusLookup.FromEnvironment() is { } lookup)
    {
        var statuses = await lookup.GetStatusesAsync(file.CandidateDebtIds, ct);
        if (statuses.Values.All(status => status != DebtStatus.Active))
            return null;
    }
    return Results.BadRequest(new { error = "Use a matching debt_id from the folder scan. Scan the folder again if the listing changed." });
}

async Task<FolderRma[]> FindSqlPathsAsync(IEnumerable<string> paths, CancellationToken ct)
{
    try
    {
        return await sqlDocuments.FindAsync(paths, ct);
    }
    catch (Exception ex) when (ex is SqlException or ArgumentException or InvalidOperationException or DebtStatusException)
    {
        ct.ThrowIfCancellationRequested();
        throw SqlDebtDocuments.Explain(ex);
    }
}

static IResult SqlPathMismatch() => Results.BadRequest(new
{
    error = "The PDF path and debt_id do not have an exact match in SQL Server DebtDocuments. Scan again if the database changed."
});

static bool IsLoopback(IPAddress address) =>
    IPAddress.IsLoopback(address.IsIPv4MappedToIPv6 ? address.MapToIPv4() : address);

static bool IsLocalHost(string host) => string.Equals(host, "localhost", StringComparison.OrdinalIgnoreCase)
    || (IPAddress.TryParse(host, out var address) && IsLoopback(address));

ActiveDebtListing? LoadDebtListing()
{
    try
    {
        return ActiveDebtListing.Load(debtListingPath);
    }
    catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or InvalidDataException or System.Xml.XmlException)
    {
        app.Logger.LogWarning(ex, "Could not read the active debt listing");
        return null;
    }
}

static IResult DebtListingUnavailable() => Results.Problem(
    "The active debt listing is unavailable. Ask the extractor administrator to check the workbook.",
    statusCode: StatusCodes.Status503ServiceUnavailable);

static IResult DebtStatusError(DebtStatusException ex) => ex.Unavailable
    ? Results.Problem(ex.Message, statusCode: StatusCodes.Status503ServiceUnavailable)
    : Results.BadRequest(new { error = ex.Message });

static bool TryParseRunDate(string? value, out DateOnly runDate)
{
    if (string.IsNullOrWhiteSpace(value))
    {
        runDate = DateOnly.FromDateTime(DateTime.Today);
        return true;
    }
    return DateOnly.TryParse(value, out runDate);
}

static IResult CsvFile(string csv, string name) =>
    Results.File(Encoding.UTF8.GetPreamble().Concat(Encoding.UTF8.GetBytes(csv)).ToArray(),
        "text/csv; charset=utf-8", name);

static IResult CfdZip(IEnumerable<SqlRun> runs, string name)
{
    using var output = new MemoryStream();
    using (var zip = new ZipArchive(output, ZipArchiveMode.Create, leaveOpen: true))
    {
        foreach (var run in runs)
        {
            WriteZipCsv(zip, $"{run.DebtId}-cfd_types.csv", ApprovedRateCsv.Types(run));
            WriteZipCsv(zip, $"{run.DebtId}-cfd_rates.csv", ApprovedRateCsv.Rates(run));
        }
    }
    return Results.File(output.ToArray(), "application/zip", name);
}

static void WriteZipCsv(ZipArchive zip, string name, string csv)
{
    var entry = zip.CreateEntry(name);
    using var writer = new StreamWriter(entry.Open(), Encoding.UTF8);
    writer.Write(csv);
}

record LoginRequest(string? Name, string? Password);
record FolderScanRequest(string[]? Paths);
record RateExportRequest(Guid[]? Ids);
record CfdReviewValidationRequest(string ReviewJson, int? RepairDebtCount = null);
record CfdLegacyValidationRequest(string LegacyJson, string SourceRef);
record LibraryPathRequest(string? Path);
record LibraryReviewRequest(string RelativePath, int? DebtId, string? Model, string? ApiKey, bool DirectPath = false, int? ManualDebtId = null);
record EscalateRequest(string ExtractionJson, int DebtId, string? RunDate, string? RelativePath);

record ApproveRunRequest(string? OriginalPath, string ExtractionJson, int DebtId, string? RunDate, string? RelativePath,
    IReadOnlyList<ExtractionModel>? Models, ExtractionUsage? Usage, SourcePageLog? SourcePages);
