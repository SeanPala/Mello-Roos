# Stack

## Browser-only pilot

Decided December 10, 2026. Host the existing .NET 10 web extractor on one Linux x64 VM. Caddy provides HTTPS, and systemd runs the app as an unprivileged user. Install Git, the .NET 10 SDK, Poppler, and Tesseract English OCR once; the VM fetches a selected Git branch and builds each release with the read-only GitHub deploy key. Each reviewer uses an individual extractor account from their browser.

Use a dated, SQL-audited workbook for Debt ID proposals. The host keeps the workbook, reviewer accounts, and ASP.NET session keys in private state. Finished reviews are stored in each user's browser. Extraction runs one PDF at a time, and unfinished work depends on the open browser tab.

Start with 2 vCPUs and 4 GB of RAM. Verify the real wait time with three reviewers and a representative scanned batch. Revisit job execution if the pilot needs durable work or misses its wait-time target. Revisit data access if manually entered IDs must be verified against current SQL Server data.

The pilot uses Google Compute Engine. Reviewers reach it through a stable HTTPS hostname and individual app logins, with no dependency on the company VPN. Prefer a subdomain of the company domain if authorized DNS access is available. A separately managed domain is the fallback. Keep the same hostname if the app moves to another VPS.

See [Linux deployment](deploy/README.md) for install, checks, and rollback.
