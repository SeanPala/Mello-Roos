const test = require('node:test');
const assert = require('node:assert/strict');
const { summarize, snapshot } = require('../web/wwwroot/escalation-review.js');

function entry(decision) {
  return { prediction: { supported: true }, history: [{ decision }] };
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
