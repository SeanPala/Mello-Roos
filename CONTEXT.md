# CFD Rate Extraction

The extractor interprets a Rate and Method of Apportionment (RMA) as source facts for review and rate loading.

## Language

**Calculation Type**:
A numbered, descriptive category for a special tax rate pattern. It describes how a rate is selected and charged; it is not the legal tax amount or a computation method.
_Avoid_: Variant code, rate type

**Rate pattern**:
The selectors that determine when an RMA rate applies, together with the basis on which it is charged. One special tax can contain several rate patterns.

**Selector**:
A source-defined characteristic that determines which rate applies, such as a Zone, land use, or building square footage band.

**Charge basis**:
The quantity to which a rate applies, such as a residential unit, acre, parcel, or building square foot. A selector can differ from the charge basis: a BSF band may select a per-unit amount.

**Schedule**:
One separately governed special tax for a levy purpose, applicable geographic Area and governing escalation rule. Classes with independent escalation rules use separate Schedules even when the purpose and Area coincide.

**Index observation**:
The index reading or average specified by an RMA for a particular period. The observation period can differ from the publication date and the date the tax changes.

**Provision**:
A rule in an RMA, such as when an annual adjustment takes effect or which Rates a backup tax covers. Its meaning may depend on a definition, table or exception elsewhere in the document.

**Grouped review**:
Review of the same kind of provision across several RMAs. Each provision is judged in the context of its own RMA and the Schedules or Rates it governs.

### Extraction history

**Batch**:
A set of RMA documents submitted together for extraction. Each submitted document has its own document run within the batch.

**Document run**:
One requested extraction of one PDF, including the alternatives compared during that extraction. A deliberate rerun starts a new document run, while resuming interrupted work continues the same one.

**Prepared text snapshot**:
The page-by-page text of one PDF as read with particular preparation settings, including which pages used OCR. Several document runs can share a snapshot, and a later reading leaves the earlier snapshot intact.

**Candidate result**:
An extraction proposed for a document run by one configuration. A reconciled result can combine candidates while preserving each original.

**Debt result**:
The schedules and linked rates reviewed together for one Debt ID. A document run can yield multiple results. The ID can remain unassigned while a reviewer checks the match.

**Review revision**:
A particular debt result as it stood at one save. Later corrections create new revisions of that review. Approvals apply to the reviewed revision.

**Review finding**:
A possible error in how a review revision represents an RMA. Several checks can point to one finding about a provision shared by multiple Rates.

### Extraction comparisons

**Automated evidence score**:
An estimate of how well the RMA supports the assessed facts in a candidate result, including whether expected facts are present. It does not measure human-verified accuracy.

**Independent extraction**:
An extraction made from the source without seeing another candidate’s answer to the same task.

**Refinement**:
A proposed correction based on one earlier answer. The original remains available for comparison.

**Reconciliation**:
A new candidate result produced by considering multiple answers together. Each original remains available.

**Fallback**:
A substitute used when the selected method fails. It counts as a recovery attempt and does not provide an independent comparison.

**Stage comparison**:
A comparison of candidate results for the same task on the same RMA, either with and without a stage or with alternative ways of performing that task.

**Assisted result**:
A candidate result that incorporates reviewer feedback from the batch being evaluated. It remains distinct from the original automatic result and from a human review revision.

**Material extraction error**:
An error or omission that changes the tax amount, when the tax applies, what it covers or which properties it applies to.

**Complete index extraction**:
An extraction that captures the full, correct index rule for every applicable Schedule in an RMA.

### Extraction configuration

**Prompt version**:
A permanent set of extraction instructions and domain rules for one task. Different workflows can use different versions of the same prompt.

**Workflow version**:
A permanent arrangement of extraction steps, their settings and the specific prompt versions they use. A batch keeps the workflow version it started with.
