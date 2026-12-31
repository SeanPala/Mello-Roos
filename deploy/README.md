# Linux deployment

Use this runbook only for an approved release. Keep browser reviews as the default. The first upgrade installs a compatible history reader with shared history disabled. A second switch enables a probe-only pilot. Admit reviewers after testing the backup, restore and fallback.

## Prepare a release locally

The candidate branch is `codex/server-library-workbook`. The pre-history revision `4a36bab` cannot read saved revisions. Use the full **reviewed commit SHA** that includes the new code, templates, tests, units and manifest. A working copy and a passing local rehearsal do not establish a deployable remote revision.

[The source manifest](release-inputs.sha256) covers the Linux build, packaging and deployment scripts, host templates, tests and selected documentation. [The inventory tool](../scripts/release-inputs.py) includes existing and new source files. It excludes build output, scratch work, PDFs, private state, accounts, credentials and local research. Inspect additions to source directories before refreshing the manifest. Use a fresh export directory. The checksum command below uses Linux. On macOS use `shasum -a 256 -c deploy/release-inputs.sha256` inside the export.

```sh
set -eu
python3 scripts/release-inputs.py list
python3 scripts/release-inputs.py verify
work=$(mktemp -d)
python3 scripts/release-inputs.py export "$work/source"
(cd "$work/source" && sha256sum -c deploy/release-inputs.sha256)
```

After intentional changes, inspect the path list, run `python3 scripts/release-inputs.py refresh`, review the manifest diff and verify again. Include the manifest itself in the release. Stage only reviewed paths. Check the staged diff for unrelated data. Links into the repository issue tracker refer to the full checkout and stay outside the source export. The deployment verifier reads Git objects directly and rejects missing or linked inputs, added source, changed hashes or a different branch tip.

Before promotion, require a passing [Linux smoke job](../.github/workflows/linux-smoke.yml) for that SHA. The job builds a clean Linux x64 export, checks the application and native SQLite, packs both BAML executables, exercises the complete operation list and runs synthetic HTTPS and rollback checks. [Local checks](../scripts/check-history-offline.sh) use .NET 10, BAML CLI 0.28.0, Python 3.10+, OpenSSL, Poppler, Tesseract English, Node 22 and Playwright Chromium. Restore the web and four check projects first. The full repository includes two local PDF controls which stay outside the release archive. No smoke check needs a provider key.

## Prepare the host

Use the dedicated Linux x64 VM `ctd-extractor`. Confirm its reserved external IPv4 address and point the approved hostname's A record at it. Add AAAA only with working IPv6. Allow inbound TCP 80 and 443, restrict SSH, and keep port 5080 on loopback. Install Git, .NET 10 SDK at `/usr/bin/dotnet`, Python 3.10+ with SQLite, Caddy, util-linux, Poppler, Tesseract with English data and BAML 0.28.0 for the build account. Check free space for release copies, temporary files, local state and backup scratch.

For a new host, provision a **read-only** GitHub deploy key. Protect the private key under `/root/.ssh`. Register only its public half in repository settings. Verify the GitHub host key before connecting. Reuse the existing clone and service account on upgrades.

```sh
sudo install -d -m 0755 /opt/melloroos /opt/melloroos/releases
sudo git clone --no-checkout --branch codex/server-library-workbook git@github.com:SeanPala/Mello-Roos.git /opt/melloroos/source
sudo useradd --system --user-group --no-create-home --shell /usr/sbin/nologin melloroos
sudo install -d -o melloroos -g melloroos -m 0700 /var/lib/melloroos /var/lib/melloroos/keys
sudo install -d -m 0700 /etc/melloroos
```

### Pin the bootstrap before the first upgrade

Start from an independently reviewed SHA and the full HTTPS hostname without a scheme or port. In a root shell on the authorized VM, supply `sha` and `host`. Keep the verified export outside the checkout. Never start the old deploy script from the clone. Its running process can continue with the old packaging logic even if its checkout changes.

```sh
set -eu
branch=codex/server-library-workbook
repo=/opt/melloroos/source
: "${sha:?Set the reviewed full commit SHA}" "${host:?Set the approved HTTPS hostname}"
printf '%s\n' "$sha" | grep -Ex '[a-f0-9]{40}'
git -C "$repo" fetch --no-tags origin "refs/heads/$branch"
test "$(git -C "$repo" rev-parse --verify 'FETCH_HEAD^{commit}')" = "$sha"
stage=$(mktemp -d /opt/melloroos/.review-XXXXXXXX)
git -C "$repo" show "$sha:scripts/release-inputs.py" > "$stage/inputs.py"
reviewed="$stage/source"
python3 -I -B "$stage/inputs.py" export-commit "$repo" "$sha" "$reviewed"
bootstrap="$reviewed/scripts/deploy-gcp-vm.sh"
```

Use the same procedure for every update. This keeps the code under review, host templates and bootstrap aligned. The bootstrap checks its own bytes against the pinned commit, verifies origin, serializes releases and exports into a new build directory. It leaves the checkout untouched.

### Private state and authentication

- Install the audited 2,968-row Debt ID workbook as `/var/lib/melloroos/DebtId_Listing.xlsx`, readable only by the service account. Keep lookup in workbook mode and live Debt status checks off. Grant that account traversal and PDF read access under `/opt/melloroos/library/CA`. Never put private files under the web root.
- Use [model.env.example](model.env.example) for `/etc/melloroos/model.env`, root-owned, mode 0600. Preserve approved credentials separately from the release. Confirm the model configuration with the service owner. Keep Jev and Clairic off. Readiness makes no inference request and cannot verify provider access, cost or quality.
- Install [pilot.env.example](pilot.env.example) once as `/etc/melloroos/pilot.env`, root-owned, mode 0600. Set `MELLOROOS_ADMIN_ACCOUNTS` to the dedicated probe sign-in and selected operator accounts. Leave history path and history accounts empty for browser mode. Keep the four settings in this file only. Use unquoted values on separate lines. Choose simple account names using letters, digits, underscores, periods, @ or hyphens. For subsequent changes, stage a complete replacement as `/etc/melloroos/pilot.next.env` with identical protection. Leave the active file unchanged. A successful switch consumes the staged file and keeps the prior settings in pilot.previous.env. After a failed activation check which files are present before retrying.
- Store the probe's canonical account name and password in `/etc/melloroos/probe.json` as a JSON object with exactly the keys `name` and `password`. Use a protected editor, root ownership and mode 0600. Keep the secret out of arguments, logs and shell history. This account needs diagnostic access and pilot membership whenever history is enabled. Give each reviewer a separate sign-in. Back up the account file, key directory, workbook and private configuration separately.
- Install [melloroos.service](melloroos.service) in `/etc/systemd/system/` and run `systemctl daemon-reload`. Keep one service and one writable queue owner. Merge [Caddyfile](Caddyfile) into Caddy's active configuration with the real hostname, including its maintenance matcher. Validate with `caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile` and reload Caddy. Enable Caddy and enable the app for boot. Confirm the certificate works before starting the switch. The probe reaches this exact HTTPS site via loopback with certificate and hostname verification.

Create a **new** account using the existing application. The command prints a password and resets an existing account of the same name. Use it in a protected terminal and deliver reviewer credentials privately.

```sh
sudo -u melloroos sh -c 'umask 077; MELLOROOS_CLIENTS_PATH=/var/lib/melloroos/clients.json /usr/bin/dotnet /opt/melloroos/current/MelloRoos.Web.dll client add release-probe'
```

On an empty host, first publish the reviewed web project to a temporary root-owned directory accessible to the service user. Use `dotnet publish "$reviewed/web/MelloRoos.Web.csproj" -c Release -r linux-x64 --self-contained false -o /opt/melloroos/account-tool`. Substitute that directory for `current` in the account command. This account tool never serves HTTP.

## Release switch

Record the operator, previous and target release, approved mode, rollback authority and last verified recovery point. Stop submissions and confirm all tabs have finished uploading and collected browser results. Schedule away from backups. Unacknowledged model calls can be charged again. The legacy app cannot report a drain, so independently confirm all users are idle before using the first upgrade command.

Choose one command matching the transition in the prepared root shell.

| Situation | Command |
| --- | --- |
| Existing pre-history service, confirmed idle | `bash "$bootstrap" "$branch" "$sha" "$host" browser --legacy-drained` |
| Empty VM with no current link | `bash "$bootstrap" "$branch" "$sha" "$host" browser --first-install` |
| Later browser-only release or return to browser mode | `bash "$bootstrap" "$branch" "$sha" "$host" browser` |
| Pilot with staged settings or an existing approved pilot | `bash "$bootstrap" "$branch" "$sha" "$host" pilot` |
| Existing pilot continuing a server-key queue with unchanged settings | `bash "$bootstrap" "$branch" "$sha" "$host" pilot --resume-queue` |
| History inspection with staged read-only settings | `bash "$bootstrap" "$branch" "$sha" "$host" recovery` |

Before switching, the bootstrap verifies `cfd-review`, `workflow-tools`, the staged templates, exporter, web assets, SQLite, backup tool, OCR and the complete operation set including `RunSchedules` and `RunRates`. The service account runs offline preview and replay from the Linux release without model keys. By default the script rejects a busy service before creating `/opt/melloroos/maintenance`. Caddy closes the external route while the application pauses writes and dispatch. The script waits for the worker to acknowledge the hold and refuses to stop on unresolved requests, queued work or outstanding browser results.

Use `--resume-queue` only for a new pilot release with a verified backup and no staged settings, incomplete uploads, personal-key jobs in flight, active writes or uncollected browser results. The site goes into maintenance while the current shared extraction finishes (up to 20 minutes). The switch compares the saved queue under the hold before and after restarting. The candidate must verify that the queued jobs can run before the site reopens. If the candidate fails, the switch checks the same queue on rollback.

The release can retain one previous packed baseline for queued jobs with a matching engine and saved workflow. New submissions use the current version. Changes to the exporter, catalog, pinned reading tools or a custom workflow may require waiting for the queue to finish. Confirm that the next document starts after reopening. Items already waiting for manual confirmation still need review.

After stopping the service, the switch installs any staged pilot file, replaces the symlink atomically and starts one service. It checks unauthenticated denial, sign-in, Secure cookie, review page, expected SHA, mode, tools, workbook, library and session keys. In history mode it checks storage and queue access. A writable pilot must also render a synthetic prompt without an RMA. Read-only mode blocks all history POSTs. Startup retries have a 60-second budget with per-request timeouts. Caddy reopens only after successful verification.

On failure after the stop, the switch stops the candidate, restores the prior pilot settings and link, starts the previous service and checks it through HTTPS. The legacy fallback can verify only sign-in, workbook mode and browser UI. A failed first install or unverified rollback leaves maintenance in place. Inspect the service, links, private configuration and journal without printing secrets. Resolve the cause and verify the intended release behind the hold before removing it. Never clear a hold while a switch is active. A failed switch exits nonzero even if rollback succeeds.

## Shared history operations

1. Keep the initial browser release available as a compatible reader. Verify HTTPS, login and the browser workflow from a separate device. Check the release SHA in **Diagnostics**. Confirm the hosting directory, workbook, session keys and library permissions. Test the Caddy maintenance response externally during a controlled window.
2. Stage a probe-only pilot with `MELLOROOS_HISTORY_PATH=/var/lib/melloroos`, `MELLOROOS_HISTORY_READ_ONLY=false` and just the probe account in `MELLOROOS_HISTORY_ACCOUNTS`. Use private local storage for `history-v1`, mode 0700. Leave space for SQLite WAL, source PDFs, OCR, immutable revisions and growth. Keep the default 128 MiB reserve or increase `MELLOROOS_HISTORY_RESERVE_BYTES` in the service environment. Low space pauses writes and processing. Add capacity without deleting objects, the database or its WAL.
3. Run the approved pilot switch. Until the first verified backup, use synthetic checks only. Confirm `/cfd-review.html` opens browser reviews and `/cfd-review.html?history=1` opens the pilot for the probe. Verify denial for a nonmember. An empty list denies everyone. An omitted list preserves legacy all-account access in the app, so the release switch requires an explicit list.
4. Complete the [off-VM backup, hourly verification, alert and isolated recovery runbook](../docs/history-recovery.md). Verify the mounted source independently. Test backup loss, alert delivery, restore and account recovery. **Diagnostics** reports aggregate queue state, storage and backup status. A stale or missing marker does not prove a recoverable copy. A writable switch with any additional reviewer requires a verified marker from a check within two hours and a snapshot no older than 26 hours.
5. Stage the probe and approved reviewers only, run another authorized pilot switch, and confirm account boundaries using separate browsers. See [reviewer controls](../docs/shared-review.md) and [offline evidence and manual checks](../docs/review-parity.md). Monitor disk space, queue failures and waiting time, repeatedly interrupted jobs, timer failures and backup age. Watch live jobs after reopening. Record the last verified snapshot time and the work that could be lost since then.

### Isolated recovery and rollback

For a UI failure, keep IndexedDB intact. Stage browser mode to hide shared history or use a known compatible release with read-only history for inspection. Setting `MELLOROOS_HISTORY_READ_ONLY=true` disables history writes and dispatch. It leaves browser extraction available. Block provider egress on isolated recovery hosts. Preserve a copy of the live store. Restore into a fresh directory and confirm fixed and current links, source, citations, drafts, findings, workflow versions, cross-account denial and rejected writes. Never restore over newer work or downgrade the schema. Check for ambiguous interrupted requests before resuming one writable worker.

Before changing defaults, complete an authorized HTTPS and mixed-batch trial with a real scan, multiple Schedules, an indexed RMA and a difficult table. Exercise interrupted uploads, reconnect, concurrent edits, library lookup, revision links and export. With separate data and cost approval, compare original and staged extraction on identical prepared pages. Record errors in Schedule coverage, Rate assignments, values, escalation, units and citations, along with correction time, usage and cost. Keep experiments optional while a material regression or an unverified recovery path remains.
