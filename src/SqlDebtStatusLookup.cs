using System.Data;
using Microsoft.Data.SqlClient;

namespace MelloRoos;

public sealed class SqlDebtStatusLookup(string connectionString)
{
    public const string ConnectionStringVariable = "MELLOROOS_DEBT_SQL_CONNECTION_STRING";

    public static SqlDebtStatusLookup? FromEnvironment()
    {
        var value = Environment.GetEnvironmentVariable(ConnectionStringVariable);
        return string.IsNullOrWhiteSpace(value) ? null : new SqlDebtStatusLookup(value);
    }

    public async Task<IReadOnlyDictionary<int, DebtStatus>> GetStatusesAsync(
        IEnumerable<int> debtIds, CancellationToken ct = default)
    {
        var statuses = debtIds.Distinct().ToDictionary(id => id, _ => DebtStatus.Missing);
        if (statuses.Count == 0)
            return statuses;

        try
        {
            await using var connection = CreateReadWriteConnection(connectionString);
            await connection.OpenAsync(ct);
            foreach (var batch in statuses.Keys.ToArray().Chunk(1000))
            {
                await using var command = connection.CreateCommand();
                var parameters = new string[batch.Length];
                for (var index = 0; index < batch.Length; index++)
                {
                    parameters[index] = $"@id{index}";
                    command.Parameters.Add(parameters[index], SqlDbType.Int).Value = batch[index];
                }

                command.CommandText = $"""
                    SELECT debt.DebtId, status.DebtStatusType
                    FROM dbo.Debt AS debt
                    LEFT JOIN dbo.DebtStatusType AS status
                        ON status.DebtStatusTypeId = debt.DebtStatusTypeId
                    WHERE debt.DebtId IN ({string.Join(", ", parameters)})
                    """;
                await using var rows = await command.ExecuteReaderAsync(ct);
                while (await rows.ReadAsync(ct))
                {
                    var id = rows.GetInt32(0);
                    var label = rows.IsDBNull(1) ? null : rows.GetString(1).Trim();
                    statuses[id] = string.IsNullOrEmpty(label)
                        ? DebtStatus.Unknown
                        : string.Equals(label, "Active", StringComparison.OrdinalIgnoreCase)
                            ? DebtStatus.Active
                            : DebtStatus.NonActive;
                }
            }
        }
        catch (Exception ex) when (ex is SqlException or ArgumentException or InvalidOperationException)
        {
            ct.ThrowIfCancellationRequested();
            throw new DebtStatusException("Could not verify debt status in SQL Server.", unavailable: true);
        }

        return statuses;
    }

    internal static SqlConnection CreateReadWriteConnection(string connectionString)
    {
        var options = new SqlConnectionStringBuilder(connectionString)
        {
            ApplicationIntent = ApplicationIntent.ReadWrite
        };
        return new SqlConnection(options.ConnectionString);
    }

    public static async Task RequireActiveIfConfiguredAsync(int debtId, CancellationToken ct = default)
    {
        if (FromEnvironment() is not { } lookup)
            return;

        var statuses = await lookup.GetStatusesAsync([debtId], ct);
        var problem = statuses[debtId] switch
        {
            DebtStatus.Missing => $"Debt ID {debtId} was not found in SQL Server.",
            DebtStatus.NonActive => $"Debt ID {debtId} is non-active in SQL Server.",
            DebtStatus.Unknown => $"Debt ID {debtId} has an unknown status in SQL Server.",
            _ => null
        };
        if (problem is not null)
            throw new DebtStatusException(problem);
    }
}

public enum DebtStatus { Missing, Unknown, NonActive, Active }

public sealed class DebtStatusException(string message, bool unavailable = false) : Exception(message)
{
    public bool Unavailable { get; } = unavailable;
}
