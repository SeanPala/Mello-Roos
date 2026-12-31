namespace MelloRoos.Web;

// Match ClientStore's account comparison. An absent pilot list preserves the
// original all-account rollout. A configured but empty list admits nobody.
internal sealed class ReviewerAccess(bool requireLogin)
{
    private readonly HashSet<string>? pilot = Accounts("MELLOROOS_HISTORY_ACCOUNTS");
    private readonly HashSet<string>? admins = Accounts("MELLOROOS_ADMIN_ACCOUNTS");

    private static HashSet<string>? Accounts(string variable) =>
        Environment.GetEnvironmentVariable(variable)
            ?.Split(',', StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries)
            .ToHashSet(StringComparer.OrdinalIgnoreCase);

    public bool PilotRestricted => pilot is { Count: > 0 };
    public bool SolePilot(string account) => pilot is { Count: 1 } && pilot.Contains(account);

    public bool CanUseHistory(string account) => requireLogin
        ? !string.IsNullOrWhiteSpace(account) && (pilot is null || pilot.Contains(account))
        : account == "" && pilot is null;

    public bool IsAdmin(HttpContext ctx) => requireLogin &&
        ctx.User.Identity is { IsAuthenticated: true, Name: string name } && admins?.Contains(name) == true;
}
