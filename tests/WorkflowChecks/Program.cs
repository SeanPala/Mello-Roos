using System.Text.Json;
using System.Text.Json.Nodes;
using MelloRoos.Web;
using MelloRoos.Web.History;
using static MelloRoos.Web.History.WorkflowProviders;
using static MelloRoos.Web.History.HistoryStore;

static void Check(bool condition,string message)
{
    if (!condition) throw new Exception(message);
}
static void Rejected(Action action)
{
    try { action(); }
    catch (Exception e) when (e is InvalidDataException or HistoryError or JsonException) { return; }
    throw new Exception("Expected rejection.");
}

var source = """
    <<<PAGE 1>>>
    Zone | Class | Assigned charge per dwelling
    East | 1000–1299 sf | $1,215
    West | 1000–1299 sf | $1,215
    West | 1300+ sf | $1,305
    """;
var empty = Decode<JsonElement>("{}");
var raw = Decode<JsonElement>("""
    {"cfd_schedules":[{"schedule_key":"S1","cfd_area":"East"}],"cfd_rates":[
        {"schedule_key":"S1","rate_key":"R1","max_tax_unit":"per dwelling","class_name":"1000–1299 sf"},
        {"schedule_key":"S1","rate_key":"R2","max_tax_unit":"per square foot"},
        {"schedule_key":"S1","rate_key":"R3","max_tax_unit":"per acre"}]}
    """);
var context = Decode<JsonElement>("""
    {"evidence":[{"record_key":"R2","page":1,"quote":"West | 1300+ sf | $1,305","field_name":"max_tax_rate"}],
    "rate_pattern_facts":[{"rate_key":"R1","page":1,"quote":"East | 1000–1299 sf | $1,215"},
    {"rate_key":"R3","page":4,"quote":"not found"}]}
    """);
var result = new BamlCfdReviewResult(raw,empty,empty,context,empty,"","",0,0,[]);
var input = ChargeInput(result,source);
Check(input.Unresolved.Single().Rate=="R3" && input.Proposals.Count==2,"Reject missing citation");
Check(input.Pages.Count==1 && input.Proposals.First().Area=="East","Preserve heading and class scope");
var request = JsonSerializer.SerializeToElement(JevRequest(input,"jev-1.16.0"),Json);
Check(request.GetProperty("questions").EnumerateObject().Count()==4,"A Choice and companion Noul per proposal");
Check(!request.GetRawText().Contains("not found"),"Keep unmatched data out of requests");
var answer = Decode<JsonElement>("""
    {"model":"jev-1.16.0","answers":{
    "clear_0":{"type":"noul","noul":0.9},
    "basis_0":{"type":"choice","choice":"supported","confidence":0.95,"probabilities":{"supported":0.98,"unsupported":0.02,"insufficient":0.0}},
    "clear_1":{"type":"noul","noul":0.2},
    "basis_1":{"type":"choice","choice":"unsupported","confidence":0.95,"probabilities":{"supported":0.01,"unsupported":0.98,"insufficient":0.01}}
    },"usage":{"input_tokens":712}}
    """);
var pinned = request.GetProperty("model").GetString()!;
Check(pinned=="jev-1.16.0","Request the exact Jev release");
Rejected(()=>JevRequest(input,"jev-latest"));
var checks = Decode<JsonElement>(JevResult(input,answer,pinned));
Check(checks.GetProperty("requestedModel").GetString()==pinned &&
    checks.GetProperty("respondingModel").GetString()==pinned,"Record both Jev versions");
Rejected(()=>JevResult(input,empty,pinned));
Rejected(()=>JevResult(input,answer,"jev-1.14.0"));
Rejected(()=>JevResult(input,Decode<JsonElement>(answer.GetRawText().Replace(pinned,"jev-latest")),pinned));
JevResult(input,Decode<JsonElement>(answer.GetRawText().Replace(pinned,"jev-1.14.0")),"jev-1.14.0");
var decisions = Decode<ChargeDecision[]>(checks.GetProperty("checks").GetRawText());
Check(decisions.Single(c=>c.Rate=="R1").Outcome=="supported","Accept a high-confidence match");
Check(decisions.Single(c=>c.Rate=="R2").Outcome=="insufficient","Abstain when the companion is uncertain");
Check(checks.GetProperty("provider").GetProperty("usage").GetProperty("input_tokens").GetInt32()==712,"Retain provider usage");
Rejected(()=>JevResult(input,Decode<JsonElement>(answer.GetRawText().Replace("0.98","0.12")),pinned));
Console.WriteLine("PASS Jev scope, row grounding, abstention, distribution validation and usage");

var clairic = JsonSerializer.SerializeToElement(ClairicRequest("%PDF-1"u8.ToArray(),1),Json);
Check(clairic.GetProperty("fields").GetProperty("assigned_rows").GetProperty("type").GetString()=="list","Typed table request");
Rejected(()=>ClairicRequest([0],33));
Rejected(()=>ClairicRequest(new byte[4*1024*1024+1],1));
Rejected(()=>ClairicResult(Decode<JsonElement>("""{"success":false}"""),source));
var table = Decode<JsonElement>("""
    {"success":true,"result":{"truncated":false,"answers":{"assigned_rows":{
        "type":"list","valid":true,"complete":true,
        "value":[{"zone":"East","property_class":"1000–1299 sf","amount":"$1,215","basis":"per dwelling","page":1,"quote":"East | 1000–1299 sf | $1,215"},
                 {"zone":"West","property_class":"1000–1299 sf","amount":"$1,215","basis":"per dwelling","page":1,"quote":"West | 1000–1299 sf | $1,215"}]}}}}
    """);
var read = Decode<JsonElement>(ClairicResult(table,source));
Check(read.GetProperty("rows").GetArrayLength()==2,"Keep repeated rates distinct");
Check(read.GetProperty("warnings").ToString().Contains("omitted rows"),"Catch an omitted row even when marked complete");
var missing = Decode<JsonElement>(ClairicResult(Decode<JsonElement>("""
    {"success":true,"result":{"truncated":true,"answers":{"assigned_rows":{
        "value":null,"guess":[{"amount":"$9"}],"complete":false,"valid":false}}}}
    """),source));
Check(missing.GetProperty("rows").GetArrayLength()==0 && missing.GetProperty("warnings").GetArrayLength()>=3,
    "Do not promote guesses or discard truncation errors");
Console.WriteLine("PASS Clairic limits, rejection, repeated prices, omitted rows and null/guess handling");

const string original = """
    {"cfd_schedules":[
      {"schedule_key":"s1","cfd_area":"District-wide","escalation_rate":"0.020","initial_roll_year":2024,"display_order":1},
      {"schedule_key":"s2","cfd_area":"West","rate_type_id":2,"escalation_index_period":"M12"}],
     "cfd_rates":[
      {"schedule_key":"s1","rate_key":"r1","class_id":"1","class_name":"Class A","max_tax_rate":"1215.000","max_tax_unit":"per unit","max_sqft":"unlimited"},
      {"schedule_key":"s1","rate_key":"r2","class_name":"B","max_tax_rate":1215,"max_tax_unit":"unit"},
      {"schedule_key":"s2","rate_key":"r3","land_use":"Retail stores","max_tax_rate":800,"max_tax_unit":"acre"}],
     "review_context":{"issues":[],"evidence":[{"record_key":"r1","page":2}]}}
    """;
var reading = Decode<JsonElement>(original);
var reordered = Decode<JsonElement>("""
    {"cfd_schedules":[
      {"escalation_index_period":"M12","rate_type_id":2,"cfd_area":"West","schedule_key":"X"},
      {"schedule_key":"Y","initial_roll_year":2024,"debt_id":7,"rate_type_id":0,"cfd_area":"districtwide","display_order":2,"escalation_rate":"2%"}],
     "cfd_rates":[
      {"schedule_key":"X","rate_key":"p","land_use":" RETAIL  STORES ","max_tax_rate":"800.0","max_tax_unit":"acre"},
      {"schedule_key":"Y","rate_key":"q","class_name":"B","class_description":null,"max_tax_rate":"1.215e3","max_tax_unit":"unit"},
      {"schedule_key":"Y","rate_key":"t","class_id":"2","class_name":"a","max_tax_rate":"$1,215","max_tax_unit":"unit",
       "initial_roll_year":2024,"max_sqft":2147483647,"max_tax_qty":"1 unit","nost_type_id":1}],
     "review_context":{"issues":[{"detail":"check"}],"evidence":[]}}
    """);
Check(!WorkflowAgreement.Disagree([reading,reordered,reading]),"Ignore reordering, keys, evidence, defaults and harmless formatting");
JsonElement Changed(Action<JsonArray,JsonArray> edit)
{
    var review = JsonNode.Parse(original)!;
    edit(review["cfd_schedules"]!.AsArray(),review["cfd_rates"]!.AsArray());
    return JsonSerializer.SerializeToElement(review);
}
foreach (var changed in new[] {
    Changed((_,r)=>r[0]!["max_tax_rate"]="1215.00001"),
    Changed((_,r)=>r[0]!["max_tax_unit"]="per parcel"),
    Changed((_,r)=>r[0]!["class_name"]="Class C"),
    Changed((_,r)=>r[0]!["max_sqft"]=2000),
    Changed((_,r)=>r[2]!["land_use"]="Offices"),
    Changed((s,_)=>s[1]!["escalation_index_period"]="M11"),
    Changed((s,_)=>s[0]!["escalation_rate"]="0.025"),
    Changed((s,_)=>s[1]!["cfd_area"]="East"),
    Changed((_,r)=>r[1]!["schedule_key"]="s2"),
    Changed((_,r)=>{
        var duplicate = r[1]!.DeepClone();
        duplicate["rate_key"]="extra";
        r.Add(duplicate);
    })
})
    Check(WorkflowAgreement.Disagree([reading,reordered,changed]),"Detect a changed value, Schedule membership or duplicate Rate in a third answer");
Rejected(()=>WorkflowAgreement.Disagree([reading]));
Rejected(()=>WorkflowAgreement.Disagree([reading,empty]));
Rejected(()=>WorkflowAgreement.Disagree([reading,Changed((_,r)=>r[1]!["rate_key"]="r1")]));
Rejected(()=>WorkflowAgreement.Disagree([reading,Changed((s,_)=>s[1]!["schedule_key"]="s1")]));
Rejected(()=>WorkflowAgreement.Disagree([reading,Changed((_,r)=>r[0]!["max_tax_rate"]="12,15")]));
Rejected(()=>WorkflowAgreement.Disagree([reading,Changed((s,_)=>s[1]!["cfd_area"]="East"),
    Changed((_,r)=>r[2]!["schedule_key"]="missing")]));
Console.WriteLine("PASS workflow disagreement, normalized equivalence, Schedule membership and invalid comparisons");
