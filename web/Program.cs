using System.Security.Claims;
using System.Text.Json;
using System.Threading.RateLimiting;
using MelloRoos;
using MelloRoos.Web;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Authentication.Cookies;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.Server.Kestrel.Core;

const long MaxUploadBytes = 200L * 1024 * 1024;
var indentedJson = new JsonSerializerOptions { WriteIndented = true };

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
    var account = clients.Find(ctx.User.Identity!.Name!)!;
    return Results.Ok(new { account.Name, account.ExpiresOn });
}).RequireAuthorization();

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
}).RequireAuthorization();

app.MapPost("/api/extract", async (HttpRequest request, CancellationToken ct) =>
{
    var form = await request.ReadFormAsync(ct);
    var pdf = form.Files.GetFile("pdf");
    if (pdf is null || pdf.Length == 0)
        return Results.BadRequest(new { error = "Attach an RMA PDF." });
    if (!int.TryParse(form["debtId"], out var debtId))
        return Results.BadRequest(new { error = "debt_id must be a number." });
    if (!TryParseRunDate(form["runDate"], out var runDate))
        return Results.BadRequest(new { error = "Run date must be yyyy-MM-dd." });

    if (form.ContainsKey("relativePath"))
    {
        if (LoadDebtListing() is not { } listing)
            return DebtListingUnavailable();
        var file = listing.Find(form["relativePath"].ToString());
        if (file is null || !file.CandidateDebtIds.Contains(debtId)
            || !string.Equals(file.RelativePath.Split('/')[^1], pdf.FileName, StringComparison.Ordinal))
            return Results.BadRequest(new { error = "That PDF and debt_id do not match the active listing. Scan the folder again." });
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
                extractionJson = JsonSerializer.Serialize(result.Extraction, indentedJson),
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
}).RequireAuthorization().DisableAntiforgery();

app.MapPost("/api/escalate", async (EscalateRequest req, CancellationToken ct) =>
{
    if (!TryParseRunDate(req.RunDate, out var runDate))
        return Results.BadRequest(new { error = "Run date must be yyyy-MM-dd." });

    try
    {
        await SqlDebtStatusLookup.RequireActiveIfConfiguredAsync(req.DebtId, ct);
        var extraction = LlmExtractor.Deserialize(req.ExtractionJson);
        var escalated = EscalationService.Apply(extraction, runDate);
        var sql = SqlGenerator.Generate(req.DebtId, escalated, 0);
        return Results.Ok(new { rowCount = escalated.Count, sql });
    }
    catch (DebtStatusException ex)
    {
        return DebtStatusError(ex);
    }
    catch (Exception ex) when (ex is not OperationCanceledException)
    {
        return Results.BadRequest(new { error = $"Could not read the JSON: {ex.Message}" });
    }
}).RequireAuthorization();

app.Run();
return 0;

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
record EscalateRequest(string ExtractionJson, int DebtId, string? RunDate);
