# Filter original results and accuracy groups
Type: prototype
Status: resolved

Which filter layout helps reviewers find large, accurate RMA groups?

## Answer

Use the compact toolbar from variant E. Reviewers can select multiple values and keep secondary fields collapsed. Apply the same original-prediction filter to completed extractions, accuracy groups and random sampling. Keep the approval preview in Orchestration separate from real decisions.

## Comments

Prototype source on branch `codex/prototype-rma-filters`, commit `591c2c0`. Run `dotnet run --project web --urls http://127.0.0.1:5264` there and open http://127.0.0.1:5264/cfd-review.html?variant=E to compare the five alternatives on simulated data.
