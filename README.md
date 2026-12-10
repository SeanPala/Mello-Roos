# Mello-Roos rate extraction

Extract rate tables from a standalone **Rate and Method of Apportionment (RMA)** PDF → review JSON → SQL INSERTs for `[dbo].[Rate]`.

**Typical input:** a short RMA PDF (under ~50 pages) like Fillmore CFD 8 — not a multi-hundred-page bond indenture.

Full client guide: [`INSTRUCTIONS.md`](INSTRUCTIONS.md)

**Hand off to client:** run `./scripts/package-for-client.sh` → zip (~10 MB) → email or file share.

### Folder upload in the local web extractor

On Windows, start the web extractor from PowerShell with the .NET 10 SDK.
Open `http://127.0.0.1:5080` on the same computer.

```powershell
$env:ASPNETCORE_ENVIRONMENT = 'Development'
dotnet run --project web -- --urls http://127.0.0.1:5080
```

The default mode accepts local connections and opens without a password.
For a deployment that requires accounts, set `MELLOROOS_WEB_REQUIRE_LOGIN=true`
and use `dotnet run --project web -- client add <name>` to create accounts.

Place `DebtId_Listing.xlsx` next to the configured clients file (`web/data` by default), or set
`MELLOROOS_DEBT_LISTING_PATH` to the workbook's absolute path. The first worksheet should
contain `DebtId` and `DocumentLink` in columns A and B, with one pair per row.

In **Folder upload**, drop multiple folders at once or use **Add RMA folders**
repeatedly to build one batch. Both folder uploads and single PDFs offer two
ways to specify the CA library path:

- **Containing folder** appends the selected folder names or PDF filename to the path
  you enter. Leave the field blank when a folder selection already includes
  the CA share or county. For a single PDF, leaving it blank allows manual ID entry.
- **Full path** uses the path you enter for a single folder or PDF.
  Include the original folder name or the original PDF filename, even if your
  local copy has a different name. Use **Containing folder** for multiple folders at once.

The preview shows the path used for workbook lookup.
The extractor checks the RMA paths against the workbook and
shows the IDs for review. A single proposed ID is fixed. Select an ID when
there are multiple candidates, or enter an ID when there is no match.
Click **Extract ready PDFs** to start the batch. You can add folders while
extraction runs and use **Queue ready PDFs** to add their ready documents to
the running batch. PDFs that still need an ID stay in the list.

Finished PDFs with generated SQL appear under **Successful extractions**.
Flagged PDFs and results with pending edits appear in the **Manual review
queue**. Use **Review next PDF** to open the first waiting result. Review the
rate table, source PDF, and fiscal years. After editing a field, select
**Apply changes** to update the JSON, computed rates, and SQL together.
A flagged result stays in the queue
after recalculation. Acknowledge each check and select **Complete manual
review** to move the result to **Successful extractions** and make SQL available.
Changing a previously flagged result requires reviewing its checks again.
Failed extractions stay in the batch list for retry. Full JSON is available
under the advanced editor and as a download.

Finished results, draft changes, review checklists, and source PDF copies are
saved in the current browser profile and restored on reload. The same app
address and account load the same saved reviews. Clearing folders resets
intake while keeping finished results. Use **Clear finished results** to remove
the saved copies. Reloading during a batch requires adding the unfinished
inputs again.

Set the server-side `MELLOROOS_DEBT_SQL_CONNECTION_STRING` environment variable
to enable live debt verification. Use a SQL Server connection string with
`Database=California` and an account with `SELECT` access to `dbo.Debt` and
`dbo.DebtStatusType`. Keep the connection string in your host's secret settings.
Restart the extractor after changing it.

With SQL verification enabled, folder scans show only **Active** IDs as
selectable candidates. The web and CLI check the chosen ID before extraction or
SQL regeneration. Missing, non-active, and unknown statuses block the operation,
as does a failed lookup. The database connection is used only for status reads.
With verification off, folder matching uses the workbook and displays that
the SQL Server status check is off.

---

## Quick start (4 steps)

Works on **macOS and Windows**. Windows-specific install: [`docs/windows-setup.md`](docs/windows-setup.md).

### 1. Install once

**macOS:**

```bash
brew install poppler tesseract    # pdftotext + OCR
dotnet build MelloRoos.sln
mkdir -p out
```

**Windows (PowerShell):**

```powershell
# Install .NET 10 SDK only — Poppler + Tesseract install automatically on first run
dotnet build MelloRoos.sln
mkdir out -Force
dotnet run --project src/MelloRoos.csproj -- extract `
  "Reference-Docs\City of Fillmore, CFD 8, RMA.pdf" `
  --debt-id 123 --save-json out/extraction.json -o out/rates.sql
```

Details: [`docs/windows-setup.md`](docs/windows-setup.md)

Set an LLM API key (pick one):

**macOS / bash:**

```bash
export OPENAI_API_KEY='sk-...'     # default
# export GEMINI_API_KEY='...'      # use with --provider gemini
# add to ~/.zshrc to persist
```

**Windows PowerShell (persist — recommended):**

```powershell
[System.Environment]::SetEnvironmentVariable("OPENAI_API_KEY", "sk-proj-...", "User")
# [System.Environment]::SetEnvironmentVariable("GEMINI_API_KEY", "AIza...", "User")
```

Close and reopen PowerShell, then verify:

```powershell
dotnet run --project src/MelloRoos.csproj -- check-keys
```

Full options (OpenAI model override, Gemini, Claude, session-only): [`INSTRUCTIONS.md`](INSTRUCTIONS.md#api-keys-windows-powershell)

### 2. Run extract

**macOS / Linux (bash):**

```bash
dotnet run --project src/MelloRoos.csproj -- extract \
  "Reference-Docs/City of Fillmore, CFD 8, RMA.pdf" \
  --debt-id 123 \
  --run-date 2026-08-18 \
  --save-json out/extraction.json \
  -o out/rates.sql
```

**Windows (PowerShell):**

```powershell
dotnet run --project src/MelloRoos.csproj -- extract `
  "Reference-Docs\City of Fillmore, CFD 8, RMA.pdf" `
  --debt-id 123 `
  --run-date 2026-08-18 `
  --save-json out/extraction.json `
  -o out/rates.sql
```

Or use the helper script: `.\scripts\extract.ps1 -Pdf "..." -DebtId 123`

**What this does:** reads the PDF text → LLM extracts rates and escalation rules → computes escalated amounts → writes JSON + SQL.

**No extra flags needed** if the PDF has selectable text (most standalone RMAs).

### 3. Review the JSON

Open `out/extraction.json` and check rate classes and amounts against the PDF.

If the tool printed `Review required`, SQL was **not** written — fix the JSON first (step 4).

**Sanity check (Fillmore CFD 8):** Zone 1 base $26,540/acre → **$37,905.66/acre** at run date 2026-08-18.

### 4. Re-run for SQL (after edits, if needed)

```bash
dotnet run --project src/MelloRoos.csproj -- escalate out/extraction.json \
  --debt-id 123 \
  --run-date 2026-08-18 \
  -o out/rates.sql
```

Or pass the reviewed JSON back through extract:

```bash
dotnet run --project src/MelloRoos.csproj -- extract \
  --json out/extraction.json \
  --debt-id 123 \
  --run-date 2026-08-18 \
  -o out/rates.sql
```

---

## Scanned RMA (no selectable text)

Add `--force-ocr` — everything else stays the same:

```bash
dotnet run --project src/MelloRoos.csproj -- extract \
  "Reference-Docs/your-scanned-rma.pdf" \
  --debt-id 123 \
  --force-ocr \
  --save-json out/extraction.json \
  -o out/rates.sql
```

---

## Required flags

| Flag | Required? | Purpose |
|------|-----------|---------|
| `--debt-id` | **Yes** | Existing `[dbo].[Debt].debt_id` for the SQL INSERTs |
| `--save-json` | Recommended | Save JSON so you can review before using SQL |
| `-o out/rates.sql` | Recommended | SQL output file |
| `--run-date` | Optional | Escalation date (default: today) |

---

## Troubleshooting

| Problem | Fix |
|---------|-----|
| `OPENAI_API_KEY is required` | `[System.Environment]::SetEnvironmentVariable("OPENAI_API_KEY", "sk-...", "User")` then reopen PowerShell |
| `insufficient_quota` / 429 | Add API billing at platform.openai.com, or `--provider gemini` |
| `Review required` | Edit `out/extraction.json`, then run `escalate` |
| Garbled / empty text | Add `--force-ocr` |
| Wrong model for your key | `dotnet run --project src/MelloRoos.csproj -- check-keys` |

ChatGPT Plus is **not** API access — the API is billed separately at platform.openai.com.

---

## Other commands

| Command | When to use |
|---------|-------------|
| `escalate` | JSON already reviewed → SQL only (no PDF, no LLM) |
| `text` | Debug: PDF → text file, no LLM |
| `check-keys` | Verify API keys and model access |
| `check-deps` | Verify pdftotext / tesseract on PATH |

Advanced (large bond packages, vision, IDP): see [`INSTRUCTIONS.md`](INSTRUCTIONS.md) § Advanced.

**Windows desktop:** [`docs/windows-setup.md`](docs/windows-setup.md)

---

## Specs

- Runbook: [`INSTRUCTIONS.md`](INSTRUCTIONS.md)
- Sample JSON: `src/rates.json` (Fillmore CFD 8)
- Test PDFs: `Reference-Docs/`
