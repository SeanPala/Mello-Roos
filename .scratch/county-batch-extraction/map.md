# County-batch RMA extraction — wayfinder map

Status: charting complete — work through frontier tickets

## Destination

A decided, cost-efficient approach and **implementation-ready specification** for a **batch RMA** rate-extraction product: ingest ~200–300 documents at a time, **classify** then **extract** into a human **review/edit queue** (UI edits including escalation and **Computation methods**), approve → interactive `[dbo].[Rate]` SQL/insert, with **accuracy** and **cost** dashboards and a **gated feedback loop** so reviewers (and agent proposals via UI) improve harness surfaces (**Reference material**, contracts, Paths, validation, escalation/computation) over time — shaped so the same harness pattern can later support similar agentic business tasks. Plan/spec first (not the built product in this map). Secondary goal: follow a research-backed AI-assisted engineering methodology while building.

## Notes

- **Domain:** Mello-Roos **RMA** → `[dbo].[Rate]`. Vocabulary in root `GLOSSARY.md` (**CFD Type**, **Calculation Type**, **Reference material**, **Batch**, **Path**, **Computation method**, **Approved unchanged**, **Cost limit**, etc.).
- **Inherit:** Completed [tax-rate-extraction](../tax-rate-extraction/map.md) decisions for field mapping, escalation-at-load, and `[dbo].[Rate]` shape (`assets/rma-to-rate-mapping.md`). Do **not** inherit its one-PDF CLI workflow.
- **Provisional drafts:** [spec.md](spec.md) and [harness-spec.md](harness-spec.md) are inputs to stress-test, not settled law — reconcile into the destination artifact as tickets resolve.
- **Negative exemplar:** Stakeholder `rma_rate_extractor` (city-gated regex monolith, Tax A/B/C UX without **CFD Type** product language, shotgun parsers, no batch/review/cost/learn loop). Learn from it; do not extend it as the core.
- **Coverage framework:** Creator **Calculation Type** categories cover a vast majority — use as framework for accuracy, not a rigid edge-case matrix. The expert's table: [Calculation Type framework](assets/calculation-type-framework.md).
- **Domain primers (read before any rates or database ticket):** the owner's domain overview at the top of the Comments on [How rates and computation work](issues/11-how-rates-and-computation-work.md), and [How the existing database models rates and escalation](assets/database-rate-model.md). The database script and row counts live outside the repo and are read-only.
- **Pipeline posture:** Stages = **intake → classify → extract → validate → review → learn → sql_insert** (no RMA-check stage; membership from manifest/filenames). Text extract first; OCR only if text missing/incomplete. Models for classify/extract **deferred** — lock stage jobs + named **Paths**; provisional Path is structured Reference-material-driven extraction. **Jev/Clairic out of v1** (later cost comparison). Script/regex for intake/validate/SQL and other near-universal triggered rules. Review is UI-only; escalation + **Computation methods** editable. Details: [Stage pipeline and model boundaries](issues/03-stage-pipeline-and-model-boundaries.md). Prior model research retained as future Path candidates: [research/01](research/01-system-one-and-extraction-models.md).
- **Best-practice lens:** [First-iteration plan evaluated against best practice](assets/best-practice-evaluation.md) lists open gaps (agentic engineering, machine learning, testing) and the questions to put to any new decision. Findings, not decisions: the owner chooses which are carried into tickets. Re-read it when closing a ticket or planning an iteration, and add dated findings there.
- **Skills every session:** `/domain-modeling`, `/grilling`; `/research` for model/methodology facts; `/prototype` when a ticket is type prototype. Methodology findings: [Research-backed AI harness methodology](issues/02-ai-harness-methodology.md) / [research/02](research/02-ai-harness-methodology.md).
- **Standing preferences:** Script-driven happy path; agentic loops for hard fails + learn proposals; humans approve process changes and inserts; one primary reviewer for v1; reusable harness extension points, no second product in this map. **Operator skill is designed in:** review UX as generate-and-correct-with-feedback; learn-loop as edit-the-source deliberate practice gated by eval (not approve-only). Stage authoring stays Inputs/Process/Outputs with reference-vs-working labels. Process-edit: UI over plain-file harness surfaces (live preview; gated promote); policy in files, runner in code — see [Reference material schema and process-edit UI](issues/04-reference-material-and-process-edit-ui.md).

## Decisions so far

- [System One and typed extraction models (Jev, Clairic, peers)](issues/01-system-one-and-extraction-models.md) — Jev/Clairic researched as strong *future* Path candidates (classify vs typed extract; Clairic 4-page visual cap); **not** adopted as v1 defaults (see [Stage pipeline and model boundaries](issues/03-stage-pipeline-and-model-boundaries.md)).
- [Research-backed AI harness methodology](issues/02-ai-harness-methodology.md) — ICM (Van Clief & McDermott 2026) is a real but non-peer-reviewed preprint; adopt its Inputs/Process/Outputs contracts + reference-vs-working context split (anchored to Parnas/McIlroy/Liu et al.), keep authoring plain-text and engine script-driven (agents in 2 spots only), and treat operator skill-gain as something to design in via generation-effect review UX + edit-the-source learn-loop (counters Bainbridge/METR deskilling).
- [Stage pipeline and model boundaries](issues/03-stage-pipeline-and-model-boundaries.md) — Stages intake→classify→extract→validate→review→learn→sql_insert; no RMA-check; models deferred (Jev/Clairic later); OCR only if text fails; review UI edits escalation + Computation methods; learn spans five harness surfaces; Paths empirical via gated edits.
- [Reference material schema and process-edit UI](issues/04-reference-material-and-process-edit-ui.md) — Five surfaces as plain files (contracts/reference/paths/validation/escalation·computation); code keeps runner + efficient impls; process-edit UI over same files with live diff/preview and gated promote; per-doc Calculation Type loads notes or flags unmatched; git versioning for v1.
- [How rates and computation work](issues/11-how-rates-and-computation-work.md) — Product computes the **Maximum special tax**; an RMA holds one or more **Schedules**, each with its own CFD Type, Calculation Type, escalation, Rate rows and reviewed non-row fields (exemptions, backup tax, term); Calculation Type is a reviewer-correctable suggestion; owner-named easy types are built in, the rest attempted and flagged for mandatory review; only none and fixed-percent escalation computed in v1; rows always tagged by Schedule, total derived; Approved extraction shaped as a superset of the database's rate tables.
- [Review queue UX](issues/05-review-queue-ux.md) — Every document gets a person (bulk approval disabled); one RMA per claim, a tab per Schedule with a checked-tick gate plus a mandatory-review gate; Calculation Type reassignment with optional re-extract; methods None / Fixed percent / Manual with a per-Schedule method verdict; corrections logged as first-shown vs approved; new outcomes **Superseded** (review then archive) and **Sent back** (structured marks + Leave in queue or **Agentic retry**), both counted in accuracy; cost-limit usage shown on paid reruns; optional `debt_id` at review, required before SQL.
- [Learn-loop gates](issues/06-learn-loop-gates.md) — Owner runs learn after a Batch; one finding per **Proposal**, operator may draft their own fix first; every surface gated by eval on the **Answer key** (Approved extractions only) with per-surface extra checks; auto-reject if overall field match falls by more than run-to-run variation (amended by [Accuracy and cost dashboard measures](issues/08-accuracy-and-cost-dashboards.md)), regressions acknowledged one by one, no override in v1; operator picks full / scoped / sample eval; overfitting guarded by measuring each new Batch before its learnings apply; no mid-Batch change — kill, edit, restart, accuracy per harness commit.
- [Accuracy and cost dashboard measures](issues/08-accuracy-and-cost-dashboards.md) — Headline is the share of documents **Approved unchanged** on the first extraction shown, with a 95% interval, never labelled "accuracy"; rates-unchanged, Schedules-unchanged and approved-after-retry beside it; supporting tables per Stage, including how documents were read and when a stronger Path was needed; no retry cap; **Cost limits** in dollars at three levels (Batch, per paid service, per document), priced at the time of the call; cost per approved extraction counts reviewed Archived extractions; Time is its own tab with pipeline, review and elapsed time; everything is recorded and computed from stored records by tested definitions, displayed by iteration.
- [Classify → extract spike](issues/09-classify-extract-spike.md) — Throwaway classify→extract→regex spike on 17 docs via Cursor Agent CLI (`composer-2.5`) feels workable enough to react to: mostly Calculation Type `none` under starter types 1–3, rate rows often check-clean, ~23k in / ~5.4k out tokens per doc ($0 plan-billed). Artifact: `prototype-spike/out/report.html`. Do not productize; expand easy types / Paths next. Fine-grained `grok_` API keys failed SDK/CLI key auth — CLI login worked.

## Not yet specified

- Where **`debt_id` / Debt** records are sourced from (binding UX is in-scope; provenance deferred). The database's `DebtDocuments` table may already link RMA documents to Debts — see [database findings](assets/database-rate-model.md).
- Index calculation logic: how an Index **Schedule**'s current maximum is computed, where index readings come from, and whether to reuse the database's existing rule. No built-in logic in v1.
- Where **Maintenance** goes. The database's live path distinguishes only Facilities and Services. Ignored for now.
- How "Percentage + $ Amount" escalation is computed (unconfirmed meaning; no existing computation).
- Whether the `CFD_Tax_Type` / `CFD_Tax_Rate` tables are current or deprecated, and who owns them.
- Which starter **Calculation Types** the owner picks (criterion: easily computed), named as the work proceeds.
- Production upsert / conflict policy when `[dbo].[Rate]` already has rows for a district.
- Numeric bar for an acceptable **Approved unchanged** share, and any bar per Calculation Type (set after the first calibration **Batch**).
- Which of the recorded measures appear on screen in the first build, and how the Accuracy, Cost and Time tabs are laid out. All are recorded and computed regardless — see [Accuracy and cost dashboard measures](issues/08-accuracy-and-cost-dashboards.md).
- The **Blind key**: 20–30 documents keyed by hand from the PDF without seeing the tool's output, never used to draft Proposals, as a check on the headline and a fixed yardstick across Batches. Next iteration; the reviewer cannot be asked in this one.
- Predicted cost per run type from first-Batch data, warnings when a run looks likely to approach a **Cost limit**, and showing provider rate limits.
- A target for documents per reviewer hour, and whether review time is converted to dollars.
- An agent that retries a sent-back document until it gets it right, possibly changing harness settings along the way.
- Abstracting the dashboard filters out of the built-in set.
- Provenance of the document list / manifest (who builds county membership) — filenames imply RMA vs not.
- Whether local/GPU-hosted models are realistic on the operator machine.
- Rule-based auto-approval after calibration (per Calculation Type, once its approved-unchanged rate clears the bar) with a sampled second check; enabling bulk approval. Reverses "every document gets a person" — likely ADR-worthy when decided.
- A diagnostic agent for sent-back extractions, built after the calibration Batch. Role fixed in [Learn-loop gates](issues/06-learn-loop-gates.md): on demand only, names a likely cause (misread text, missing or wrong rule, wrong Calculation Type, computation defect, Path limit), never edits a surface. Open: how its diagnosis is stored and grouped in the learn report, and its relation to the agent for documents failing every path.
- An override for the learn-loop pass rule (v1.1 or v2). The held-out slice of the **Answer key** is now the Blind key above.
- Automatic or mid-Batch **Proposal** triggers (recurrence thresholds, a single flagged note), if post-Batch learn proves too slow.
- Where **Archived extractions** of superseded documents could live in the database, if anywhere.
- Predict-first review mode for operator skill (after calibration).
- When/how to move the determinism boundary after the first empirical results (process is in Notes; triggers not ticketed yet).
- Exact classify/extract vendor models for v1; **Jev/Clairic cost-comparison** after a provisional Path exists.
- Future OCR-trigger classifier (System One / similar).
- Cloud/webapp-backed store for harness versioning (after git v1).
- Keystroke-level full-pipeline re-run in process-edit UI (beyond live text/diff preview).

## Out of scope

- Extending the stakeholder city-regex monolith as the primary architecture.
- Parcel lists, Exhibit A / APN extraction, geospatial parcel DB, disclosure-report generation.
- Computing proportionate yearly levies from live debt service.
- Building a second agentic business automation in this map (harness reuse only).
- Claiming exhaustive coverage of every RMA edge case beyond the Calculation Type framework.
- Dedicated RMA-check stage (membership from manifest/filenames).
