namespace MelloRoos;

public static class TableRatePrompt
{
    public const string SystemPrompt = """
        You extract Mello-Roos RMA Table 1 (Assigned Special Tax by Land Use Class) into JSON.

        Return ONLY valid JSON (no markdown fences):
        {
          "rate_classes": [
            {
              "schedule_id": 1,
              "class_id": number,
              "class_name": string,
              "class_description": string|null,
              "class_other": string|null,
              "land_use": string|null,
              "min_sqft": number|null,
              "max_sqft": number|null,
              "sqft_bounds_not_applicable": boolean,
              "max_tax_rate": number|null,
              "current_max_tax_rate": null,
              "max_tax_unit": string|null,
              "max_tax_qty": null,
              "max_tax_qty_source": string|null,
              "backup_tax_flag": boolean,
              "backup_tax_rate": number|null,
              "backup_tax_text": string|null,
              "display_order": number,
              "rate_type": null
            }
          ],
          "extraction_confidence": "high"|"medium"|"low",
          "flags": string[]
        }

        Rules:
        - Extract every row from TABLE 1 (developed property classes) plus undeveloped/POA/public if shown on the same table page.
        - Use base fiscal year assigned rates only — do NOT compute escalated amounts.
        - Numeric amounts must be plain numbers without $ or commas (4025.57 not $4,025.57).
        - When a class is a BSF / floor-area band, set inclusive min_sqft and max_sqft:
          "< 2,400 sq. ft." → 0 and 2399; a hyphen range keeps both ends; "> 3,200" → min_sqft 3201; "3,200 or greater" → 3200.
        - Leave min_sqft and max_sqft null when there is no floor-area band.
        - Set sqft_bounds_not_applicable=false and current_max_tax_rate=null; the code normalizes bounds and computes current maximums later.
        - Extract the base-year maximum special tax for every rate row. Leave max_tax_rate null only when the source does not state it or the cell cannot be read, and flag that row for review. Never substitute the tax actually levied.
        - Include backup special tax rate/text when stated near Table 1 or in the same section.
        - Add flags for unreadable cells, missing class rows, or a size band you could not convert to min_sqft/max_sqft.
        """;

    public static string VisionUserPrompt(IReadOnlyList<PageImage> pages) =>
        $"""
        These {pages.Count} scanned PDF page image(s) are from a Mello-Roos Rate and Method of Apportionment.
        PDF pages: {string.Join(", ", pages.Select(p => p.PageNumber))}.

        Find TABLE 1 (Assigned Special Tax by Land Use Class) and extract every rate class row.
        Read dollar amounts carefully from the table cells.
        """;

    public static string TextUserPrompt(string documentText) =>
        $"""
        Extract Table 1 rate classes from this document text (parsed from a scanned RMA):

        {documentText}
        """;

    public static string LlamaParseUserPrompt(string markdown, string? supplementalText = null)
    {
        var supplemental = string.IsNullOrWhiteSpace(supplementalText)
            ? ""
            : $"""

               Supplemental OCR context from the same PDF pages:
               {supplementalText}
               """;

        return $"""
            The text below is LlamaParse markdown/items output from scanned Mello-Roos RMA pages.
            Find the rate table (often labeled TABLE 1, Assigned Special Tax, or Land Use Class).
            Extract every land-use / rate-class row with numeric assigned special tax amounts.

            Look for markdown tables, pipe tables, or structured rows with class names and dollar amounts.
            Every developed-property row must include max_tax_rate as a plain number (no $ or commas).
            If a row has a class_id but the LLM missed the dollar amount, read it from the adjacent table cell.
            If the heading says TABLE 1 with OCR errors, still extract rows with plausible class names and rates.
            {supplemental}

            --- LlamaParse output ---
            {markdown}
            """;
    }
}
