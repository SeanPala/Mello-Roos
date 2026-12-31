# CFD review compatibility

Browser reviews remain the default at `/cfd-review.html`. On a configured server, **Open shared history** (`history-switch`) opens `/cfd-review.html?history=1`. The same editor handles document run links and fixed review revisions. **Browser reviews** returns to the account's local records.

The [original checklist](../.scratch/extractor-improvements/evidence/review-compatibility.md) records the baseline at `4a36bab` on macOS with .NET 10.0.400, Python 3.15.2, Node 22.23.0 and Playwright 1.63.0. The build, 11 JavaScript tests, 75 Python tests, progress integration and original Chromium check passed. One opt-in live test was skipped. The [history tickets](../.scratch/durable-history/spec.md#implementation-order) retain the acceptance criteria and separate verification notes.

## What the same fixture showed

[Browser review](../tests/review-browser.cjs) passed in both modes. Each run made two model-stub calls across two submissions. A December CPI citation produced an Index prediction with period `M12`. A manual Correct check yielded 1/1. Editing the first Rate from 1124 to 1127 in the table and then to 1129 in JSON preserved the prediction after reload. Linked review JSON and rows JSON retained their respective Schedule links. The CSV included the source path, and both CSV and SQL preview contained 1129. The original draft download retained “Parcel acreage” after the reviewer encountered a quantity error. A correction to 2.5 validated without another extraction.

Two differences matter to reviewers.

- **Checks follow the inspected revision.** Browser mode retains the local check history. Shared mode showed three saved versions after the two edits. The latest started unchecked, and the first decision remained in the audit. The selected revision determines which values a new check covers.
- **Live eligibility changes as results arrive.** Repeating the PDF and repairing the draft excluded both copies from the live sample, leaving 0/0 in the duplicate group. [The accuracy test](../tests/history-accuracy.cjs) exercised 39 document runs and reopened the original frozen 1/1 with its prediction, source and decision references. Saved evaluations are available under Accuracy.

## Controls and evidence

The last column lists checks to repeat manually before widening use. The offline column describes automated coverage.

| Area and existing controls | Shared destination | Offline evidence | Manual follow-up |
| --- | --- | --- | --- |
| Selection · `pdf-files`, `open-library`, `library-selection`, `library-lookup` | New extraction | Chromium selected a nested folder with unique, ambiguous and missing workbook matches and used a direct unbound path. [API checks](../tests/history-api.cjs) rejected a mismatched Debt ID and a changed library file. | Add the same folder twice, remove items and reconcile ready counts before submitting. |
| Processing · `run-panel`, `steps`, `skip`, `cancel` | Current batch and Past extractions | [Progress](../tests/review_progress.py) exercised cancellation on the original path. [Worker checks](../tests/history-worker.cjs) skipped a running item, let its sibling finish, resumed the same run and recovered interrupted preparation and validation. | Compare elapsed time, recent steps, warnings and totals in two browsers throughout a mixed batch. |
| Configuration · `model`, `reset-model`, `api-key`, `threshold` | Workflows and Accuracy in shared history, Orchestration in browser reviews | Model reset and the preview slider worked. A lost personal key paused processing until re-entry. The worker test scanned temporary history files for a sentinel credential. | Confirm next-run settings and review the key-entry flow on the intended HTTPS host. |
| Finding work · `facets`, `queue`, `reset-filters` | Current batch, Needs review and Accuracy | Chromium found all eleven filter labels, combined two escalation choices with a source check, verified 37 of 39 results and cleared the filters. [Safety checks](../tests/history-safety.cjs) observed no full review or PDF requests on the timeline. | Walk through all queue dispositions, then check return position and expansion after filtering and opening a review. |
| Individual review · `review`, `source-pdf`, `open-source-pdf`, `evidence` | Review from a document run or fixed link | [Recovery](../tests/history-recovery.cjs) reopened the stored PDF and citation after the library file changed. Missing source bytes warned without losing the review. Progress tests exercised index periods and SQL shortening. | Follow page links on a multi-Schedule scan. Inspect Calculation Types, allocation, OCR warnings and the older extractor link. |
| Draft repair · `repair-*` | Review draft dialog | Progress tests withheld rows and SQL for an invalid quantity. Chromium downloaded the draft and repaired the quantity. The API preserved the invalid revision after repair. | Try missing rows, consecutive validation failures, set aside and restore from the queue. |
| Editing · `table-view`, `advanced-review-json`, `download-*` | Selected revision | Chromium exercised double-click, Enter, discard, apply and all four downloads. Unsaved JSON blocked all four and a review switch. A simulated low-space rejection preserved the draft. Retrying after a lost acknowledgement appended one revision. | Check keyboard-only edits and manual backup-tax overrides across both schemas. Inspect generated SQL as text only. |
| Accuracy · `audit`, `scores`, `sample`, `review-rules`, `export-audit` | Accuracy and Check escalation | [Scoring tests](../tests/escalation-review.test.js) and Chromium covered optional rules, note validation, random unchecked sampling and audit export beyond filters. The 89% preview granted no approvals at 34/34. At 35/35 the live 90% Wilson rule approved two unchanged targets for escalation only. Stale samples and targets failed atomically. | Review saved rules from older browser profiles and compare evaluation cutoffs across workflow versions. |
| Existing data · `review-store.js`, `clear-reviews` | Browser reviews and explicit import | Repeated and concurrent imports preserved one result per source record. Changed records conflicted. Missing PDFs were identified. Chromium opened an archived schema read-only. Pending or malformed inputs and credential fields were refused by the import endpoint. | Reconcile representative old records, local rules and unresolved pending jobs against an isolated account before clearing any disposable browser profile. |

## Recovery evidence and limits

In [the two-browser rehearsal](../tests/history-recovery.cjs), one reviewer saved 1514 over 1574. The second retained a conflicting 1814 proposal and reapplied only a quantity of 4. Latest reopened at 1514, fixed at 1574. A batch link copied from a one-of-three search reopened all three members and excluded a deliberate rerun. After a forced restart and an isolated restore, a fresh signed-in browser could still read both links, the original PDF, the draft, one dismissed finding with its reason and a sibling left open. Reading the saved work caused no new model calls.

The rehearsal used a temporary backup destination, a read-only restore followed by writable recovery, and a local fallback to browser reviews followed by re-enabling history. It rejected a corrupt backup object and a restore over an existing destination. A real release switch, production HTTPS and account recovery, actual backup scheduling, protected off-VM storage, freshness alerts and recovery from a previous good day still need operational verification. A daily backup can leave roughly a day of work at risk. These checks used synthetic extraction inputs and local doubles. They establish no live OCR quality, model accuracy, provider costs or client database behavior.

## Repeat offline

Run from the repository root with dependencies already installed, Playwright and Chromium available to Node, and an unpacked development build. The fixture starts disposable loopback servers with a temporary workbook, library, account state and command doubles. Keep packed clients out of the development output. No provider credentials or client database are needed.

```sh
dotnet build web --no-restore --disable-build-servers -m:1 -p:UseSharedCompilation=false
node --test tests/escalation-review.test.js
CFD_LIVE_SCHEDULE_TESTS=0 python3 -B -m unittest discover -s tests -p 'test_*.py'
python3 -B tests/review_progress.py
node tests/review-browser.cjs
node tests/review-browser.cjs --shared
node tests/history-api.cjs
node tests/history-worker.cjs
node tests/history-safety.cjs
node tests/history-accuracy.cjs
node tests/history-recovery.cjs
```

[Workflow history](../tests/workflow-history.cjs) also checks that optional retries preserve a human edit. [Comparison](../tests/comparison-browser.cjs) checks that independent fact checks and grouped actions stay separate from escalation verdicts.

## Additional integration checks

[Navigation](../tests/history-navigation.cjs) passed with three independent signed-in Chromium profiles. One concurrent save won, and both stale drafts remained available. Two lost manifest acknowledgements followed by a reload produced one run and one model invocation. The browser rejected an external login return, kept a filtered list on return, imported a completed legacy job once, reported an unresolved job without replay, and retained shared work after local removal. A read-only startup with no database failed without creating an empty store. The intact reader and subsequent writable restart returned the saved work.

The [offline suite](../scripts/check-history-offline.sh) includes the shared and original review paths, scoring, navigation, worker recovery, [confirmed step retries](../tests/workflow-retry.cjs), workflows, comparisons, grouped review, feedback, index controls and packaging. The [reviewer guide](shared-review.md) describes optional features and trial limits.

### Staged workflow editor

[Graph checks](../tests/workflow-graph.test.js) cover valid and invalid connections, cycle prevention, repair of incomplete drafts and typed model settings. The [Chromium canvas check](../tests/workflow-canvas.cjs) edits the diagram with drag and drop, clicks and the keyboard. It verifies the saved graph after reload, reorders peers, changes downstream stages, undoes a deletion and resolves an edit conflict without publishing over the other draft.

The [conditional routing check](../tests/workflow-routing.cjs) exercises the scheduler and real evidence scorer with simulated model calls. It counts requests at, above and below a threshold, with withheld scores and with equivalent or differing readings. It checks that auxiliary evidence cannot trigger reconciliation, skipped branches make no calls, and a retry preserves earlier decisions and the primary result. The canvas check also exercises conditional presets, threshold edits, shared inventory, input changes and validation after reload.

The [worker fixture](../tests/workflow-retry.cjs) holds a simulated baseline call open while a competing reader returns. It verifies the two-call limit, interrupts the workflow, then resumes from the competing answer without calling that reader again. The baseline remains the original review. A workflow saved without parallel baseline execution still finishes that step first.

## Integrated offline record · December 31, 2026

The checkout on `codex/server-library-workbook` passed the following local checks. The previously captured baseline script in the [decision tracker](../.scratch/extractor-improvements/evidence/review-baseline.cjs) also passed. Counts below include the final Python rerun after adding three retention and recovery controls.

| Check | Observed result |
| --- | --- |
| .NET 10 | Web build and four check projects passed. The comparison, workflow, index and existing projection checks ran successfully. Two local PDF controls covered prepayment-only ENR language and a prior July CPI-U observation with a 4% floor. |
| BAML 0.28.0 | Type check and all 13 offline tests passed. All seven new BAML files passed the format check. The formatter still flags the existing baseline prompt and baseline test. Those files were preserved. |
| JavaScript and Python | 23 JavaScript unit tests passed. 78 Python tests passed and the opt-in live test was skipped. The separate progress integration passed. |
| Local integration | Browser and shared parity passed, plus ten suites for API isolation, recovery, safety, navigation, worker checkpoints, accuracy, comparison, workflow editing, workflow retry and index refinement. |
| Packaging | An isolated Release publish included static files, the backup script and Linux x64 SQLite runtime assets. Both BAML executables packed on macOS. Help checks, protected prompt preview and saved-answer replay passed. No VM release was built or deployed. |

[Backup controls](../tests/test_history_backup.py) restored the previous day's fixture after the newest copy lost an object. A simulated full destination published nothing. A 27-hour-old set tripped the freshness check, a new set cleared it, and 30-day expiry retained recent copies and the live object. This exercises local logic only. The production destination, timer, alert delivery, access controls and real recovery point remain unverified.

### Follow-on implementation records

The [history spec](../.scratch/durable-history/spec.md) and 19 individual issues lead into these six phase records. Each links the relevant resolved decisions, implementation, acceptance cases, offline fixtures and pilot boundary.

1. [Matched county comparison](../.scratch/county-comparison/spec.md)
2. [Configurable extraction including Jev and Clairic](../.scratch/configurable-extraction/spec.md)
3. [Evidence assessment and batch feedback](../.scratch/evidence-assessment/spec.md)
4. [Grouped review](../.scratch/grouped-review/spec.md)
5. [Prompt playground and orchestration](../.scratch/workflow-authoring/spec.md)
6. [Focused index refinement](../.scratch/index-refinement/spec.md)

The synthetic county fixture shows how to reproduce a comparison. Only a representative matched trial and human checks can establish quality, time savings or cost. The index experiment requires a validated, correctly delimited private catalog for series matching. Keep new workflows optional pending that evidence.

### Workflow editor walkthrough

The editor was exercised with Chromium in an isolated copy of the offline demo. With the same score preset at 1366 × 768, the top of the diagram moved from 596 to 337 pixels. Both stages fit in the first view. At 390 × 844 it moved from 1,225 to 568 pixels, with both first-stage cards side by side. These measurements include the demo banner. They describe scripted walkthroughs. Reviewer time and model accuracy remain unmeasured.

| Task | Check |
| --- | --- |
| Prepare a batch | Pick a PDF, open Workflows, inspect the next extraction settings and return with the file still selected. Check the published selection stays put during draft edits. |
| Compare readers | Add a parallel call, change its model, connect a reconciliation and select disagreement. Disconnect a reader and try to publish. Reconnect it and reload the draft. |
| Limit refinements | Set a score threshold of 90. Harbor Point scores 83.3 and triggers review. Lake Terrace scores 100 and skips it. Lowering the threshold to 83.3 skips Harbor Point too. |
| Check before publishing | Run the disagreement preset on the same two examples. Check the trial and All activity for a reconciliation on Harbor Point and a skip on Lake Terrace. Verify a skipped step has no corresponding model request. |
| Repair an edit | Remove the inventory, check that testing and publishing are blocked, then undo. On a phone, edit the threshold and return to the diagram. |

## Release rehearsal

[Account tests](../tests/pilot-access.cjs) cover new and existing sessions, restricted deep links, revocation, denied uploads, worker authorization, separate administrator access and cleared diagnostics after session loss. [Release tests](../tests/release_smoke.py) use a local TLS proxy, disposable accounts, a synthetic workbook, SQLite and the packed binaries. They exercise browser mode, pilot access, the worker lease, offline prompt compilation and a staged workflow publication. Forced failures cover a missing tool, a tool that starts but cannot render the prompt, and a failed transition to pilot mode. Each rollback checks the prior release through HTTPS. A recovery copy rejects history writes. Browser fallback and forward recovery preserve the publication.

[Bootstrap tests](../tests/test_release_bootstrap.py) substitute local tools for host operations. [Source export tests](../tests/test_release_inputs.py) build a temporary Git tree without committing. [Switch tests](../tests/test_release_switch.py) include a busy queue, first-install failure, legacy fallback, configuration restoration and an unverified rollback that leaves maintenance active. The [Linux workflow](../.github/workflows/linux-smoke.yml) must pass on the approved SHA before deployment. The [deployment runbook](../deploy/README.md) lists the separate host, backup and reviewer checks.
