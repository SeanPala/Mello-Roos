using System.Security.Cryptography;
using System.Text.Json;

namespace MelloRoos.Web;

public sealed class ClientAccount
{
    public required string Name { get; init; }
    public required string PasswordHash { get; set; }
    public required string Salt { get; set; }
    public bool Enabled { get; set; } = true;
    public DateOnly? ExpiresOn { get; set; }
    public DateTimeOffset CreatedAt { get; init; } = DateTimeOffset.UtcNow;

    public bool IsActive(DateOnly today) => Enabled && (ExpiresOn is null || today <= ExpiresOn);
}

/// <summary>
/// Client accounts in a JSON file. Re-read whenever the file changes, so edits made by the
/// admin commands (or by hand) take effect on the next request without a restart.
/// </summary>
public sealed class ClientStore(string path)
{
    private const int Iterations = 210_000;
    private static readonly JsonSerializerOptions JsonOptions = new() { WriteIndented = true };

    private readonly Lock _gate = new();
    private Dictionary<string, ClientAccount> _cache = new(StringComparer.OrdinalIgnoreCase);
    private DateTime _cacheStamp = DateTime.MinValue;

    public string Path => path;

    public ClientAccount? Find(string name)
    {
        lock (_gate)
        {
            Reload();
            return _cache.GetValueOrDefault(name);
        }
    }

    public IReadOnlyList<ClientAccount> All()
    {
        lock (_gate)
        {
            Reload();
            return _cache.Values.OrderBy(c => c.Name).ToList();
        }
    }

    public ClientAccount? Authenticate(string name, string password)
    {
        var account = Find(name);
        if (account is null)
        {
            Hash(password, RandomNumberGenerator.GetBytes(16));
            return null;
        }

        var expected = Convert.FromBase64String(account.PasswordHash);
        var actual = Hash(password, Convert.FromBase64String(account.Salt));
        if (!CryptographicOperations.FixedTimeEquals(expected, actual))
            return null;

        return account.IsActive(Today()) ? account : null;
    }

    public void Upsert(string name, string password, DateOnly? expiresOn)
    {
        var salt = RandomNumberGenerator.GetBytes(16);
        Mutate(accounts =>
        {
            accounts[name] = new ClientAccount
            {
                Name = name,
                Salt = Convert.ToBase64String(salt),
                PasswordHash = Convert.ToBase64String(Hash(password, salt)),
                ExpiresOn = expiresOn
            };
        });
    }

    public bool SetEnabled(string name, bool enabled) =>
        Mutate(accounts =>
        {
            if (!accounts.TryGetValue(name, out var account))
                return false;
            account.Enabled = enabled;
            return true;
        });

    public bool SetExpiry(string name, DateOnly? expiresOn) =>
        Mutate(accounts =>
        {
            if (!accounts.TryGetValue(name, out var account))
                return false;
            account.ExpiresOn = expiresOn;
            return true;
        });

    public static DateOnly Today() => DateOnly.FromDateTime(DateTime.UtcNow);

    private void Mutate(Action<Dictionary<string, ClientAccount>> change) =>
        Mutate(accounts => { change(accounts); return true; });

    private bool Mutate(Func<Dictionary<string, ClientAccount>, bool> change)
    {
        lock (_gate)
        {
            Reload();
            var accounts = new Dictionary<string, ClientAccount>(_cache, StringComparer.OrdinalIgnoreCase);
            if (!change(accounts))
                return false;

            Directory.CreateDirectory(System.IO.Path.GetDirectoryName(System.IO.Path.GetFullPath(path))!);
            var tmp = path + ".tmp";
            File.WriteAllText(tmp, JsonSerializer.Serialize(accounts.Values.OrderBy(a => a.Name), JsonOptions));
            File.Move(tmp, path, overwrite: true);
            _cacheStamp = DateTime.MinValue;
            Reload();
            return true;
        }
    }

    private void Reload()
    {
        if (!File.Exists(path))
        {
            _cache = new(StringComparer.OrdinalIgnoreCase);
            _cacheStamp = DateTime.MinValue;
            return;
        }

        var stamp = File.GetLastWriteTimeUtc(path);
        if (stamp == _cacheStamp)
            return;

        var accounts = JsonSerializer.Deserialize<List<ClientAccount>>(File.ReadAllText(path)) ?? [];
        _cache = accounts.ToDictionary(a => a.Name, StringComparer.OrdinalIgnoreCase);
        _cacheStamp = stamp;
    }

    private static byte[] Hash(string password, byte[] salt) =>
        Rfc2898DeriveBytes.Pbkdf2(password, salt, Iterations, HashAlgorithmName.SHA256, 32);
}
