# Mello-Roos rate extraction

Extract rate tables from a standalone **Rate and Method of Apportionment (RMA)** PDF → review JSON → SQL INSERTs for `[dbo].[Rate]`.

**Typical input:** a short RMA PDF (under ~50 pages) like Fillmore CFD 8 — not a multi-hundred-page bond indenture.

Full client guide: [`INSTRUCTIONS.md`](INSTRUCTIONS.md)

**Hand off to client:** run `./scripts/package-for-client.sh` → zip (~10 MB) → email or file share.

### Folder upload in the local web extractor

For workbook-free intake against SQL Server on Windows, see
[Windows web setup with SQL Server](docs/windows-setup.md#web-extractor-with-sql-server).
For browser-only hosting on a Linux VPS, see [Linux deployment](deploy/README.md).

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

For the VM's **CFD rate review** page, set `MELLOROOS_RMA_LIBRARY_ROOT` to the
readable CA library root (`/opt/melloroos/library/CA`). Keep
`MELLOROOS_DEBT_LOOKUP=workbook` and put the wider 2,968-row
`DebtId_Listing.xlsx` export at the configured workbook path. The page opens a
compact library picker. From any folder, reviewers can add one PDF or every RMA
PDF beneath that folder, including nested folders. It shows exact county/Docs/PDF
path matches and requires a Debt ID before extracting each server PDF. Unmatched
PDFs stay visible and are skipped during extraction. A separate local input
accepts one PDF. The workbook does not establish current Debt type or status;
SQL verification can be configured later.

Selecting a VM PDF queues it in the picker. Press **Extract selected** in the
picker to start processing; **Close** only dismisses the picker. VM PDFs are read
from the library, so they do not need a browser upload.

The library picker also has **Look up by file path**. Paste a VM path beneath
`/opt/melloroos/library/CA`, a path relative to `CA`, `U:\...`, or
`\\office\ca\...`. This directly selects the PDF at that path. It can be
extracted without a workbook match; its review then keeps `debt_id` unresolved
until a reviewer supplies one.

In **Folder upload**, choose or drop folders to build one batch. The app matches
each RMA's selected-folder path against the trailing folders and filename in the
workbook's CA share path, so no CA library path needs to be entered. On approval,
the workbook's original `\\office\\ca\\...` path is saved with the extraction.
The extractor shows matching IDs for review. A single proposed ID is fixed;
select an ID when there are multiple candidates. Unmatched folder PDFs stay in
the batch summary; update the workbook and scan the folder again to extract them.

Single PDFs still support **Containing folder** and **Full path** lookup. Include
the original PDF filename for a full path, even if your local copy has a
different name. Leaving the path blank allows manual ID entry.
Click **Extract ready PDFs** to start the batch. You can add folders while
extraction runs and use **Queue ready PDFs** to add their ready documents to
the running batch. PDFs that still need an ID stay in the list.

In **Extraction settings → Model settings**, the server credentials are the
default. To use your own OpenAI, Anthropic, or Gemini key, enable **Use my API
key**, choose **Find models**, and select a model from the provider’s catalog.
If the key format is unfamiliar, select the provider before looking up models.
The extractor records which models contributed to a result. The key is held
in memory for the current tab and its queued jobs.

Keys beginning with `grok_` use Cursor’s Cloud Agents model catalog. You can
browse and select from that catalog in Model settings. PDFs use the server
default or a direct provider key. The optional Jev and Clairic fields record
System One model IDs alongside the review result for reference.

Review results show provider-reported input and output tokens for each recorded
model call, plus an estimated USD cost based on public standard prices for
known models. Partial or unavailable estimates are labeled. Free tiers,
account discounts, and separate OCR service charges can make the amount on the
provider invoice different. Failed attempts are saved in the browser without
PDF copies when the extractor returns usage information. Approved runs retain
their usage snapshot in SQL run history.

Finished PDFs with generated SQL appear under **Successful extractions**.
Flagged PDFs and results with pending edits appear in the **Manual review
queue**. Use **Review next PDF** to open the first waiting result. Review the
rate table, source PDF, and fiscal years. Open the **Source page log** to jump to
field matches or download the saved references. **Review** on a rate row opens
its matched PDF page, or the suggested rate-table start when available.
The field page log uses unique matches in PDF text or OCR already acquired
during extraction. For older pending results, **Find pages in saved PDF** checks
selectable text without rerunning extraction. Approval retains the page log
alongside the original PDF path. After editing a field, select
**Apply changes** to update the JSON, computed rates, and SQL together.
A flagged result stays in the queue
after recalculation. Acknowledge each check and select **Complete manual
review** to move the result to **Successful extractions** for approval.
Changing a previously flagged result requires reviewing its checks again.

Use **Batch summary → Download summary CSV** to export paths, workbook IDs,
attempt outcomes and errors, approval status, edits, and usage. The summary is
saved in the browser and retains earlier failed attempts when a retry succeeds.
**Download approved CSVs (ZIP)** exports `cfd_types` and `cfd_rates` CSVs per
approved extraction in the selected batch. Columns match `[dbo].[cfd_types]`
and `[dbo].[cfd_rates]` only (no approval id or other review metadata).
Individual downloads and a full export are available in **SQL run history**.
Failed extractions stay in the batch list for retry. Full JSON is available
under the advanced editor and as a download.

Finished results, draft changes, review checklists, and source PDF copies are
saved in the current browser profile and restored on reload. The same app
address and account load the same saved reviews. Clearing folders resets
intake while keeping finished results. Use **Clear finished results** to remove
the saved copies. Reloading during a batch requires adding the unfinished
inputs again.

Open an individual run's **Run actions** to reject or delete it. Rejecting an
unapproved run removes it from review and comparison until you restore it
from **Rejected runs**. Deleting removes that run and its saved PDF from the
browser. Server-side SQL history stays available.

Repeated extractions with the same CA library path appear under one RMA.
Open a run to compare extracted fields and rows. When outputs differ, verify
the differences against the PDF before approving. The source reader below the
rate summary uses the full review width. Select **Review** to edit the
selected row immediately above the source page. Use the page controls to jump
or zoom, or select **Expand viewer** for a larger reading area. New runs preserve the
original extraction for comparison even after a reviewer edits it. New runs record the provider and model for the
text and table outputs that contribute to the extraction. Earlier runs show
that their model was not recorded.

Select **Confirm extraction** after review, then download the approved SQL. Run the SQL outside
the app, then select **Mark SQL run** after it succeeds. The server records the
approved JSON and SQL, original RMA path, approver, operator, and timestamps in
`sql-runs/` next to the clients file. Pending review PDFs are saved in the
reviewer's browser. The app releases its browser copy after the run is recorded.

Set `MELLOROOS_WEB_CHECK_DEBT_STATUS=true` and the server-side
`MELLOROOS_DEBT_SQL_CONNECTION_STRING` environment variable to enable live
debt verification in the web app. The web app defaults to workbook-only matching. Use a SQL Server connection string with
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
