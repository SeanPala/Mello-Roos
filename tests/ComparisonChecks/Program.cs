using System.Text.Json;
using MelloRoos.Web.History;

var page = """
<<<PAGE 1>>>
Facilities. Maximum increases by 2% annually except as noted.
Table. Class A $1,574 per unit
Class B $1,514 per unit
Class C $2,024 per acre
Short description
""";
var opts = new JsonSerializerOptions(JsonSerializerDefaults.Web);
InventoryFact Rate(string className,string value,string unit,string field) => new("rate","Area 1",1,className,
    null,unit,null,null,field,field=="max_tax_rate" ? value : unit,1,
    $"Class {className} $" + value + " " + unit,"critical");
var facts = new InventoryFact[] {
    new("schedule","Area 1",1,null,null,null,null,null,"escalation_rate","2%",1,
        "Maximum increases by 2% annually","critical"),
    new("schedule","Area 1",1,null,null,null,null,null,"description_short","Short description",1,
        "Short description","minor"),
    Rate("A","1,574","per unit","max_tax_rate"),Rate("A","1,574","per unit","max_tax_unit"),
    Rate("B","1,514","per unit","max_tax_rate"),Rate("B","1,514","per unit","max_tax_unit"),
    Rate("C","2,024","per acre","max_tax_rate"),Rate("C","2,024","per acre","max_tax_unit")
};
var source = new SourceInventory(true,[],facts);
ComparisonAssessment Compare(SourceInventory input,string? warning=null) =>
    new(page,JsonSerializer.Serialize(input,opts),warning);

object Row(string id,string name,string amount,string unit) => new {
    schedule_key="B01",rate_key=id,class_name=name,max_tax_rate=amount,max_tax_unit=unit };
JsonElement Review(params object[] rates) => JsonSerializer.SerializeToElement(new {
    cfd_schedules=new[] { new { schedule_key="B01",rate_type_id=1,escalation_rate="0.02",
        cfd_area="Area 1",description_short="Short description" }},
    cfd_rates=rates,review_context=new { evidence=Array.Empty<object>() }
});
void Check(bool condition,string name)
{
    if (!condition) throw new Exception(name);
    Console.WriteLine("PASS  "+name);
}

var a=Row("A7","Class A","1574.00","unit");
var b=Row("A2","B","1514","per unit");
var c=Row("R100","C","2024","per acre");
var full=Review(c,a,b);
var assessor=Compare(source);
var first=assessor.Assess(full);
Check(first.Score==100 && first.SupportedWeight==36 && first.AssessedWeight==36,
    "match by class and scope, independent of order and generated IDs");
Check(first.Facts[0].Affected.Length==3 && first.Facts[0].Weight==5,
    "one Schedule rule covers three Rates");
var missing=assessor.Assess(Review(c,a));
Check(missing.Score==72.2m && missing.MaterialConcerns==1 && missing.Facts.Count(f=>f.Status=="missing")==2,
    "one missing class, two missing fields and one underlying concern");
var swapped=assessor.Assess(Review(Row("A7","A","1514","per unit"),Row("A2","B","1574","per unit"),c));
Check(swapped.Score==72.2m && swapped.MaterialConcerns==2, "do not pair using the tested amount");
var invented=assessor.Assess(Review(a,b,c,Row("R101","D","3400","per parcel")));
Check(invented.AssessedWeight==41 && invented.MaterialConcerns==1 &&
    invented.Facts.Last().Status=="additional","unmatched Rate enters the denominator");
var ambiguous=assessor.Assess(Review(a,b,c,Row("R101","A","3400","per parcel")));
Check(ambiguous.Facts.Count(f=>f.Status=="unresolved")==2 && ambiguous.MaterialConcerns==0,
    "ambiguous Rate assignments stay unresolved");
Check(Compare(source with {Reliable=false,Gaps=["Missing attachment"]}).Assess(full) is {Score:null,Facts.Length:8},
    "unreliable inventory withholds total and retains individual details");
Check(Compare(source with {Facts=[.. facts,facts[0]]}).Assess(full).AssessedWeight==36,
    "repeated source evidence adds no votes");
Check(Compare(source with {Facts=[.. facts,facts[0] with {Value="0.03"}]}).Assess(full).Score==null,
    "conflicting inventory values do not produce a score");
Check(Compare(source with {Facts=[.. facts,facts[0] with {Page=2}]}).Assess(full).Score==null,
    "false page citation cannot establish coverage");
Check(Compare(source,"Reported omission").Assess(full).Score==null,"flagged snapshot withholds score");
var amounts=swapped.ForFeature("Amount");
Check(amounts.Score==33.3m && amounts.Facts.Length==3 && amounts.AssessedWeight==15 &&
    swapped.ForFeature("Escalation").Score==100 && swapped.ForFeature("Timing").Score==null,
    "partial task scoring limits the denominator and withholds scores on empty tasks");
Check(Compare(source with {Facts=[..facts.Skip(1),facts[0],facts[2] with {Value="1514"}]}).Assess(full)
    .Gaps.Any(g=>g.Contains("stated amount")),"a real quote cannot support another row's amount");
var fallback = new ComparisonAssessment("<<<PAGE 1>>>\nClass A maximum tax $1,574 per unit.",null).Assess(full);
Check(fallback.Score==null && fallback.Facts.Count(f=>f.Status=="supported")==2,
    "offline scan makes two local checks without claiming complete coverage");
Check(new ComparisonAssessment("<<<PAGE 1>>>\nPrepayment maximum tax $1,574 per unit.",null)
    .Assess(full).Facts.Length==0, "prepayment-only assignment excluded from offline scan");
var conflict=new ComparisonAssessment("<<<PAGE 1>>>\nClass A maximum tax $1,574 per unit.\nClass A maximum tax $1,514 per unit.",null).Assess(full);
Check(!conflict.Facts.Any(f=>f.Field=="max_tax_rate") && conflict.Gaps.Any(g=>g.Contains("Conflicting passages")),
    "offline passage scan preserves uncertainty when readings disagree");

