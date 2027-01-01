# Shared CFD review

The browser path remains the default. When the operator enables private history for your account, choose **Open shared history** or visit `/cfd-review.html?history=1`. Only members of the same signed-in account can open its links. Sharing one login records account identity only. Each account has its own history and defaults. If a saved link reports that shared history is unavailable, choose **Browser reviews** to continue locally. Browser storage stays separate. Ask the operator to check your account before trying to recreate missing work.

## Pilot access

Set `MELLOROOS_HISTORY_ACCOUNTS` in the service environment to a comma-separated list of approved sign-in names before enabling the history path. For example, `MELLOROOS_HISTORY_ACCOUNTS=reviewer-a,reviewer-b` admits those two accounts only. The application ignores surrounding spaces and uses the same case-insensitive match as sign-in. There are no wildcard grants. Choose account names without commas or surrounding spaces.

* An **unset** list preserves the previous behavior. All active accounts can open history when a store is configured. An **empty** list admits nobody. A configured list also blocks anonymous local mode. With no store, everyone retains browser reviews only.
* Set `MELLOROOS_ADMIN_ACCOUNTS` separately for the **Diagnostics** link. Only explicitly named active sign-ins can use it. An administrator needs the same pilot access as any other reviewer to use history. Diagnostics grants no access to another account's saved work.
* Change lists during a controlled restart after draining work. The server checks requests against the current list, including sessions that survive a restart. Pending jobs from removed accounts pause when picked up. After restoring access, inspect activity before resuming. A previously interrupted call could incur a second charge. Keep the list in place during read-only recovery.

See [operations and recovery](../deploy/README.md#shared-history-operations) for host setup and verification.

## Submit and find work

1. In **New extraction**, choose one PDF from your device, turn on **Multiple PDFs** for a local batch, or select files from the library. You can combine sources. Check the total on the processing button before submitting. Choose **Select entire library** in the library picker to include all eligible RMA PDFs, even when browsing a subfolder. **Remove** takes one PDF out of the selection. Clearing either source keeps the other selection. When no ID matches, enter an optional positive Debt ID or leave it blank. Identification and upload each run one PDF at a time. Unreadable PDFs stay selected for retry. At acceptance the server rechecks the PDF and its exact path against the configured workbook or DebtDocuments lookup.
2. The second tab, **Workflows**, combines the next extraction settings and the workflow editor. Expand **Next extraction** to select a published workflow or the original baseline, check the model and return to **New extraction**. The summary shows what the next batch will use. Changing that selection leaves the shared draft alone. Your PDF selection stays in place. Start processing once. The batch retains its settings and original members. The server can continue accepted items after the tab closes. Items still uploading need the original file or a retry from the library. Do not assume a pending item was accepted.
3. **Past extractions** searches names, library paths including county, Debt ID, date and run or batch IDs. A batch link opens all original members. **Needs review** retains document filters, queue choices and review rules. A rule can route a document to optional review without recording a verdict. **Accuracy** shows escalation evidence and frozen evaluations.
4. **Skip PDF** stops one item. **Stop batch** stops outstanding work. Check **All activity** before resuming. A captured first output can be revalidated locally. An interrupted model call with no saved answer can be charged again. A new answer for a failed workflow step requires explicit confirmation. A personal key stays in memory. Supply it again in **Workflows** after restart. If a pinned version is unavailable, restore compatible settings or deliberately start a new run.

## Review a Debt ID and its schedules

A PDF is extracted once. Each result has its own linked schedules, rates, source evidence, revisions and downloads. The overview counts PDFs separately from completed results.

- **No ID** gives separate outputs for distinct levy purposes such as Facilities, Services and Maintenance. Assign an ID later or keep the result unassigned. SQL for unassigned schedules retains its missing-ID guard.
- **One ID**, matched or entered manually, keeps the schedules together. A warning calls out multiple purposes. A manual ID is labelled separately from a path match.
- **Several matches** prompt a search for at least that many schedule groups. If the purposes alone cannot account for the matches, the extractor checks distinct schedules within a purpose. It flags count differences for review. It never fills a gap by copying a rate. Choose a candidate in each result and click **Confirm Debt ID**. A sibling result cannot claim the same ID. Clear an incorrect assignment before reassigning it.

Use **Levy purpose**, search by assigned ID, or choose **Missing or flagged Debt IDs**. **Approve result** applies only to that result's current revision. **Approved results** filters the list. Saving a change, including a new ID, requires a new approval. **Check escalation** stays independent. Multiple results from the same reading are excluded from the unique-PDF accuracy sample. Previous saved reviews retain their original grouping.

## Review several batches together

Open **Needs review** to see all batches. Check one or more rows to limit the results. **All batches** clears that selection. The overview counts submitted PDFs, including unfinished work. **View** opens a batch in **Past extractions** with individual statuses and recovery actions.

Search for a county, document, Debt ID, model, date or run. Choose a review status such as **Incorrect** or **SQL on hold**, then use the extraction filters and **Review queue** together. **Shown** counts the saved results in the list below for each batch. **Active results** excludes set-aside drafts. **All saved results, including set aside** includes them. Extraction filters use the original predictions. The dedicated draft queues can show unvalidated rows without a prediction.

**Escalation** shows every method, including those with zero matches. Each result counts in one category by default. Check **Include matches within Mixed RMAs** to find a Mixed RMA under its schedule methods as well. For example, **Mixed · Fixed percentage + Staged** then matches any of those three choices. It counts once per choice and appears once in the combined results and filtered SQL. The checkbox does not change optional review rules. The default Fixed percentage rule still excludes Mixed RMAs.

**Next to review** follows the selected batches and filters. **Back to list** returns to the same selection. Changing the overview leaves the processing queue alone. Accuracy, duplicate detection and optional review rules retain their existing scope.

## Download SQL previews

- **Download filtered SQL** uses every result shown in the list, including rows outside the visible scroll area. Check the count before downloading.
- **Batch SQL** in **Needs review** or **Past extractions** includes all members of that batch, regardless of current filters.
- **Download SQL preview** on a held revision includes the generated inserts with a hold warning. **Download draft SQL preview** provides read-only SQL Server queries over saved, unvalidated rows. Drafts have no generated inserts.

Apply or discard pending edits first. The preview uses the saved revisions selected when you open it. Later completions and edits appear in the next export. Check the counts and warnings, then choose **Download SQL** for one file. Each section identifies its source, batch, run, revision and escalation verdict. Separate scripts use SQL Server `GO` separators. Duplicate PDFs stay separate. Unfinished runs, empty drafts and unavailable SQL are listed with reasons. If a request fails, retry the preview to get a complete file.

The application never runs the downloaded SQL. Check holds, amounts, shortened labels and Debt IDs against the source. Each insert script retains its original actor and Debt ID checks. A download records no verdict and releases no hold.

## Build a workflow in the diagram

1. Open **Workflows**. Keep the current draft or choose a preset. **Original baseline** keeps the single model call. **Staged baseline** separates Schedule discovery and Rate extraction into two calls. **Compare original and staged** runs both paths on the same prepared pages and starts the review with the staged result. It uses three calls per PDF. A preset replaces the draft after confirmation. **Undo** restores the previous diagram.
2. Select **Read pages** in Stage 1. Automatic reading uses OCR on pages below a chosen number of non-space characters (300 by default). You can request OCR on every page or require fresh text even when a matching reading exists. These local operations add no model calls. A resumed run keeps its saved pages. Explicit replay uses the original text.
3. Select **Schedules + Rates** and choose **Split into two steps** to change just that branch. Downstream steps stay connected. In **Identify Schedules**, set a model and optional guidance for finding levies, Areas and escalation rules. Each Schedule needs a quote from the cited page. An empty or unsupported map stops that branch. **Extract Rates** receives the map and all prepared pages. It checks the boundaries against the source and returns complete Schedules with nested Rates. Choose its model and published prompt independently. The application validates complete answers and checks citations automatically. If the Rate reader fails, retry it from **Past extractions** to reuse the saved map.
4. Give each step a useful **Step name**. Clear it to restore the automatic name. Renaming leaves saved connections intact. **Add step** shows source tasks and actions for the selected output. Use **From** to branch from an earlier answer, or drag a task onto its input. **Add stage** continues from the final stage. Both use the same operations. To repeat a step with matching settings and inputs, select it and choose **+ Parallel call**. The reserved baseline always keeps the next extraction model and original instructions. Change those settings on a copy.
5. To connect existing steps, drag between dots, select the two dots in order or use the destination’s input menu. A single-input task replaces its input. **Reconcile inputs** combines two or more answers or checks, including at least one complete answer. Choose the other inputs when there are several options. Use **×** to disconnect an input. Drag cards within a stage or use the arrows to reorder them. **Expand** gives the diagram more room.
6. Open **Settings** to check **Primary result** and **Concurrent calls**. A combined or staged extraction or its configured fallback starts the review. Other answers stay available for comparison. Drafts autosave, including unfinished connections. Resolve errors before testing or publishing. **Publish** makes a permanent version the default for new batches. **Versions** lets you inspect, copy or restore earlier workflows.

Stages reflect dependencies. A Schedule map can feed multiple Rate readers. A review, index check or charge check needs one complete answer. Printed rows come directly from the PDF. An evidence inventory reads the prepared pages independently and serves only scoring. Each extraction can have one fallback.

A workflow can have up to 32 model steps, with 1–4 calls in flight. Ready steps can overlap as capacity allows. **Allow calls alongside baseline** lets other readers start before baseline validation finishes. Previously saved workflows keep their original scheduling. An interrupted parallel answer can be recovered from its saved response. Only a new provider call incurs new model usage.

### Run a step conditionally

Select a card and change **Run when**. Steps default to **Always** once their inputs are ready. The two presets below put the condition on the selected card. Each new batch keeps the exact rules it started with.

* **Review if score is low**. Select **Review one answer** or **Refine index rules**, choose **Evidence score is below** and set a threshold from 0 to 100. The preset starts at 90. A score of 80 runs the step at 80.1 and skips it at 80. The score measures automated evidence support for the connected answer. A withheld score or flagged reading skips the step. Use **Add inventory** if the diagram lacks one. The inventory costs one model call per PDF, shared by all score conditions. The dotted line marks this dependency. Only the selected answer goes to the refinement.
* **Reconcile on disagreement**. Connect two or more full answers to **Reconcile inputs** and choose **Answers disagree**. Set each reader's model on its card. The local comparison checks Schedule and Rate values, including descriptive text and which Rates belong to which Schedule. It ignores generated keys, order, citations, case, extra whitespace and equivalent numeric formatting. Any differing answer triggers reconciliation. Agreement or an unreadable comparison skips it. Additional printed rows and charge checks can inform the proposal without triggering it.

The dashed lines lead to conditional steps. A skip also skips steps that need that output, with no calls for those steps. Independent branches continue and the primary review stays in place. A failed input, including a failed inventory request, blocks dependent work until recovery. A retry reuses recorded decisions for unchanged inputs.

Open **Test draft**, select a saved PDF or a complete batch and choose **Run test**. Results update as the trial progresses. Use **Refresh results** to check again. Closing the panel leaves the trial running. Reopen it to see the results or find them in **Past extractions**. The trial and **All activity** show each decision and its reason. A **Run** decision allows a call. Check the subsequent activity for its outcome. The conditions themselves use no model calls.

## Share, inspect and correct

After saving **Correct**, **Incorrect** or **Unsure** under **Check escalation**, choose **Next to review** to open the next unchecked RMA matching your filters. The count updates as results arrive. Navigation follows the list and wraps once to earlier unchecked items. A batch stays within that batch. Starting from **Needs review** also includes matching batches in your search. Choose **Review optional** to work through optional checks separately.

Incorrect and Unsure remain visible for follow-up, but Next skips them. **Reset** returns a check to the unchecked queue. Save a changed note by selecting a verdict again. Apply or discard unfinished table or JSON edits before moving on.

**Copy link** follows the latest save of one document run. **Copy link to this revision** preserves the exact save. **Batch overview** shows the intake totals. **Saved versions** compares earlier saves, while **All activity** includes checks, attempts and proposals. A rerun creates another run, even when the PDF bytes are identical. **Compare runs** opens those related extractions side by side.

The review retains the linked table and JSON editors, original PDF and citations. Apply validates the complete review. Exports are blocked while edits are pending. If another tab saves first, inspect the latest changes, reapply selected fields, preview the combined review and validate. An ambiguous row needs manual inspection. A repairable draft retains the original draft. A missing source or uncertain check should be verified independently before relying on the result.

A finding records the affected provision or Rate and evidence. A confirmed material error places a hold on the document. Ordinary review and candidate responses withhold the SQL. Explicit previews label held revisions, including earlier saves that predate a verified correction. A human must verify a relevant, validated correction against the original PDF and record the reason before releasing the hold. A model score, a dismissal and an unrelated edit cannot release it.

Use **Prepared text & rerun** to inspect page coverage and report defects. Automatic reuse checks identical bytes, compatible preparation, integrity, coverage and shared flags. A reported omission triggers a fresh reading. A specific recovered table can proceed automatically. An uncertain repair requires comparing the old and new text to the PDF. Earlier saved readings remain intact.

**Import existing history** reads the current browser's account records and PDFs. It fetches available pending results without resubmitting work. Retry to pick up completed jobs. Missing or expired jobs, missing PDFs, partial records and changed copies are reported separately. Originals and browser rules stay local. An earlier archive stays read-only. An imported check of unknown provenance is preserved in activity and excluded from measured original accuracy.

## Evaluate a change

| Phase | Operation | Interpretation |
| --- | --- | --- |
| 1 · County comparison | In **Comparison** select a broad, fixed county cohort and a baseline. Match alternatives to the same PDF bytes. Keep failures, drafts and omissions in view. | Start with one feature, or attribute all gains and regressions to the tested bundle. Compare complete answers separately from individual tasks. Inspect differences and unknowns before drawing conclusions. |
| 2 · Configurable extraction | Open **Workflows**. Configure primary and optional branches, models, pinned prompts, inputs, dependencies and fallback. | Independent extractions read the source separately. Refinements see a prior answer. Reconciliation sees multiple candidates. A recovery fallback is excluded from independent comparisons. A successful primary survives optional failures. |
| 3 · Assessment | Open **Assess evidence** on a saved revision. Inspect source passages, assignment, coverage, weighted support and material concerns. Configure **Batch feedback** in Comparison. | The score weights facts 5, 3 or 1 and requires a reliable independent inventory. Missing coverage can withhold a total. Off disables future rechecks. Suggest is the default. Automatic runs rechecks on eligible frozen batch peers. Assisted findings never overwrite a human revision or change the frozen result. |
| 4 · Grouped review | Open **Grouped review** in Comparison. Narrow by document filters and escalation provisions, inspect exceptions and affected Rates, then preview edits with exclusions. | Partial checks stay scoped. Undo a saved change per document as another version. A stale document needs independent review. |
| 5 · Prompt authoring | Use **Prompts** before a run or **Improve prompt** from a review. Edit instructions and rules beside the protected schema and source. Preview or replay, then test on saved inputs when authorized. | Local preview and replay have no inference cost. Suggestions and new extractions may incur charges. Publish and Restore are explicit account actions. Existing workflows retain their pinned prompts and batches retain their frozen workflow. **Try baseline** keeps the original available. |
| 6 · Index refinement | Add the optional index refinement to a workflow and compare it with its parent. Inspect observations, bounds, governing purpose, series matches and source passages before accepting selected changes. | Follow [the catalog and index trial guide](index-refinement.md). Ambiguous series remain unset. Supporting detail stays outside the Schedule columns. No index retrieval or levy calculation occurs. |

When a manual sample is appropriate, distinguish randomly sampled checks from targeted review and feedback. Only definitive manual checks of unique original predictions contribute to original escalation accuracy. Rechecking an edited revision does not reward the original prediction. A live duplicate changes eligibility without rewriting prior evaluations. The preview slider under **Accuracy** does not change the 90% Wilson lower-bound gate. Batch approval applies only to eligible unchanged escalation predictions. The audit export includes history beyond the current filters.

For a real matched trial, prefer San Diego. Freeze the broad sample before review, include diverse RMA families and keep failed and partial cases visible. Inspect automatic results before corrections. Record review seconds, attempts, elapsed time, known usage, unknown costs, material errors, wins, regressions, ties and unknowns with denominators. Check promising changes on unseen families and repeat a subset for variability. Keep an unexplained material regression optional. Require measurable time, effort or cost benefit when quality is flat. The offline fixtures establish behavior only.

## Provider boundaries

| Connector | Server settings | Information sent when authorized |
| --- | --- | --- |
| Baseline and BAML stages | Existing server OpenAI key or a reviewer key over HTTPS | The selected operation can use prepared text, saved answers, edited instructions or a PDF for table extraction. Review its inputs first. |
| Jev | `MELLOROOS_ENABLE_JEV=true` and `TYPESAFE_API_KEY` | Selected page text and bounded charge-basis proposals. A low-confidence or unsupported choice can abstain. |
| Clairic | `MELLOROOS_ENABLE_CLAIRIC=true`, `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_AUTH_TOKEN` | The original PDF for a flat assigned-tax table. The connector enforces a 4 MiB and 32-page limit. Page, quote and coverage alarms require review. |

The optional connectors require explicit confirmation for each new submission. A resumed attempt uses the already selected configuration. Disable the server flags to keep connectors unavailable. Do not paste secrets into prompt text, evidence, notes or uploads. The app preserves those items. Provider pricing and bills require independent verification. Unknown cost is never treated as zero.

## Local checks

Use an unpacked development build, restored .NET 10 projects, BAML 0.28.0, Node, Playwright with Chromium, Python 3 and local PDF tools. Run `bash scripts/check-history-offline.sh` from the repository root. If Playwright is installed in a separate module directory, include it in `NODE_PATH`. The script uses local doubles, synthetic sources and two local PDF controls. It exercises an isolated publish and packed preview and replay without deploying anything. [Compatibility evidence](review-parity.md) distinguishes this from pilot acceptance.
