using MelloRoos.Models;

namespace MelloRoos;

public static class SqftBandCheck
{
    public static int Run()
    {
        var failures = 0;
        failures += ExpectParse("< 2,400 sq. ft.", 0, 2399);
        failures += ExpectParse("less than 2,400 square feet", 0, 2399);
        failures += ExpectParse("2,401 – 2,600 sq. ft.", 2401, 2600);
        failures += ExpectParse("2,400 to less than 2,700 sq. ft.", 2400, 2699);
        failures += ExpectParse("> 3,200 sq. ft.", 3201, null);
        failures += ExpectParse("3,200 sq. ft. or greater", 3200, null);
        failures += ExpectParse("<= 2,400 sq. ft.", 0, 2400);
        failures += ExpectParse("Approved Property per acre of Acreage", null, null);

        var extraction = LlmExtractor.Deserialize("""
            {
              "source": {
                "cfd_name": "CFD 2017-2",
                "agency": "Lake Elsinore Unified School District",
                "base_fiscal_year": "2017-18",
                "variant": "C",
                "escalation": { "type": "percent_annual", "rate": 0.02, "multiplier": null, "start": "2018-07-01" }
              },
              "rate_classes": [
                {
                  "class_id": 1, "class_name": "Land Use Class 1",
                  "class_description": "< 2,400 sq. ft.", "class_other": null,
                  "land_use": "Residential Developed Property", "max_tax_rate": 3216.1,
                  "max_tax_unit": "Unit", "max_tax_qty": null, "max_tax_qty_source": null,
                  "backup_tax_flag": true, "backup_tax_rate": null,
                  "backup_tax_text": "Backup Annual Special Tax calculated per Lot pursuant to formula in Section E",
                  "display_order": 1, "rate_type": null, "min_sqft": 99, "max_sqft": 99
                },
                {
                  "class_id": 2, "class_name": "Land Use Class 2",
                  "class_description": "2,401 – 2,600 sq. ft.", "display_order": 2,
                  "backup_tax_flag": false, "max_tax_rate": 3268.52
                },
                {
                  "class_id": 6, "class_name": "Land Use Class 6",
                  "class_description": "> 3,200 sq. ft.", "display_order": 6,
                  "backup_tax_flag": false, "max_tax_rate": 3626.15
                },
                {
                  "class_id": 7,
                  "class_name": "Approved Property, Undeveloped Property and Provisional Undeveloped Property",
                  "class_description": "Approved Property, Undeveloped Property, or Provisional Undeveloped Property",
                  "land_use": "Approved Property / Undeveloped Property",
                  "max_tax_rate": 18189.73, "max_tax_unit": "Acre", "display_order": 7,
                  "backup_tax_flag": false, "min_sqft": 12, "max_sqft": 34
                },
                {
                  "class_id": 8, "class_name": "Mystery BSF class",
                  "class_description": "Building Square Footage per the matrix on Exhibit Q",
                  "display_order": 8, "backup_tax_flag": false, "min_sqft": 500, "max_sqft": 900
                }
              ],
              "one_time_taxes": [],
              "extraction_confidence": "high",
              "flags": []
            }
            """);

        failures += Expect("class 1 min", extraction.RateClasses[0].MinSqft, 0);
        failures += Expect("class 1 max", extraction.RateClasses[0].MaxSqft, 2399);
        failures += Expect("class 2 min", extraction.RateClasses[1].MinSqft, 2401);
        failures += Expect("class 2 max", extraction.RateClasses[1].MaxSqft, 2600);
        failures += Expect("class 6 min", extraction.RateClasses[2].MinSqft, 3201);
        failures += Expect("class 6 max", extraction.RateClasses[2].MaxSqft, null);
        failures += Expect("undeveloped min", extraction.RateClasses[3].MinSqft, null);
        failures += Expect("undeveloped max", extraction.RateClasses[3].MaxSqft, null);
        failures += Expect("unparsed hint min", extraction.RateClasses[4].MinSqft, 500);
        failures += Expect("unparsed hint max", extraction.RateClasses[4].MaxSqft, 900);

        var unparsed = extraction.Flags.Any(f => f.StartsWith(SqftBandParser.UnparsedFlagPrefix, StringComparison.Ordinal)
            && f.Contains("Mystery BSF class", StringComparison.Ordinal));
        if (!unparsed)
        {
            Console.Error.WriteLine("expected sqft_band_unparsed flag for Mystery BSF class");
            Console.Error.WriteLine("flags: " + string.Join(" | ", extraction.Flags));
            failures++;
        }

        if (extraction.Flags.Any(f => f.Contains("Land Use Class 1", StringComparison.Ordinal)))
        {
            Console.Error.WriteLine("class 1 should not be flagged");
            failures++;
        }

        var sql = SqlGenerator.Generate(209445, EscalationService.Apply(extraction, new DateOnly(2026, 12, 10)));
        if (!sql.Contains("min_sqft", StringComparison.Ordinal) || !sql.Contains("max_sqft", StringComparison.Ordinal))
        {
            Console.Error.WriteLine("SQL is missing min_sqft/max_sqft columns");
            failures++;
        }

        var class1Sql = sql.Split('\n').FirstOrDefault(line => line.Contains("Land Use Class 1", StringComparison.Ordinal));
        if (class1Sql is null || !class1Sql.Contains("2399", StringComparison.Ordinal))
        {
            Console.Error.WriteLine("SQL missing inclusive max_sqft 2399 for class 1");
            Console.Error.WriteLine(class1Sql ?? sql);
            failures++;
        }

        if (failures == 0)
        {
            Console.WriteLine("check ok (sqft bands)");
            return 0;
        }

        Console.Error.WriteLine($"{failures} check(s) failed");
        return 1;
    }

    private static int ExpectParse(string text, int? min, int? max)
    {
        var parsed = SqftBandParser.Parse(text);
        if (parsed.Min == min && parsed.Max == max)
            return 0;

        Console.Error.WriteLine($"parse {text}: expected {min}/{max}, got {parsed.Min}/{parsed.Max}");
        return 1;
    }

    private static int Expect(string label, int? actual, int? expected)
    {
        if (actual == expected)
            return 0;

        Console.Error.WriteLine($"{label}: expected {expected}, got {actual}");
        return 1;
    }
}
