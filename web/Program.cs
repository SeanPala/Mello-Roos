using System.Net;
using System.Security.Claims;
using System.Text.Json;
using System.Threading.RateLimiting;
using MelloRoos;
using MelloRoos.Models;
using MelloRoos.Web;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Authentication.Cookies;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.Server.Kestrel.Core;

const long MaxUploadBytes = 200L * 1024 * 1024;
var indentedJson = new JsonSerializerOptions { WriteIndented = true };
var requireLogin = string.Equals(Environment.GetEnvironmentVariable("MELLOROOS_WEB_REQUIRE_LOGIN"),
    "true", StringComparison.OrdinalIgnoreCase);

var clientsPath = Environment.GetEnvironmentVariable("MELLOROOS_CLIENTS_PATH")
    ?? Path.GetFullPath(Path.Combine("data", "clients.json"));
var debtListingPath = Environment.GetEnvironmentVariable("MELLOROOS_DEBT_LISTING_PATH")
    ?? Path.Combine(Path.GetDirectoryName(Path.GetFullPath(clientsPath))!, "DebtId_Listing.xlsx");

if (args.Length > 0 && args[0] == "client")
    return ClientAdmin.Run(new ClientStore(clientsPath), args[1..]);

var builder = WebApplication.CreateBuilder(args);
var store = new ClientStore(clientsPath);
builder.Services.AddSingleton(store);

builder.Services.Configure<KestrelServerOptions>(o => o.Limits.MaxRequestBodySize = MaxUploadBytes);
builder.Services.Configure<FormOptions>(o => o.MultipartBodyLengthLimit = MaxUploadBytes);

builder.Services
    .AddAuthentication(CookieAuthenticationDefaults.AuthenticationScheme)
    .AddCookie(o =>
    {
        o.Cookie.Name = "mr_session";
        o.Cookie.HttpOnly = true;
        o.Cookie.SameSite = SameSiteMode.Strict;
        o.Cookie.SecurePolicy = CookieSecurePolicy.SameAsRequest;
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

var app = builder.Build();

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

app.UseDefaultFiles();
app.UseStaticFiles();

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
    if (!requireLogin)
        return Results.Ok(new { requireLogin });
    var account = clients.Find(ctx.User.Identity!.Name!)!;
    return Results.Ok(new { requireLogin, account.Name, account.ExpiresOn });
});

var jobGate = new SemaphoreSlim(1, 1);

app.MapPost("/api/folder/scan", async (FolderScanRequest req, CancellationToken ct) =>
{
    if (req.Paths is null || req.Paths.Any(path => string.IsNullOrWhiteSpace(path)))
        return Results.BadRequest(new { error = "Select a folder with valid file paths." });
    if (LoadDebtListing() is not { } listing)
        return DebtListingUnavailable();

    var files = req.Paths.Distinct(StringComparer.Ordinal)
        .Select(listing.Find)
        .OfType<FolderRma>()
        .OrderBy(file => file.RelativePath, StringComparer.OrdinalIgnoreCase)
        .ToArray();
    var lookup = SqlDebtStatusLookup.FromEnvironment();
    if (lookup is null)
        return Results.Ok(new { files, sqlStatusEnabled = false });

    try
    {
        var statuses = await lookup.GetStatusesAsync(files.SelectMany(file => file.CandidateDebtIds), ct);
        files = files.Select(file => file.WithVerifiedStatuses(statuses)).ToArray();
        return Results.Ok(new { files, sqlStatusEnabled = true });
    }
    catch (DebtStatusException ex)
    {
        return DebtStatusError(ex);
    }
});

app.MapPost("/api/extract", async (HttpRequest request, CancellationToken ct) =>
{
    var form = await request.ReadFormAsync(ct);
    var pdf = form.Files.GetFile("pdf");
    if (pdf is null || pdf.Length == 0)
        return Results.BadRequest(new { error = "Attach an RMA PDF." });
    if (!int.TryParse(form["debtId"], out var debtId) || debtId <= 0)
        return Results.BadRequest(new { error = "debt_id must be a positive whole number." });
    if (!TryParseRunDate(form["runDate"], out var runDate))
        return Results.BadRequest(new { error = "Run date must be yyyy-MM-dd." });

    var relativePath = form.ContainsKey("relativePath") ? form["relativePath"].ToString() : null;
    try
    {
        if (relativePath is not null)
        {
            if (!string.Equals(relativePath.Split('/')[^1], pdf.FileName, StringComparison.Ordinal))
                return Results.BadRequest(new { error = "The uploaded PDF does not match its folder path." });
            if (await ValidateFolderBindingAsync(relativePath, debtId, ct) is { } error)
                return error;
        }
    }
    catch (DebtStatusException ex)
    {
        return DebtStatusError(ex);
    }

    var workDir = Directory.CreateTempSubdirectory("mr-job-");
    try
    {
        var pdfPath = Path.Combine(workDir.FullName, "input.pdf");
        await using (var fs = File.Create(pdfPath))
            await pdf.CopyToAsync(fs, ct);

        await jobGate.WaitAsync(ct);
        try
        {
            var result = await Pipeline.RunExtractAsync(new PipelineOptions
            {
                PdfPath = pdfPath,
                DebtId = debtId,
                RunDate = runDate,
                ForceOcr = form["forceOcr"] == "true"
            }, ct);

            return Results.Ok(new
            {
                reviewRequired = result.ReviewRequired,
                confidence = result.Extraction.ExtractionConfidence,
                flags = result.Extraction.Flags,
                rowCount = result.Escalated.Count,
                runDate = runDate.ToString("yyyy-MM-dd"),
                extractionJson = JsonSerializer.Serialize(result.Extraction, indentedJson),
                computed = ReviewAmounts(result.Extraction, result.Escalated),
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
    catch (Exception ex) when (ex is not OperationCanceledException)
    {
        app.Logger.LogError(ex, "Extraction failed");
        return Results.Problem("Extraction failed. Check the PDF and try again.");
    }
    finally
    {
        workDir.Delete(recursive: true);
    }
}).DisableAntiforgery();

app.MapPost("/api/escalate", async (EscalateRequest req, CancellationToken ct) =>
{
    if (req.DebtId <= 0)
        return Results.BadRequest(new { error = "debt_id must be a positive whole number." });
    if (!TryParseRunDate(req.RunDate, out var runDate))
        return Results.BadRequest(new { error = "Run date must be yyyy-MM-dd." });

    try
    {
        if (req.RelativePath is not null
            && await ValidateFolderBindingAsync(req.RelativePath, req.DebtId, ct) is { } error)
            return error;
        await SqlDebtStatusLookup.RequireActiveIfConfiguredAsync(req.DebtId, ct);
        var extraction = LlmExtractor.Deserialize(req.ExtractionJson);
        var escalated = EscalationService.Apply(extraction, runDate);
        var sql = SqlGenerator.Generate(req.DebtId, escalated, 0);
        return Results.Ok(new
        {
            rowCount = escalated.Count,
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

async Task<IResult?> ValidateFolderBindingAsync(string relativePath, int debtId, CancellationToken ct)
{
    if (LoadDebtListing() is not { } listing)
        return DebtListingUnavailable();
    if (listing.Find(relativePath) is not { } file)
        return Results.BadRequest(new { error = "The folder path does not identify an active RMA PDF." });
    if (file.CandidateDebtIds.Length == 0 || file.CandidateDebtIds.Contains(debtId))
        return null;

    // Manual entry is allowed when SQL verification has ruled out every workbook candidate.
    if (SqlDebtStatusLookup.FromEnvironment() is { } lookup)
    {
        var statuses = await lookup.GetStatusesAsync(file.CandidateDebtIds, ct);
        if (statuses.Values.All(status => status != DebtStatus.Active))
            return null;
    }
    return Results.BadRequest(new { error = "Use a matching debt_id from the folder scan. Scan the folder again if the listing changed." });
}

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

record LoginRequest(string? Name, string? Password);
record FolderScanRequest(string[]? Paths);
record EscalateRequest(string ExtractionJson, int DebtId, string? RunDate, string? RelativePath);
