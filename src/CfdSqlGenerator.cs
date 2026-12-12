using System.Globalization;
using System.Text;
using System.Text.Json;

namespace MelloRoos;

/// <summary>Reviewable SQL for the supplied cfd_types/cfd_rates schema.</summary>
public static class CfdSqlGenerator
{
    private static readonly HashSet<string> ServerColumns =
    [
        "cfd_type_id", "rate_id", "row_version", "created_by", "created_date",
        "modified_by", "modified_date", "verified_by", "verified_date"
    ];

    public static string Generate(CfdTableOutput output)
    {
        var validated = CfdTableProjection.Deserialize(CfdTableProjection.Serialize(output));
        var parentIds = new HashSet<int>();
        var sb = new StringBuilder();
        sb.AppendLine("-- Set @actor_party_id to an existing dbo.UserSecurity.PartyID before running.");
        sb.AppendLine("DECLARE @actor_party_id int = NULL;");
        sb.AppendLine("IF @actor_party_id IS NULL THROW 50001, 'Set @actor_party_id before running the CFD inserts.', 1;");
        sb.AppendLine("SET XACT_ABORT ON;");
        sb.AppendLine("BEGIN TRANSACTION;");
        sb.AppendLine();

        foreach (var (row, index) in validated.CfdTypes.Select((row, index) => (row, index)))
        {
            var localId = CfdTableProjection.GetInt(row, "cfd_type_id")
                ?? throw new InvalidOperationException($"Parent row {index + 1} lacks cfd_type_id placeholder.");
            if (localId >= 0 || !parentIds.Add(localId))
                throw new InvalidOperationException("Parent cfd_type_id placeholders must be unique negative integers.");
            Require(row, "debt_id", "rate_type_id", "initial_roll_year", "display_order",
                "backup_tax_flag", "is_verified");
            RequireUnverified(row);
            sb.AppendLine($"DECLARE @cfd_type_{index + 1} int;");
            sb.AppendLine(Insert("dbo.cfd_types", row, CfdTableProjection.TypeColumns));
            sb.AppendLine($"SET @cfd_type_{index + 1} = CONVERT(int, SCOPE_IDENTITY());");
            sb.AppendLine();
        }

        foreach (var (row, index) in validated.CfdRates.Select((row, index) => (row, index)))
        {
            var localId = CfdTableProjection.GetInt(row, "cfd_type_id")
                ?? throw new InvalidOperationException($"Rate row {index + 1} lacks cfd_type_id.");
            var parentIndex = validated.CfdTypes.FindIndex(parent =>
                CfdTableProjection.GetInt(parent, "cfd_type_id") == localId);
            if (parentIndex < 0)
                throw new InvalidOperationException($"Rate row {index + 1} has no matching cfd_types row.");
            Require(row, "debt_id", "initial_roll_year", "current_roll_year", "max_tax_rate",
                "max_tax_unit", "backup_tax_flag", "is_verified");
            RequireUnverified(row);
            if (CfdTableProjection.GetInt(row, "debt_id") !=
                CfdTableProjection.GetInt(validated.CfdTypes[parentIndex], "debt_id"))
                throw new InvalidOperationException($"Rate row {index + 1} has a different debt_id from its parent.");
            sb.AppendLine(Insert("dbo.cfd_rates", row, CfdTableProjection.RateColumns,
                $"@cfd_type_{parentIndex + 1}"));
        }

        sb.AppendLine();
        sb.AppendLine("COMMIT TRANSACTION;");
        return sb.ToString();
    }

    private static string Insert(string table, Dictionary<string, object?> row, string[] allColumns,
        string? typeIdVariable = null)
    {
        var columns = allColumns.Where(c => c == "cfd_type_id"
            ? typeIdVariable is not null
            : !ServerColumns.Contains(c)).ToList();
        columns.Add("created_by");
        columns.Add("modified_by");
        var values = columns.Select(c => c switch
        {
            "cfd_type_id" => typeIdVariable!,
            "created_by" or "modified_by" => "@actor_party_id",
            _ => SqlValue(row.TryGetValue(c, out var value) ? value : null)
        });
        return $"INSERT INTO [{table.Replace(".", "].[", StringComparison.Ordinal)}] " +
            $"({string.Join(", ", columns.Select(c => $"[{c}]"))}) VALUES ({string.Join(", ", values)});";
    }

    private static string SqlValue(object? value)
    {
        if (value is null) return "NULL";
        if (value is JsonElement element)
            return element.ValueKind switch
            {
                JsonValueKind.Null or JsonValueKind.Undefined => "NULL",
                JsonValueKind.True => "1",
                JsonValueKind.False => "0",
                JsonValueKind.Number => element.GetRawText(),
                JsonValueKind.String => SqlString(element.GetString() ?? ""),
                _ => throw new InvalidOperationException("SQL value must be a scalar.")
            };
        return value switch
        {
            bool b => b ? "1" : "0",
            byte or short or int or long or decimal or double or float =>
                Convert.ToString(value, CultureInfo.InvariantCulture)!,
            string s => SqlString(s),
            _ => throw new InvalidOperationException($"Unsupported SQL value type: {value.GetType().Name}.")
        };
    }

    private static string SqlString(string value) => $"N'{value.Replace("'", "''", StringComparison.Ordinal)}'";

    private static void Require(Dictionary<string, object?> row, params string[] columns)
    {
        foreach (var column in columns)
        {
            if (CfdTableProjection.GetText(row, column) is null or "")
                throw new InvalidOperationException($"{column} is required before SQL generation.");
        }
    }

    private static void RequireUnverified(Dictionary<string, object?> row)
    {
        var value = CfdTableProjection.GetText(row, "is_verified");
        if (value is not ("False" or "false" or "0"))
            throw new InvalidOperationException("Generated rows must remain unverified until a database verifier is assigned.");
    }
}
