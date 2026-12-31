using System.Globalization;
using System.Text.RegularExpressions;

namespace MelloRoos.Web.History;

internal sealed record IndexCitation(int Page, string Quote, string FieldName);
internal sealed record IndexObservation(string Family, string Name, string? Publisher, string? Geography,
    string? Population, string? Frequency, string? Period, int? ReferenceYear, string? Observation, string? Comparison,
    string? Lag, string? Weight, IndexCitation[] Evidence, string[] CandidateSeriesIds);
internal sealed record IndexRule(string ScheduleKey, string Status, string Reason, IndexCitation[] Evidence,
    IndexObservation[]? Indices, int? EscalationTypeId, string? EscalationRate, string? EscalationRateMin,
    string? EscalationRateMax, string? EscalationStartDate, string? EscalationEndDate, string? EscalationDescription,
    string? CalculationBasis, string? OperationOrder, string? Rounding, string? Stages, string? Discretion, string? Successor);
internal sealed record IndexResponse(IndexRule[] Schedules);

// A deterministic check can reject weak proposals. Even a successful check
// produces another candidate, never a reviewer's verification or approval.
internal sealed class IndexEvidence
{
    private readonly Dictionary<int, string> pages = [];
    private static readonly CultureInfo Culture = CultureInfo.InvariantCulture;

    public IndexEvidence(string source)
    {
        var parts = Regex.Split(source, @"(?m)^<<<PAGE (\d+)>>>\r?$");
        for (var i = 1; i + 1 < parts.Length; i += 2)
        {
            if (!int.TryParse(parts[i], out var number) || number < 1 || !pages.TryAdd(number, parts[i + 1]))
                throw HistoryError.Invalid("The prepared text has ambiguous page labels.");
        }
        if (pages.Count == 0) throw HistoryError.Invalid("Index refinement needs page-labeled text.");
    }

    private static bool Has(string text, string pattern) =>
        Regex.IsMatch(text, pattern, RegexOptions.IgnoreCase | RegexOptions.CultureInvariant, TimeSpan.FromSeconds(1));

    private static string Words(string value) =>
        Regex.Replace(value.Trim(), @"\s+", " ");

    public static string Quote(IEnumerable<IndexCitation> citations, string field) =>
        string.Join(" ", citations.Where(c => c.FieldName == field).Select(c => Words(c.Quote)));

    public string? Verbatim(IndexCitation citation)
    {
        if (citation.Quote is not { Length: > 0 and <= 6000 } || string.IsNullOrWhiteSpace(citation.Quote) ||
            !pages.TryGetValue(citation.Page, out var page)) return null;
        if (page.Contains(citation.Quote,StringComparison.Ordinal)) return citation.Quote;
        // A PDF line wrap may have become a space in a quoted sentence.
        // Recover the exact original substring for the shared evidence checker.
        var words = Words(citation.Quote).Split(' ');
        var match = Regex.Match(page, string.Join(@"\s+", words.Select(Regex.Escape)), RegexOptions.None,
            TimeSpan.FromSeconds(1));
        return match.Success ? match.Value : null;
    }

    public static bool IsIndex(int? kind) => kind is 10 or 11 or 12 or 13 or 14 or 19 or 30 or 31 or 32 or 33 or 40;
    public static bool AvailabilityRule(string phrase) =>
        Has(phrase, @"\b(latest (available|published)|most recent(ly (available|published))?|rolling average)\b");

    // Only a direct, unambiguous observation phrase can override a proposed
    // month. A date in the governing sentence could be the adjustment date.
    public static string? ObservationPeriod(IndexObservation observation)
    {
        var text = Quote(observation.Evidence, "period");
        if (text.Length == 0 || AvailabilityRule(text)) return null;
        const string index = @"(?:CPI(?:-U|-W)?|consumer price index|(?:ENR )?(?:construction|building) cost index)";
        var match = Regex.Match(text.TrimEnd('.'),
            $@"^(?:the )?(?:(?<month>[A-Za-z]+)(?:-over-\k<month>)? {index}|{index} for (?:the month of )?(?<month>[A-Za-z]+))$",
            RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
        if (match.Success && DateTime.TryParseExact(match.Groups["month"].Value, ["MMMM","MMM"],
            Culture, DateTimeStyles.None, out var date))
            return "M" + date.Month.ToString("D2", Culture);
        return IndexCatalog.ValidPeriod(observation.Period) ? observation.Period : null;
    }

    // Preserve precise methods, but don't turn missing numbers into proof
    // of a custom formula, or a spread into a floor.
    public static string? MethodProblem(IndexRule proposal)
    {
        var clause = Quote(proposal.Evidence,"escalation_type_id");
        if (!Has(clause, @"\b(maximum|ceiling|assigned special tax)\b") ||
            !Has(clause, @"\b(increas\w*|adjust\w*|escalat\w*|change\w*|multipl\w*)\b") ||
            !Has(clause, @"\b(index\w*|indices|cpi|cci|bci|consumer price)\b") ||
            Has(clause, @"\b(prepay\w*|facilities costs?|redemption|delinquency)\b"))
            return "Cite the provision changing this maximum. A prepayment or cost definition alone cannot establish it.";
        if (proposal.Indices is not { Length: > 0 } indices || !IsIndex(proposal.EscalationTypeId))
            return "The method or its index components are missing.";
        var kind = proposal.EscalationTypeId;
        if (kind == 40 && (indices.Length != 2 || !Has(clause, @"\b(average|mean)\b") ||
            indices.Select(x => (x.Name, x.Geography, x.Population)).Distinct().Count() != 2))
            return "An average needs two distinct indices and a cited averaging rule.";
        if (kind is not (40 or 19) && indices.Length != 1)
            return "The method requires one governing index.";
        if (kind == 19 && !Has(clause, @"\b(weight\w*|product|compound\w*|times|multipl\w*|difference|sum|ratio)\b"))
            return "A custom method needs a specific formula.";
        if (kind is not (40 or 19 or 14) && (kind is >= 30 and <= 33) != (indices[0].Family == "enr_cci"))
            return "Use types 30–33 only for ENR Construction Cost Index. Check the exact index family.";
        foreach (var item in indices)
        {
            var identity = Quote(item.Evidence, "definition");
            var supported = item.Family switch
            {
                "cpi" => Has(identity, @"\b(cpi|consumer price index)\b"),
                "enr_cci" => Has(identity, @"\b(enr|engineering news[\s-]record)\b") &&
                    Has(identity, @"\b(cci|construction cost index)\b") && !Has(identity, @"\b(bci|building cost index)\b"),
                "enr_bci" => Has(identity, @"\b(enr|engineering news[\s-]record)\b") &&
                    Has(identity, @"\b(bci|building cost index)\b") && !Has(identity, @"\b(cci|construction cost index)\b"),
                "other" => Has(identity, @"\bindex\b") && !Has(identity, @"\b(cpi|consumer price index|enr|engineering news[\s-]record)\b"),
                _ => false
            };
            if (!supported || !ContainsLabel(identity, item.Name))
                return "Check the quoted definition, original index name and family.";
        }
        var floor = Has(clause, @"\b(greater|higher|larger|floor|minimum|at least|no less|not less)\b");
        var cap = Has(clause, @"\b(lesser|lower|smaller|cap(ped)?|maximum (?:increase )?of|at most|up to|no more|not more|not (to )?exceed\w*|limited to)\b");
        var spread = Has(clause, @"\b(plus|additional|added to)\b|\+");
        if (kind is 14 && (!spread || floor || cap))
            return "Cite an additive spread separately from a floor or cap.";
        if (kind is >= 10 and <= 13 or >= 30 and <= 33)
        {
            var suffix = kind % 10;
            if (spread || floor != (suffix is 1 or 3) || cap != (suffix is 2 or 3))
                return "Check which bounds the maximum provision applies and how.";
        }
        return null;
    }

    public static bool ContainsLabel(string quote, string? label) =>
        !string.IsNullOrWhiteSpace(label) && Has(quote, @"(?<![\p{L}\p{N}])" +
            Regex.Escape(Words(label)) + @"(?![\p{L}\p{N}])");

    public static bool SupportsPercent(string citation, string value, bool single = false)
    {
        if (!decimal.TryParse(value, NumberStyles.AllowDecimalPoint | NumberStyles.AllowLeadingSign,
                Culture, out var rate) || rate is < -1m or > 10m)
            return false;
        var percentages = Regex.Matches(citation, @"(?<![\d.])-?(?:\d+\.)?\d+\s*(?:%|percent\b)", RegexOptions.IgnoreCase);
        return (!single || percentages.Count == 1) && percentages.Any(m => decimal.TryParse(Regex.Match(m.Value, @"^-?[\d.]+").Value,
            NumberStyles.AllowDecimalPoint | NumberStyles.AllowLeadingSign, Culture, out var amount) && amount == rate * 100m);
    }

    public static bool SupportsDate(string citation, string value, bool start)
    {
        if (!DateOnly.TryParseExact(value, "yyyy-MM-dd", Culture, DateTimeStyles.None, out var date))
            return false;
        if (!Has(citation, start
            ? @"\b(commenc\w*|begin\w*|start\w*|first increase|effective)\b"
            : @"\b(through|ending|cease\w*|last increase|last adjustment|end date)\b"))
            return false;
        if (Has(citation, @"\b(whichever (is )?(earlier|later)|earlier of|later of|until (the )?issuance)\b"))
            return false;
        return new[] { "yyyy-MM-dd", "MMMM d, yyyy", "MMMM d yyyy", "MMM d, yyyy", "M/d/yyyy" }
            .Any(format => ContainsLabel(citation, date.ToString(format, Culture)));
    }

    public static bool SupportsYear(IndexObservation observation)
    {
        if (observation.ReferenceYear is not { } year) return true;
        var text = Quote(observation.Evidence,"reference_year");
        return year is >= 1000 and <= 2999 && ContainsLabel(text, year.ToString(Culture)) &&
            Has(text, @"\b(base|reference|benchmark)\b") &&
            Has(text, @"\b(index|cpi|observation|reading|cci|bci)\b") &&
            !Has(text, @"\b(commenc\w*|begin\w*|start\w*|effective|fiscal year)\b");
    }

    public static IndexSeries[] Matching(IndexCatalog catalog, IndexObservation observation)
    {
        var definition = Quote(observation.Evidence, "definition");
        bool Same(string catalogValue, string? proposed) =>
            string.IsNullOrWhiteSpace(catalogValue) ? string.IsNullOrWhiteSpace(proposed)
                : string.Equals(catalogValue, proposed, StringComparison.OrdinalIgnoreCase) &&
                    ContainsLabel(definition, catalogValue);
        bool SameArea(string area) => Same(area, observation.Geography) && (area.Length == 0 ||
            // "Los Angeles" alone cannot replace "Los Angeles-Riverside-Orange County".
            !Has(definition, $@"(?:[-–—/]\s*{Regex.Escape(area)}\b|\b{Regex.Escape(area)}\s*[-–—/])"));
        return catalog.Series.Where(item => item.Family == observation.Family && Same(item.Name, observation.Name) &&
            Same(item.Publisher, observation.Publisher) && SameArea(item.Geography) &&
            Same(item.Population, observation.Population) &&
            (string.IsNullOrEmpty(observation.Frequency) ||
                Same(item.Frequency, observation.Frequency))).ToArray();
    }
}
