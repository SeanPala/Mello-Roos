// Offline, including the real Python exporter. No model, database service or credentials.
using System.Diagnostics;
using System.Text.Json;
using System.Text.Json.Nodes;
using MelloRoos.Web;
using MelloRoos.Web.History;

static void Check(bool ok,string message)
{
    if (!ok) throw new InvalidOperationException(message);
}

static void Reject(Action action,string test)
{
    try { action(); }
    catch (HistoryError) { return; }
    throw new InvalidOperationException("Should have rejected " + test);
}

static IndexCitation Cite(string field,string quote,int page=1) => new(page,quote,field);

static IndexObservation Cpi(string definition,string periodText,string? period="M12",string code="CUURDEMO")
    => new("cpi","Consumer Price Index","U.S. Department of Labor","Los Angeles-Riverside-Orange County",
        "All Urban Consumers",null,period,null,periodText,null,null,null,
        [Cite("definition",definition), Cite("period",periodText)], [code]);

static IndexRule Rule(string clause,IndexObservation observation,int method=10)
    => new("S1","governing_index","Check the cited rule.",[Cite("escalation_type_id",clause)],[observation],
        method,null,null,null,null,null,"Apply the governing index.",null,null,null,null,null,null);

static async Task<BamlCfdReviewResult> Baseline(int method=10, string? series=null,
    string? period=null, params string[] areas)
{
    if (areas.Length == 0) areas = ["districtwide"];
    return await BamlCfdReviewRunner.NormalizeAsync(JsonSerializer.Serialize(new {
        cfd_schedules = areas.Select((area,index)=>new {
            schedule_key=$"S{index+1}",cfd_area=area,rate_type_id=1,
            escalation_type_id=method,escalation_series_id=series,escalation_index_period=period,
            escalation_rate=method==1 ? "0.02" : null,backup_tax_flag=false
        }),
        cfd_rates = areas.Select((_,index)=>new {
            rate_key=$"R{index+1}",schedule_key=$"S{index+1}",max_tax_rate="1142",
            max_tax_unit="per unit",backup_tax_flag=false
        }),
        review_context = new {source_ref="fixture.pdf",issues=Array.Empty<object>(),evidence=Array.Empty<object>()}
    }),CancellationToken.None);
}

static JsonElement Row(BamlCfdReviewResult result, int i=0) => result.SqlRows.GetProperty("cfd_schedules")[i];
static string? Value(BamlCfdReviewResult result, string field,int i=0) =>
    Row(result,i).GetProperty(field) is var v && v.ValueKind != JsonValueKind.Null ? v.ToString() : null;
static JsonElement Audit(BamlCfdReviewResult result,int i=0) =>
    result.ReviewContext.GetProperty("index_refinement").GetProperty("schedules")[i];
static string Decision(BamlCfdReviewResult result,int i=0) => Audit(result,i).GetProperty("status").GetString()!;

static Task<BamlCfdReviewResult> Refine(BamlCfdReviewResult parent, string source, IndexCatalog? catalog,
    params IndexRule[] proposals)
{
    var json = new JsonSerializerOptions { PropertyNamingPolicy=JsonNamingPolicy.SnakeCaseLower };
    var raw = JsonSerializer.Serialize(new IndexResponse(proposals),json);
    return IndexRefinement.ApplyAsync(parent,source,"""{"pdf_page_count":8,"ocr_pages":[3]}""",
        raw,catalog,catalog == null ? null : HistoryStore.Hash(HistoryStore.Encode(catalog)),"trial",CancellationToken.None);
}

const string header = "series_id,family,name,publisher,geography,population,frequency\n";
const string definition = "The U.S. Department of Labor Consumer Price Index for the Los Angeles-Riverside-Orange County area, All Urban Consumers category.";
const string csv = "CUURDEMO,cpi,Consumer Price Index,U.S. Department of Labor,Los Angeles-Riverside-Orange County,All Urban Consumers,monthly\n";
var root = Directory.CreateTempSubdirectory("index-control-");
try
{
    var series = Path.Combine(root.FullName,"catalog.csv");
    var periods = Path.Combine(root.FullName,"periods.csv");
    void CatalogText(string value) => File.WriteAllText(series,header + value);
    CatalogText(csv + csv);
    Reject(()=>IndexCatalog.Load(series,null),"duplicate series");
    CatalogText(csv.Replace("Los Angeles-Riverside-Orange County","Los Angeles, Riverside, Orange County"));
    Reject(()=>IndexCatalog.Load(series,null),"unquoted comma");
    CatalogText(csv.Replace("Los Angeles-Riverside-Orange County","\"Los Angeles, Riverside, Orange County\""));
    Check(IndexCatalog.Load(series,null).Series.Single().Geography=="Los Angeles, Riverside, Orange County","Quoted CSV");
    CatalogText(csv);
    File.WriteAllText(periods,"series_id,year,period\nCUURDEMO,2024,M12\nCUURDEMO,2024,M12\n");
    Reject(()=>IndexCatalog.Load(series,periods),"duplicate period key");
    File.WriteAllText(periods,"series_id,year,period\nCUURDEMO,2024,M11\n");
    var sparse = IndexCatalog.Load(series,periods);
    var catalog = IndexCatalog.Load(series,null);
    var store = new HistoryStore(Path.Combine(root.FullName,"private"));
    Environment.SetEnvironmentVariable("MELLOROOS_INDEX_CATALOG_PATH",series);
    Environment.SetEnvironmentVariable("MELLOROOS_INDEX_PERIODS_PATH",null);
    var pin = IndexRefinement.PinCatalog(store)!;
    CatalogText(csv.Replace("CUURDEMO","OTHER"));
    Check(IndexRefinement.PinCatalog(store)!=pin &&
        store.Read<IndexCatalog>(pin).Series[0].SeriesId=="CUURDEMO","Snapshot must retain the original catalog");
    Console.WriteLine("PASS catalog quoting, duplicate detection, coverage validation and immutable versions");

    const string clause = "Each July 1 the Maximum Special Tax increases by the greater of the December CPI change or 2%, capped at 6%, commencing July 1, 2015.";
    var original = await Baseline(10, "MADEUP");
    var reading = Cpi(definition,"December CPI");
    var proposal = Rule(clause,reading,13) with {
        EscalationRateMin="0.02", EscalationRateMax="0.06", EscalationStartDate="2015-07-01",
        Evidence=[Cite("escalation_type_id",clause),Cite("escalation_rate_min","greater of the December CPI change or 2%"),
            Cite("escalation_rate_max","capped at 6%"),Cite("escalation_start_date","commencing July 1, 2015")]
    };
    var source = $"<<<PAGE 1>>>\n{clause}\n{definition}";
    var trial = await Refine(original,source,catalog,proposal);
    Check(Decision(trial)=="governing_index",Audit(trial).ToString());
    Check(Value(original,"escalation_series_id")=="MADEUP","Parent mutated");
    Check(Value(trial,"escalation_type_id")=="13" && Value(trial,"escalation_rate_min")=="0.02" &&
        Value(trial,"escalation_rate_max")=="0.06","Formula");
    Check(Value(trial,"escalation_series_id")=="CUURDEMO" && Value(trial,"escalation_index_period")=="M12" &&
        Value(trial,"escalation_index_year")==null && Value(trial,"escalation_start_date")=="2015-07-01","Timing and unique series");
    Check(!trial.InsertsSql.Contains("index_refinement") && trial.InsertsSql.Contains("CUURDEMO") &&
        trial.OcrPages.Single()==3 && trial.QuoteMismatchCount==0,"Evidence and SQL");
    Check(JsonElement.DeepEquals(trial.SqlRows.GetProperty("cfd_rates"),original.SqlRows.GetProperty("cfd_rates")),"Rate preservation");
    Check(trial.RawReview.GetProperty("review_context").GetProperty("index_refinement").GetProperty("schedules")[0]
        .GetProperty("after").GetProperty("escalation_type_id").GetInt32()==13,"Retained audit");
    Console.WriteLine("PASS unique assignment, actual exporter, Schedule fields, separate supporting evidence and Rates");

    var ambiguous = catalog with {Series = [catalog.Series[0],catalog.Series[0] with { SeriesId="SECOND" }]};
    foreach (var (trialCatalog, observed) in new (IndexCatalog?,IndexObservation)[] {
        (null, reading), (sparse, reading), (ambiguous, reading),
        (catalog, reading with {CandidateSeriesIds=["MADEUP"]}),
        (catalog, reading with {Geography="Los Angeles-Long Beach-Anaheim"}),
        (catalog with {Series=[catalog.Series[0] with {Geography="Los Angeles"}]},
            reading with {Geography="Los Angeles"}),
        (catalog with {Series=[catalog.Series[0] with {SeriesId="CUUSS49ESA0", Frequency="semiannual"}]},
            reading with {CandidateSeriesIds=["CUUSS49ESA0"]})
    })
    {
        var mismatch = await Refine(original,source,trialCatalog,proposal with {Indices=[observed]});
        Check(Value(mismatch,"escalation_series_id")==null && Value(mismatch,"escalation_index_period")=="M12",
            "Never sacrifice December for an unsupported or incompatible series");
        Check(Audit(mismatch).GetProperty("notes").GetArrayLength()>0,"Expose mismatch");
    }
    Console.WriteLine("PASS missing, invented, renamed, conflicting, incompatible and ambiguous series keep December");

    var wrong = await Refine(original,source,catalog,proposal with {EscalationTypeId=12});
    Check(Decision(wrong)=="unresolved" && Value(wrong,"escalation_type_id")=="10","Do not drop a floor");
    wrong = await Refine(original,source,catalog,proposal with {Evidence=[Cite("escalation_type_id",clause,2)]});
    Check(Decision(wrong)=="unresolved","Quote belongs to another page");
    wrong = await Refine(original,source,catalog,proposal with {
        EscalationStartDate="2014-07-01", EscalationRateMax="0.07", Indices=[reading with {ReferenceYear=2015,Period="M07"}]
    });
    Check(Value(wrong,"escalation_start_date")==null && Value(wrong,"escalation_rate_max")==null &&
        Value(wrong,"escalation_index_year")==null && Value(wrong,"escalation_index_period")=="M12","Unsupported values withheld");
    var wrapped = await Refine(original,source.Replace("December CPI","December\n CPI"),sparse,proposal with {
        Indices=[reading with {Period="M11"}]
    });
    Check(Value(wrapped,"escalation_series_id")==null && Value(wrapped,"escalation_index_period")=="M12" &&
        wrapped.QuoteMismatchCount==0,"Original line breaks and cited month survive normalization");
    var reversed = await Refine(original,source,catalog,proposal with {
        EscalationRateMin="0.06", EscalationRateMax="0.02",
        Evidence=[Cite("escalation_type_id",clause),Cite("escalation_rate_max","2%"),Cite("escalation_rate_min","6%")]
    });
    Check(Value(reversed,"escalation_rate_min")==null && Value(reversed,"escalation_rate_max")==null,
        "Reversed bounds cannot become a proposal");
    Console.WriteLine("PASS role, page, percentage, year, adjustment date and observation checks");

    const string latest = "The maximum tax increases each year using the latest available CPI.";
    var validBlank = await Refine(original,$"<<<PAGE 1>>>\n{latest} {definition}",catalog,
        Rule(latest,Cpi(definition,"latest available CPI","M11")));
    Check(Value(validBlank,"escalation_index_period")==null &&
        !validBlank.ReviewContext.GetProperty("issues").ToString().Contains("index_period_review"),
        "Latest available is a rule, not an unsupported month");
    const string two = "The maximum tax increases by the average of the December CPI and the June ENR Building Cost Index changes.";
    var enr = new IndexObservation("enr_bci","Building Cost Index","ENR",null,null,null,"M06",null,null,null,null,null,
        [Cite("definition","ENR Building Cost Index"),Cite("period","June ENR Building Cost Index")],[]);
    var pair = Rule(two,reading,40) with {Indices=[reading,enr]};
    var combined = await Refine(original,$"<<<PAGE 1>>>\n{two} {definition}",catalog,pair);
    Check(Value(combined,"escalation_type_id")=="40" && Value(combined,"escalation_series_id")==null &&
        Value(combined,"escalation_index_period")==null,"Two unequal observations stay separate");
    Check(!combined.ReviewContext.GetProperty("issues").ToString().Contains("index_period_review"),"No single month is required");
    var sameMonth = two.Replace("June","December");
    var samePeriod = pair with {
        Indices=[reading,enr with { Period="M12", Evidence=[Cite("definition","ENR Building Cost Index"),
            Cite("period","December ENR Building Cost Index")] }],
        Evidence=[Cite("escalation_type_id",sameMonth)]
    };
    combined = await Refine(original,$"<<<PAGE 1>>>\n{sameMonth} {definition}",catalog,samePeriod);
    Check(Value(combined,"escalation_index_period")=="M12" && Value(combined,"escalation_series_id")==null,
        "Two indices may share a period but never a single ID");
    Console.WriteLine("PASS latest-available and two-series blanks remain justified");

    const string construction = "ENR Construction Cost Index";
    var constructionIndex = enr with { Family="enr_cci", Name="Construction Cost Index",
        Evidence=[Cite("definition",construction), Cite("period","June ENR Construction Cost Index")] };
    foreach (var (kind,formula) in new[] {
        (30,"the June ENR Construction Cost Index"),
        (31,"the greater of the June ENR Construction Cost Index or 2%"),
        (32,"the lesser of the June ENR Construction Cost Index or 4%"),
        (33,"the June ENR Construction Cost Index subject to a 2% floor and 4% cap")
    })
    {
        var clauseText=$"The maximum tax increases by {formula}.";
        var candidate=Rule(clauseText,constructionIndex,kind);
        Check(IndexEvidence.MethodProblem(candidate)==null, $"ENR method {kind}");
        Check(IndexEvidence.MethodProblem(candidate with {Indices=[enr]})!=null,"ENR Building is not Construction");
        Check(IndexEvidence.MethodProblem(candidate with {EscalationTypeId=kind-20})!=null,
            "ENR Construction uses its dedicated codes");
    }
    Check(IndexEvidence.MethodProblem(Rule("Increase the maximum by CPI.",reading,19))!=null,"Missing detail cannot justify type 19");
    Check(IndexEvidence.MethodProblem(Rule("Increase the maximum by the product of CPI and a factor.",reading,19))==null,
        "Explicit custom formula");
    Console.WriteLine("PASS ENR 30–33, Building versus Construction and custom formula boundaries");

    const string areaOne = "For Area A, increase the maximum annually by the December CPI.";
    const string areaTwo = "For Area B, increase the maximum annually by the December CPI plus 2%.";
    var split = await Baseline(10,null,null,"Area A","Area B");
    var one = Rule(areaOne,reading);
    var second = Rule(areaTwo,reading,14) with { ScheduleKey="S2", EscalationRate="0.02",
        Evidence=[Cite("escalation_type_id",areaTwo),Cite("escalation_rate","plus 2%")] };
    var areas = $"<<<PAGE 1>>>\n{areaOne}\n{areaTwo}\n{definition}";
    var result = await Refine(split,areas,catalog,second,one);
    Check(Value(result,"escalation_type_id")=="10" && Value(result,"escalation_type_id",1)=="14" &&
        Value(result,"escalation_rate",1)=="0.02" && Value(result,"escalation_rate_min",1)==null,
        "Order-independent Schedule assignment and spread");
    result = await Refine(split,areas,catalog,second with {ScheduleKey="S1"},one with {ScheduleKey="S2"});
    Check(Decision(result)=="unresolved" && Decision(result,1)=="unresolved","Wrong Area");
    Console.WriteLine("PASS multiple Schedules, reorder, spread and wrong-Area abstention");

    if (args.Contains("--pdf-controls"))
        await PdfControls(catalog);
}
finally { root.Delete(true); }

static async Task PdfControls(IndexCatalog catalog)
{
    string Page(string name,int n)
    {
        using var process = Process.Start(new ProcessStartInfo("pdftotext") {
            ArgumentList={"-layout","-f",n.ToString(),"-l",n.ToString(),Path.Combine("Reference-Docs",name),"-"},
            RedirectStandardOutput=true,UseShellExecute=false
        })!;
        var body=process.StandardOutput.ReadToEnd();
        process.WaitForExit();
        Check(process.ExitCode==0,"pdftotext failed");
        return string.Join(" ",body.Split((char[]?)null,StringSplitOptions.RemoveEmptyEntries));
    }
    string Passage(string page,string start,string end)
    {
        var from=page.IndexOf(start,StringComparison.Ordinal);
        Check(from>=0,"Missing source opening");
        var to=page.IndexOf(end,from,StringComparison.Ordinal);
        Check(to>=0,"Missing source closing");
        return page[from..(to+end.Length)];
    }
    const string casitas="Casitas Municipal Water District, CFD 2013-1, RMA (1).pdf";
    var fixedClause=Passage(Page(casitas,6),"The Fiscal Year 2013-14 Maximum Special Tax","the previous Fiscal Year.");
    var costs=Page(casitas,7);
    var prepayment=Passage(costs,"“CFD Public Facilities Costs”","Section D herein.");
    var definition=Passage(costs,"“Construction Inflation Index”","in the calendar year which ends in the previous Fiscal Year.");
    var component=new IndexObservation("enr_bci","Building Cost Index",null,null,null,null,"M12",null,null,null,null,null,
        [Cite("definition",definition,7),Cite("period","as of the month of December",7)],[]);
    var falsePositive=Rule(prepayment,component) with {Evidence=[Cite("escalation_type_id",prepayment,7)]};
    var result=await Refine(await Baseline(1),$"<<<PAGE 6>>>\n{fixedClause}\n<<<PAGE 7>>>\n{costs}",catalog,falsePositive);
    Check(Decision(result)=="unresolved" && Value(result,"escalation_type_id")=="1" &&
        Value(result,"escalation_rate")=="0.02" && Value(result,"escalation_series_id")==null,"Prepayment-only ENR");
    var original=Page("71E442A71EADF072.pdf",3);
    var clause=Passage(original,"The Maximum Tax Rate will increase","commencing July 1, 2015.");
    var reading=Cpi(clause,"as of July","M07") with {Evidence=[Cite("definition",clause,3),Cite("period","as of July",3)]};
    var floor=Rule(clause,reading,11) with {EscalationRateMin="0.04",EscalationStartDate="2015-07-01",
        Evidence=[Cite("escalation_type_id",clause,3),Cite("escalation_rate_min","or 4.00%",3),
            Cite("escalation_start_date","commencing July 1, 2015",3)]};
    result=await Refine(await Baseline(),$"<<<PAGE 3>>>\n{original}",catalog,floor);
    Check(Value(result,"escalation_type_id")=="11" && Value(result,"escalation_rate_min")=="0.04" &&
        Value(result,"escalation_index_period")=="M07" && Value(result,"escalation_index_year")==null &&
        Value(result,"escalation_start_date")=="2015-07-01","July observation in local notice example");
    Console.WriteLine("PASS local PDF controls · prepayment-only ENR and prior July CPI-U with a 4% floor");
}
