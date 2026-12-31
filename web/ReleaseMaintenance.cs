namespace MelloRoos.Web;

// A root-owned marker outside "current" spans both processes during a switch.
// Count before checking it so a request racing with drain is either refused or visible.
internal sealed class ReleaseMaintenance
{
    private readonly string? marker = Environment.GetEnvironmentVariable("MELLOROOS_MAINTENANCE_FILE");
    private int writes;
    public int ActiveRequests => Volatile.Read(ref writes);
    public bool Held
    {
        get
        {
            if (string.IsNullOrEmpty(marker)) return false;
            try { File.GetAttributes(marker); return true; }
            catch (FileNotFoundException) { return false; }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException) { return true; }
        }
    }

    public async Task GuardAsync(HttpContext context, RequestDelegate next)
    {
        var request = context.Request;
        if (HttpMethods.IsGet(request.Method) || HttpMethods.IsHead(request.Method) ||
            request.Path == "/api/login" || request.Path == "/api/logout" ||
            request.Path == "/api/history/workflows/preview")
        {
            await next(context);
            return;
        }
        Interlocked.Increment(ref writes);
        try
        {
            if (Held)
            {
                context.Response.StatusCode = StatusCodes.Status503ServiceUnavailable;
                context.Response.Headers.RetryAfter = "60";
                await context.Response.WriteAsJsonAsync(new { error =
                    "Maintenance in progress. Keep this tab open and try again after the update." });
                return;
            }
            await next(context);
        }
        finally { Interlocked.Decrement(ref writes); }
    }
}
