using System.Text.Json;

namespace MelloRoos.Web.History;

internal sealed partial class HistoryApi
{
    // Progress polling needs neither the audit log nor the batch approval samples
    // (the latter can be repeated on hundreds of individual runs).
    private static object ListItem(DocumentRun r) => new {
        r.Id,r.Batch,r.Position,r.Input,r.Model,r.Engine,r.Configuration,r.Personal,r.Created,r.Status,
        r.Pdf,r.VerifiedPath,r.VerifiedDebtIds,r.OutputGroup,r.DebtPurpose,r.AssignedDebtId,r.Started,r.Error,r.LastCompleted,r.Snapshot,r.Aside,r.Import,r.ImportedDraft,
        r.Head,r.Versions,r.Attempt,r.ResultApproved,sqlHeld=SqlHeld(r,r.Head),eventCount=r.Events.Count,retryableSteps=HistoryWorker.RetryableSteps(r),
        diagram=r.Status is "failed" or "partial" &&
            r.Events.LastOrDefault(e=>e.Kind=="Running workflow")?.Detail is JsonElement detail &&
            detail.TryGetProperty("diagram",out var diagram) ? diagram : (JsonElement?)null,
        decisions=r.Decisions.Select(d=>new {d.Revision,d.DecisionValue,d.Note,d.Reviewer,d.At,d.Evaluation})
    };

    // Fetch just enough facts for the existing filters and scoring code. Fetch
    // revisions, downloads, original drafts and citations on explicit inspection.
    private object Summaries(string account,string ids)
    {
        var requested=ids.Split(',');
        if (requested.Length>40 || requested.Any(id=>!Guid.TryParseExact(id,"N",out _)))
            throw HistoryError.Invalid("Choose up to 40 document runs.");
        var runs=store.Use(account,s=>requested.Select(s.Get).ToArray());
        var items=new List<object>();
        foreach (var run in runs)
        {
            var version=run.Revision(null);
            try
            {
                var data=SummaryData(store.Read<BamlCfdReviewResult>(version.Content));
                object? original=run.Versions.Count==1 ? null :
                    SummaryData(store.Read<BamlCfdReviewResult>(run.Versions[0].Content));
                items.Add(new {run=ListItem(run),version,data,original,summary=true});
            }
            catch (Exception ex) when (ex is IOException or InvalidDataException or JsonException or UnauthorizedAccessException)
            {
                items.Add(new {run=ListItem(run),error="Saved review unavailable. Check the history backup."});
            }
        }
        return items;
    }

    private static object SummaryData(BamlCfdReviewResult data)
    {
        static JsonElement Field(JsonElement parent,string key) =>
            parent.ValueKind==JsonValueKind.Object && parent.TryGetProperty(key,out var value) ? value : default;
        static object? Value(JsonElement parent,string key) =>
            Field(parent,key) is { ValueKind:not JsonValueKind.Undefined } value ? value : null;
        static IEnumerable<JsonElement> Rows(JsonElement parent,string key) =>
            Field(parent,key) is { ValueKind:JsonValueKind.Array } rows ? rows.EnumerateArray() : [];
        static object Schedule(JsonElement row) => row.EnumerateObject()
            .Where(p=>p.Name.StartsWith("escalation_",StringComparison.Ordinal) ||
                p.Name is "schedule_key" or "rate_type_id" or "cfd_area")
            .ToDictionary(p=>p.Name,p=>p.Value);
        var raw=data.RawReview;
        var schedules=Field(raw,"cfd_schedules");
        if (schedules.ValueKind!=JsonValueKind.Array) return new {archived=true};
        if (data.ValidationError!=null)
            return new {data.ValidationError,rawReview=new {
                cfd_schedules=Rows(raw,"cfd_schedules").Take(1).Select(_=>new {}),
                cfd_rates=Rows(raw,"cfd_rates").Take(1).Select(_=>new {})
            }};
        var manifest=data.Manifest;
        return new {
            data.SourceHash,data.ExtractionModel,data.VerifiedDebtId,data.DebtPurpose,data.DebtWarning,data.AssignedDebtId,data.CandidateDebtIds,
            rawReview=new {cfd_schedules=Rows(raw,"cfd_schedules").Select(Schedule)},
            sqlRows=new {
                cfd_schedules=Rows(data.SqlRows,"cfd_schedules").Select(Schedule),
                cfd_rates=Rows(data.SqlRows,"cfd_rates").Select(r=>new {
                    class_id=Value(r,"class_id"),cfd_schedule_id=Value(r,"cfd_schedule_id"),
                    max_tax_unit=Value(r,"max_tax_unit"),max_tax_text=Field(r,"max_tax_text").ValueKind==JsonValueKind.String
                })
            },
            reviewContext=new {
                evidence=Array.Empty<object>(),
                schedule_facts=Rows(data.ReviewContext,"schedule_facts").Select(s=>new {
                    schedule_key=Value(s,"schedule_key"),escalation_exception=Value(s,"escalation_exception"),
                    complex_escalation=Value(s,"complex_escalation"),no_escalation_basis=Value(s,"no_escalation_basis"),
                    no_escalation_reason=Value(s,"no_escalation_reason")
                })
            },
            manifest=new {
                escalation_profile=Value(manifest,"escalation_profile"),
                allocation_scope=Value(manifest,"allocation_scope"),
                calculation_type_matches=Rows(manifest,"calculation_type_matches").Select(m=>new {
                    code=Value(m,"code"),status=Value(m,"status")
                }),
                variant_identification=new {
                    components=Rows(Field(manifest,"variant_identification"),"components").Select(c=>new {
                        calculation_type_code=Value(c,"calculation_type_code"),selectors=Value(c,"selectors"),valid=Value(c,"valid")
                    })
                }
            }
        };
    }
}
