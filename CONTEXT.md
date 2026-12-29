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
