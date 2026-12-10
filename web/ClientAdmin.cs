using System.Security.Cryptography;

namespace MelloRoos.Web;

/// <summary>Command-line management of client accounts: <c>dotnet run --project web -- client ...</c></summary>
public static class ClientAdmin
{
    private const string Usage = """
        Usage:
          client add <name> [--expires yyyy-MM-dd]   create (or reset) an account; prints a new password
          client revoke <name>                       disable the account and end its sessions
          client restore <name>                      re-enable a revoked account
          client expires <name> <yyyy-MM-dd|never>   change the access end date
          client list                                show all accounts
        """;

    public static int Run(ClientStore store, string[] args)
    {
        if (args.Length == 0)
            return Fail(Usage);

        var name = args.Length > 1 ? args[1] : null;
        switch (args[0])
        {
            case "add" when name is not null:
            {
                DateOnly? expires = null;
                var i = Array.IndexOf(args, "--expires");
                if (i >= 0)
                {
                    if (i + 1 >= args.Length || !DateOnly.TryParse(args[i + 1], out var d))
                        return Fail("--expires needs a date like 2027-01-31");
                    expires = d;
                }

                var password = RandomNumberGenerator.GetString(
                    "abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789", 20);
                store.Upsert(name, password, expires);
                Console.WriteLine($"Client:   {name}");
                Console.WriteLine($"Password: {password}");
                Console.WriteLine($"Expires:  {expires?.ToString("yyyy-MM-dd") ?? "never"}");
                Console.WriteLine("Send the password over a separate channel from the URL.");
                return 0;
            }
            case "revoke" when name is not null:
                return Report(store.SetEnabled(name, false), $"Revoked {name}. Active sessions end on their next request.", name);
            case "restore" when name is not null:
                return Report(store.SetEnabled(name, true), $"Restored {name}.", name);
            case "expires" when name is not null && args.Length > 2:
            {
                DateOnly? expires = null;
                if (args[2] != "never")
                {
                    if (!DateOnly.TryParse(args[2], out var d))
                        return Fail("Date must look like 2027-01-31, or 'never'.");
                    expires = d;
                }
                return Report(store.SetExpiry(name, expires), $"{name} now expires {expires?.ToString("yyyy-MM-dd") ?? "never"}.", name);
            }
            case "list":
            {
                var today = ClientStore.Today();
                Console.WriteLine($"Accounts file: {Path.GetFullPath(store.Path)}");
                foreach (var c in store.All())
                {
                    var status = c.IsActive(today) ? "active" : c.Enabled ? "expired" : "revoked";
                    Console.WriteLine($"  {c.Name,-24} {status,-8} expires {c.ExpiresOn?.ToString("yyyy-MM-dd") ?? "never"}");
                }
                return 0;
            }
            default:
                return Fail(Usage);
        }
    }

    private static int Report(bool found, string message, string name) =>
        found ? Ok(message) : Fail($"No client named '{name}'.");

    private static int Ok(string message)
    {
        Console.WriteLine(message);
        return 0;
    }

    private static int Fail(string message)
    {
        Console.Error.WriteLine(message);
        return 1;
    }
}
