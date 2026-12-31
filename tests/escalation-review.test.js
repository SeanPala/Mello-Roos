const test = require('node:test');
const assert = require('node:assert/strict');
const { summarize, snapshot } = require('../web/wwwroot/escalation-review.js');

let nextPdf = 0;
function entry(decision) {
  return { prediction: { supported: true, hash:'pdf-'+nextPdf++, model:'A' }, history: [{ decision }] };
}

test('batch threshold uses independent manual decisions only', () => {
  const entries = Array.from({length: 34}, () => entry('Correct'));
  entries.push(entry('Batch approved'), entry('Unsure'), entry('Unchecked'));
  assert.equal(summarize(entries).eligible, false);
  entries.push(entry('Correct'));
  const score = summarize(entries);
  assert.equal(score.checked, 35);
  assert.equal(score.pending.length, 1);
  assert.equal(score.eligible, true);
  entries[0].history.push({decision:'Incorrect'});
  assert.equal(summarize(entries).eligible, false);
  assert.equal(summarize(entries).checked, 35);
  assert.equal(summarize([]).bounds, null);
});

test('earlier saves preserve unknowns and cannot enter a batch', () => {
  const schedules = [{schedule_key:'s', escalation_type_id:0, rate_type_id:3, cfd_area:'Area A'},
    {schedule_key:'t', escalation_type_id:null, rate_type_id:1, cfd_area:'AREA A'}];
  const p = snapshot({sqlRows:{cfd_schedules:schedules,cfd_rates:[{class_id:null}]},
    rawReview:{cfd_schedules:schedules}, reviewContext:{evidence:[]}, manifest:{}});
  assert.equal(p.supported, false);
  assert.equal(p.areas, '1');
  assert.equal(p.classes, 'Unknown');
  assert.equal(p.method, 'Unresolved');
  assert.deepEqual(p.purpose, ['Facilities','Maintenance']);
});

test('four Single Family bands count as four classes even with another occurrence and an unclassified row', () => {
  const schedules = [{schedule_key:'s', rate_type_id:1}];
  const rates = ['1', '2', '3', '4', '1', null].map(class_id => ({
    cfd_schedule_id:-1, class_id, class_name:class_id ? 'Single Family' : null
  }));
  const prediction = snapshot({sqlRows:{cfd_schedules:schedules,cfd_rates:rates},
    rawReview:{cfd_schedules:schedules}, reviewContext:{evidence:[]}, manifest:{}});
  assert.equal(prediction.classes, '4');
});

test('one no-escalation group keeps evidence but limits approval to explicit rules', () => {
  const schedules = [{schedule_key:'s', escalation_type_id:0, rate_type_id:1}];
  function predict(basis) {
    return snapshot({sqlRows:{cfd_schedules:schedules,cfd_rates:[]}, rawReview:{cfd_schedules:schedules},
      sourceHash:'hash', extractionModel:'model',
      manifest:{escalation_profile:{type_id:0, status:'single', supported:true}},
      reviewContext:{evidence:[], schedule_facts:[{schedule_key:'s', no_escalation_basis:basis,
        no_escalation_reason:'Assignment applies each year.'}]}});
  }
  const inferred = predict('inferred'), explicit = predict('explicit');
  assert.equal(inferred.method, 'No escalation');
  assert.equal(inferred.method, explicit.method);
  assert.equal(inferred.supported, true);
  assert.equal(inferred.rules[0].justification, 'Assignment applies each year.');
  const group = summarize([...Array.from({length:35}, () => entry('Correct')),
    {prediction:inferred}, {prediction:explicit}]);
  assert.equal(group.pending.length, 2);
  assert.deepEqual(group.targets, [{prediction:explicit}]);
});

test('index observation periods distinguish otherwise identical schedules in earlier saves', () => {
  const schedules = ['M06', 'M12'].map((period, i) => ({
    schedule_key: String(i), escalation_type_id: 10, escalation_index_period: period
  }));
  const result = snapshot({sqlRows:{cfd_schedules:schedules,cfd_rates:[]},
    rawReview:{cfd_schedules:schedules}, reviewContext:{evidence:[]}, manifest:{}});
  assert.equal(result.method, 'Mixed');
});

const { defaultRules, evaluateRule, reviewStatus, verdict } = require('../web/wwwroot/escalation-review.js');

function extraction(method, decision = 'Unchecked') {
  return {prediction:{method, purpose:['Facilities','Services'], hash:'pdf', model:'A', supported:false},
    history:[{decision}]};
}

test('fixed percentage review is optional independently of the page check and batch verdict', () => {
  const fixed = extraction('Fixed percentage');
  const group = [fixed, extraction('Index'), extraction('Mixed'), extraction('Unresolved'),
    {...fixed, duplicate:true}, {...fixed, edited:true}, {...fixed, data:{validationError:'draft'}},
    {...fixed, prediction:{...fixed.prediction, hash:null}}, extraction('Fixed percentage','Unsure')];
  const [rule] = defaultRules();
  const result = evaluateRule(group, rule);
  assert.deepEqual(result.targets, [fixed]);
  assert.equal(result.checked, 0);
  assert.equal(verdict(fixed), 'Unchecked');
  assert.equal(reviewStatus(fixed, rule), 'Review optional');
  assert.equal(reviewStatus(fixed, null), 'Review required');
  assert.equal(summarize([fixed]).eligible, false);
});

test('saved filters and lower bound control optional review as new checks arrive', () => {
  const rule = {filters:{method:['Index','Fixed amount'], purpose:['Services'], model:['A']}, minimum:90};
  const group = Array.from({length:34}, (_,i) => {
    const e = extraction('Index','Correct');
    e.prediction.hash = 'checked-' + i;
    return e;
  });
  const pending = extraction('Fixed amount');
  group.push(pending, {...pending, prediction:{...pending.prediction,model:'B'}},
    {...pending, prediction:{...pending.prediction,purpose:['Maintenance']}},
    extraction('Index','Batch approved'), extraction('Index','Unsure'),
    {...extraction('Index','Correct'),duplicate:true});
  assert.equal(evaluateRule(group,rule).active,false);
  group.push(extraction('Index','Correct'));
  const result = evaluateRule(group,rule);
  assert.equal(result.checked,35);
  assert.deepEqual(result.targets,[pending]);
  group.push(extraction('Index','Incorrect'));
  assert.deepEqual(evaluateRule(group,rule).targets,[]);
  assert.equal(reviewStatus(group.at(-1),null),'Needs attention');
  assert.equal(reviewStatus(group[0],null),'Reviewed');
  assert.equal(verdict(pending),'Unchecked');
  assert.deepEqual(evaluateRule(group,{filters:{},minimum:null}).targets,[]);
});

test('allocation coverage filters independently of escalation and excludes unassessed saves', () => {
  const {values} = require('../web/wwwroot/escalation-review.js');
  const schedules = [{schedule_key:'S1', escalation_type_id:1}];
  const entries = ['all','some','none',null].map(allocation_scope => ({prediction:snapshot({
    sqlRows:{cfd_schedules:schedules,cfd_rates:[]}, rawReview:{cfd_schedules:schedules},
    sourceHash:'fixture', extractionModel:'A', reviewContext:{evidence:[]}, manifest:{allocation_scope}
  })}));
  assert.deepEqual(entries.map(e => values(e,'allocation')), [['Required throughout'],['Mixed'],['Not required'],[]]);
  assert.deepEqual(values({prediction:{}},'allocation'), []);
  assert.ok(entries.every(e => e.prediction.method === 'Fixed percentage'));
  const rule = {filters:{allocation:['Mixed','Not required']}, minimum:null};
  assert.deepEqual(evaluateRule(entries,rule).targets, entries.slice(1,3));
});

const {methodGroup, methodLabel, filterValues, restoreRule, values} = require('../web/wwwroot/escalation-review.js');
function predictedMethods(ids, status = 'single', exception = null) {
  const schedules = ids.map((id,i) => ({schedule_key:String(i), escalation_type_id:id}));
  return {prediction:snapshot({sqlRows:{cfd_schedules:schedules,cfd_rates:[]},
    rawReview:{cfd_schedules:schedules}, sourceHash:'pdf', extractionModel:'test',
    reviewContext:{evidence:[],schedule_facts:exception ? [{schedule_key:'0',escalation_exception:exception}] : []},
    manifest:{escalation_profile:{status,type_id:ids[0],supported:false}}})};
}

test('all index subtypes share a filter and accuracy group with individual audit details', () => {
  const ids = [10,11,12,13,14,19,30,31,32,33,40];
  const entries = ids.map(id => predictedMethods([id]));
  assert.equal(new Set(entries.map(e => e.prediction.rules[0].name)).size, ids.length);
  for (const e of [...entries, predictedMethods(ids,'mixed')]) {
    assert.deepEqual(values(e,'method'), ['Index']);
    assert.equal(methodGroup(e.prediction), 'Index');
  }
  const rule = {filters:{method:['Index']},minimum:null};
  assert.equal(evaluateRule(entries, restoreRule(rule)).count, 1);
  assert.equal(evaluateRule(entries, restoreRule({...rule,groupedMethods:true})).count, ids.length);
});

test('discretionary and index schedules remain findable without treating them as fixed', () => {
  const capped = predictedMethods([12],'discretionary','discretionary');
  assert.deepEqual(values(capped,'method'), ['Discretionary','Index']);
  assert.equal(capped.prediction.rules[0].indexType, 'Index with cap');
  const mixed = predictedMethods([null,1,33],'mixed','discretionary');
  assert.deepEqual(values(mixed,'method'), ['Mixed','Index','Discretionary']);
  assert.equal(evaluateRule([mixed,capped],defaultRules()[0]).count,0);
  for (const [key,name] of [['staged','Staged'],['discretionary','Discretionary']]) {
    assert.deepEqual(values(predictedMethods([null],key,key),'method'),[name]);
  }
  assert.deepEqual([0,1,5].map(id => values(predictedMethods([id]),'method')[0]),
    ['No escalation','Fixed percentage','Fixed amount']);
});

test('independent class rules count once as Mixed and retain the index filter', () => {
  const e = predictedMethods([1,1,10], 'mixed');
  assert.deepEqual(values(e,'method'), ['Mixed','Index']);
  assert.equal(evaluateRule([e], defaultRules()[0]).count, 0);
  const legacy = extraction('Class-specific');
  assert.deepEqual(values(legacy,'method'), ['Unresolved']);
  assert.deepEqual(evaluateRule([legacy], {filters:{purpose:['Services']},minimum:null}).targets, []);
});

test('Bickford Ranch, CMFA CFD 2021-9 IA 1 (Debt ID 210011) keeps its Mixed review routing', () => {
  // Page 12, §D.1–2. The Services increase changes from 2% to 4% in the Transition Year.
  const schedules = [
    {schedule_key:'S1', rate_type_id:1, escalation_type_id:1, escalation_rate:0.02, escalation_start_date:'2023-07-01'},
    {schedule_key:'S2', rate_type_id:2, escalation_type_id:null}
  ];
  const prediction = snapshot({
    sourceHash:'bickford', extractionModel:'test', manifest:{escalation_profile:{status:'mixed'}},
    sqlRows:{cfd_schedules:schedules, cfd_rates:[]}, rawReview:{cfd_schedules:schedules},
    reviewContext:{evidence:[], schedule_facts:[{schedule_key:'S2', escalation_exception:'staged'}]}
  });
  const e = {prediction};
  assert.deepEqual(filterValues(e,'method'), ['Mixed']);
  assert.deepEqual(filterValues(e,'method',true), ['Mixed','Fixed percentage','Staged']);
  assert.equal(methodLabel(prediction), 'Mixed · Fixed percentage + Staged');
  assert.deepEqual(filterValues(e,'purpose',true), ['Facilities','Services']);
  assert.deepEqual(filterValues(e,'method',false), ['Mixed']);
  const fixed = extraction('Fixed percentage');
  assert.deepEqual(evaluateRule([e,fixed], defaultRules()[0]).targets, [fixed]);
  assert.deepEqual(evaluateRule([e], {filters:{method:['Staged']},minimum:null}).targets, []);
});

test('Mixed methods are ordered and deduplicated without changing saved Index or Discretionary rules', () => {
  const e = predictedMethods([12,1,1,33,10], 'mixed', 'discretionary');
  assert.deepEqual(filterValues(e,'method'), ['Mixed']);
  assert.deepEqual(filterValues(e,'method',true), ['Mixed','Fixed percentage','Discretionary','Index']);
  assert.equal(methodLabel(e.prediction), 'Mixed · Fixed percentage + Discretionary + Index');
  for (const method of ['Index','Discretionary']) {
    const rule = {filters:{method:[method]},groupedMethods:true,minimum:null};
    assert.deepEqual(evaluateRule([e],rule).targets, [e]);
  }
  const rates = predictedMethods([1,1], 'mixed');
  assert.deepEqual(filterValues(rates,'method',true), ['Mixed','Fixed percentage']);
  assert.equal(methodLabel(rates.prediction), 'Mixed · Fixed percentage');
});

test('non-Mixed groups stay exclusive and older predictions need no schedule details', () => {
  for (const [e,expected] of [
    [predictedMethods([10,33], 'mixed'), 'Index'],
    [predictedMethods([12], 'discretionary', 'discretionary'), 'Discretionary'],
    [predictedMethods([null], 'staged', 'staged'), 'Staged'],
    [extraction('Class-specific'), 'Unresolved'],
    [extraction('Mixed'), 'Mixed']
  ]) {
    assert.deepEqual(filterValues(e,'method'), [expected]);
    assert.deepEqual(filterValues(e,'method',true), [expected]);
    assert.equal(methodLabel(e.prediction), expected);
  }
});

test('edited queues use the latest verdict but approvals use the inspected original only', () => {
  const checked = Array.from({length:34}, () => entry('Correct'));
  const edited = {...entry('Incorrect'),edited:true,originalHistory:[{decision:'Correct'}]};
  const corrected = {...entry('Correct'),edited:true,originalHistory:[]};
  const target = entry('Unchecked');
  const group = [...checked,edited,corrected,target];
  assert.equal(reviewStatus(edited,null),'Needs attention');
  assert.equal(reviewStatus(corrected,null),'Reviewed');
  const score = summarize(group);
  assert.equal(score.correct,35);
  assert.equal(score.checked,35);
  assert.equal(score.eligible,true);
  assert.deepEqual(score.sample,[...checked,edited]);
  assert.deepEqual(score.targets,[target]);
  edited.originalHistory.push({decision:'Unchecked'});
  assert.equal(summarize(group).eligible,false);
  assert.equal(summarize(group).checked,34);
});

test('missing inputs, repeated PDFs, repairs and imports stay visible without supplying accuracy evidence', () => {
  const { sampleable } = require('../web/wwwroot/escalation-review.js');
  const unknowns = [
    {...entry('Correct'),prediction:{hash:null,model:'A'}},
    {...entry('Correct'),prediction:{hash:'unknown',model:'Earlier save'}},
    {...entry('Correct'),duplicate:true},
    {...entry('Correct'),edited:true,originalDraft:{}},
    {...entry('Correct'),run:{versions:[{kind:'Original draft'}]}},
    {...entry('Correct'),run:{versions:[{kind:'Configured fallback'}]}},
    {...entry('Correct'),run:{import:'browser',versions:[{kind:'Earliest saved review'}]}}
  ];
  assert.equal(summarize(unknowns).checked,0);
  for (const item of unknowns) item.history = [];
  assert.equal(summarize(unknowns).pending.length,unknowns.length);
  assert.deepEqual(summarize(unknowns).targets,[]);
  assert.equal(unknowns.some(sampleable),false);
  assert.equal(sampleable(entry('Unchecked')),true);
});
