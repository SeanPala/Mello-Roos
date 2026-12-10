using System.Data;
using System.Text;
using Microsoft.Data.SqlClient;

namespace MelloRoos.Web;

internal sealed class SqlDebtDocuments(string connectionString)
{
    private const int MaxSqlPathLength = 500;
    private const string CurrentDocuments = """
        SELECT doc.DebtId, doc.DocumentLink
        FROM dbo.DebtDocuments AS doc
        INNER JOIN dbo.Debt AS debt ON debt.DebtId = doc.DebtId
        WHERE doc.DebtDocumentTypeId = 1 AND debt.DebtTypeId = 3
        """;

    public async Task ProbeAsync(CancellationToken ct = default)
    {
        await using var connection = NewConnection();
        await OpenReaderConnectionAsync(connection, ct);
        await using var command = connection.CreateCommand();
        // Compile the actual lookup against the live schema without requesting any data rows.
        command.CommandText = CurrentDocuments + "\nAND 1 = 0;";
        await using var reader = await command.ExecuteReaderAsync(ct);
    }

    public async Task<FolderRma[]> FindAsync(IEnumerable<string> inputPaths, CancellationToken ct)
    {
        var paths = inputPaths.Select(path => (Path: path, Key: CanonicalPath(path)))
            .Where(item => item.Key is not null).ToArray();
        if (paths.Length == 0) return [];

        var matches = new Dictionary<string, SortedDictionary<int, string>>(StringComparer.OrdinalIgnoreCase);
        foreach (var (_, key) in paths) matches.TryAdd(key!, new());
        await using var connection = NewConnection();
        await OpenReaderConnectionAsync(connection, ct);

        // Two separator styles and four supported roots. Chunk below SQL Server's 2,100 parameter limit.
        foreach (var batch in matches.Keys.Chunk(125))
        {
            var variants = batch.SelectMany(StoredPaths)
                .Where(path => path.Length <= MaxSqlPathLength)
                .Distinct(StringComparer.OrdinalIgnoreCase)
                .ToArray();
            if (variants.Length == 0) continue;

            await using var command = connection.CreateCommand();
            var names = new string[variants.Length];
            for (var index = 0; index < variants.Length; index++)
            {
                names[index] = $"@path{index}";
                command.Parameters.Add(names[index], SqlDbType.VarChar, MaxSqlPathLength).Value = variants[index];
            }

            command.CommandText = CurrentDocuments
                + $"\nAND doc.DocumentLink COLLATE Latin1_General_100_CI_AS IN ({string.Join(", ", names)});";
            await using var rows = await command.ExecuteReaderAsync(ct);
            while (await rows.ReadAsync(ct))
            {
                if (rows.IsDBNull(1)) continue;
                var stored = rows.GetString(1);
                if (CanonicalPath(stored) is { } key && matches.TryGetValue(key, out var ids))
                {
                    var debtId = rows.GetInt32(0);
                    if (!ids.TryGetValue(debtId, out var existing) || StringComparer.Ordinal.Compare(stored, existing) < 0)
                        ids[debtId] = stored;
                }
            }
        }

        return paths.Select(item =>
        {
            var ids = matches[item.Key!];
            return new FolderRma(item.Path, ids.Count == 1 ? ids.Keys.First() : null, ids.Keys.ToArray())
            {
                MatchPaths = ids
            };
        }).OrderBy(file => file.RelativePath, StringComparer.OrdinalIgnoreCase).ToArray();
    }

    internal static string? CanonicalPath(string path)
    {
        var parts = path.Trim().Split(['/', '\\'], StringSplitOptions.RemoveEmptyEntries);
        if (parts.Length < 3 || parts.Any(part => part is "." or ".." || part.Any(char.IsControl)))
            return null;
        var start = parts[0] is [var drive, ':'] && char.IsAsciiLetter(drive) ? 1 : 0;
        if (parts[start].Equals("office", StringComparison.OrdinalIgnoreCase)) start++;
        if (start < parts.Length && parts[start].Equals("ca", StringComparison.OrdinalIgnoreCase)) start++;
        if (parts.Length - start < 3 || !parts[start + 1].Equals("Docs", StringComparison.OrdinalIgnoreCase)
            || !parts[^1].EndsWith("RMA.pdf", StringComparison.OrdinalIgnoreCase)) return null;

        return string.Join('/', parts[start..]).Normalize(NormalizationForm.FormC);
    }

    private static IEnumerable<string> StoredPaths(string key)
    {
        foreach (var prefix in new[] { "", "CA/", "Office/CA/", "//office/ca/" })
        {
            var path = prefix + key;
            yield return path.Replace('/', '\\');
            yield return path;
        }
    }

    private SqlConnection NewConnection()
    {
        if (string.IsNullOrWhiteSpace(connectionString))
            throw new DebtStatusException($"Set {SqlDebtStatusLookup.ConnectionStringVariable} for SQL Server path lookup.", unavailable: true);

        var options = new SqlConnectionStringBuilder(connectionString);
        if (string.IsNullOrWhiteSpace(options.DataSource) || string.IsNullOrWhiteSpace(options.InitialCatalog))
            throw new DebtStatusException("The SQL connection string must name a server and database.", unavailable: true);

        options.ApplicationIntent = ApplicationIntent.ReadOnly;
        options.PersistSecurityInfo = false;
        return new SqlConnection(options.ConnectionString);
    }

    private static async Task OpenReaderConnectionAsync(SqlConnection connection, CancellationToken ct)
    {
        await connection.OpenAsync(ct);
        await using var command = connection.CreateCommand();
        command.CommandText = """
            SELECT
                HAS_PERMS_BY_NAME('dbo.DebtDocuments', 'OBJECT', 'SELECT'),
                HAS_PERMS_BY_NAME('dbo.Debt', 'OBJECT', 'SELECT'),
                CASE WHEN IS_SRVROLEMEMBER('sysadmin') = 1 OR IS_MEMBER('db_owner') = 1 OR IS_MEMBER('db_datawriter') = 1
                    OR EXISTS (SELECT 1 FROM sys.fn_my_permissions('dbo.DebtDocuments', 'OBJECT')
                               WHERE permission_name IN ('INSERT', 'UPDATE', 'DELETE', 'ALTER', 'CONTROL'))
                    OR EXISTS (SELECT 1 FROM sys.fn_my_permissions('dbo.Debt', 'OBJECT')
                               WHERE permission_name IN ('INSERT', 'UPDATE', 'DELETE', 'ALTER', 'CONTROL'))
                    THEN 1 ELSE 0 END;
            """;
        await using var reader = await command.ExecuteReaderAsync(ct);
        if (!await reader.ReadAsync(ct) || reader.IsDBNull(0) || reader.IsDBNull(1)
            || reader.GetInt32(0) != 1 || reader.GetInt32(1) != 1)
            throw new DebtStatusException("The login needs SELECT on dbo.DebtDocuments and dbo.Debt in the selected database.", unavailable: true);
        if (reader.GetInt32(2) != 0)
            throw new DebtStatusException("The login has write or administrative access. Use a read-only SQL login or Windows identity.", unavailable: true);
    }

    public static DebtStatusException Explain(Exception error)
    {
        if (error is DebtStatusException configured) return configured;
        var message = error switch
        {
            ArgumentException => "The SQL connection string is invalid. Check its keywords and values.",
            SqlException { Number: 18456 } => "SQL Server rejected the login. Check the authentication mode and the SQL login or Windows identity.",
            SqlException { Number: 4060 } => "SQL Server could not open the database for this login. Check the database name and access.",
            SqlException { Number: 207 or 208 } => "The selected database does not expose the required dbo.DebtDocuments and dbo.Debt schema.",
            SqlException { Number: 229 } => "SQL Server denied the read-only lookup. Check SELECT permissions.",
            SqlException ex => $"The SQL Server connection or lookup failed (SQL error {ex.Number}). Check network access, the server name, and its TLS certificate.",
            _ => "The SQL Server connection or lookup could not start."
        };
        return new DebtStatusException(message, unavailable: true);
    }
}
