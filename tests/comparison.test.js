const test = require('node:test');
const assert = require('node:assert/strict');
const c = require('../web/wwwroot/comparison.js');

const answer=(...statuses)=>({status:'complete',estimate:{score:50,supportedWeight:5,
  assessedWeight:10,materialConcerns:1,facts:statuses.map((status,i)=>({key:'k'+i,
    feature:i?'Escalation':'Amount',status,field:i?'escalation_rate':'max_tax_rate',actual:String(i)}))}});

test('a new regression remains visible alongside a fix and can be filtered by feature',()=>{
  const left=answer('different','supported'),right=answer('supported','missing');
  assert.equal(c.classify(left,right),'Regressed');
  assert.equal(c.classify(left,right,'Amount'),'Improved');
  assert.equal(c.classify(left,right,'Escalation'),'Regressed');
  assert.equal(c.classify(left,left),'Unchanged');
  assert.equal(c.classify(left,{...right,status:'draft'}),'Failed');
  assert.equal(c.classify(left,{...right,status:'partial'}),'Uncertain');
  right.estimate.score=null;
  assert.equal(c.classify(left,right),'Uncertain');
});
test('unsupported additions are never aligned by ordinal or treated as agreements',()=>{
  const a=answer('supported','additional'),b=answer('supported','additional');
  assert.equal(c.pairedFacts(a,b).length,3);
  assert.equal(c.classify(a,b),'Uncertain');
  assert.equal(c.classify(a,answer('supported')),'Improved');
});
test('weighted batch score, coverage gaps and unpriced calls remain distinct',()=>{
  const a=answer('supported'),b=answer('supported');
  b.estimate.assessedWeight=5;
  assert.deepEqual(c.aggregate([a,b]),{covered:2,score:66.7,cost:null,durationMs:null,concerns:2});
  assert.equal(c.aggregate([a,b,{status:'failed'}]).score,null);
  assert.equal(c.aggregate([a,b,{status:'failed'}]).covered,2);
});
test('random and targeted checks are independent and repeated checks add no votes',()=>{
  const a={mode:'targeted',target:{document:1,column:2,fact:1},verdict:'Incorrect',seconds:9};
  const checks=[a,{...a,verdict:'Correct'},{...a,mode:'random',verdict:'Unsure'}];
  assert.deepEqual(c.humanStats(checks,'targeted'),{correct:0,checked:1,unsure:0,seconds:18});
  assert.deepEqual(c.humanStats(checks,'random'),{correct:0,checked:0,unsure:1,seconds:9});
});
test('county selection handles nested and unbound files',()=>{
  assert.equal(c.county({relativePath:'office/CA/San Diego County/Docs/district/RMA.pdf'}),'San Diego');
  assert.equal(c.county({relativePath:'Riverside/Docs/RMA.pdf'}),'Riverside');
  assert.equal(c.county({}),'Unassigned');
});
test('findings group a missing assignment and can show one decision per affected Rate',()=>{
  const facts=[
    {finding:'A',affected:['R1','R2'],status:'different'},
    {finding:'B',affected:[],status:'missing'},
    {finding:'B',affected:[],status:'missing'},
    {finding:'C',affected:['R3'],status:'supported'}
  ];
  assert.deepEqual(c.findings(facts).map(g=>g.facts.length),[1,2]);
  assert.deepEqual(c.findings(facts,true).map(g=>g.rates),[['R1'],['R2'],[]]);
});

const documentFixture=(id='r')=>({id,head:'v',revision:'v',input:{name:id+'.pdf'},
  review:{cfd_schedules:[
    {schedule_key:'S1',escalation_type_id:1,escalation_rate:'0.02'},
    {schedule_key:'S2',escalation_type_id:12,escalation_rate_max:'0.04'}],
    cfd_rates:[{schedule_key:'S1',rate_key:'R1',max_tax_rate:'1700'},
      {schedule_key:'S1',rate_key:'R2',max_tax_rate:'1410'},
      {schedule_key:'S2',rate_key:'R3',max_tax_rate:'1300'}],
    review_context:{evidence:[{record_key:'S1',field_name:'escalation_type_id',page:3,
      quote:'Increase 2% unless undeveloped, capped at $120.'}]}}});
test('overlapping exceptions count a member once without promoting missing evidence',()=>{
  const entries=[documentFixture(),documentFixture('other')];
  const list=c.members(entries,'schedule','similar');
  assert.equal(list.length,4);
  assert(list[0].groups.includes('Undeveloped land'));
  assert(list[0].groups.includes('Cap'));
  assert(list[0].groups.includes('Fixed percentage'));
  assert(list[1].unverified);
  assert(list[1].groups.includes('Missing evidence'));
  assert.deepEqual(c.trendCounts([...list,list[0]]),{documents:2,schedules:4,rates:6});
  assert.deepEqual(c.trendCounts(c.members(entries,'rate','exact')),{documents:2,schedules:4,rates:6});
});
test('membership edits retain source values and apply only to the matching Rate',()=>{
  const doc=documentFixture();
  doc.actions=[{target:{schedule:'S1',rate:'R1'},action:'move',group:'Special cases'}];
  const list=c.members([doc],'rate','similar');
  assert.deepEqual(list[0].groups,['Special cases']);
  assert(list[1].groups.includes('Fixed percentage'));
  assert.equal(doc.review.cfd_schedules[0].escalation_rate,'0.02');
});
test('bulk Schedule preview deduplicates overlapping Rate selections and preserves original',()=>{
  const doc=documentFixture();
  const list=c.members([doc],'rate','exact').slice(0,2);
  const plan=c.planChanges([...list,list[0]],'escalation_rate','0.03');
  assert.equal(plan.changes.length,1);
  assert.deepEqual(plan.changes[0].affected,['R1','R2']);
  const pending=c.applyChanges(plan.changes);
  assert.equal(pending.length,1);
  assert.equal(doc.review.cfd_schedules[0].escalation_rate,'0.02');
  assert.deepEqual(c.diffRows(doc.review,pending[0].review),[{id:'S1',field:'escalation_rate',before:'0.02',after:'0.03'}]);
});
test('per-Rate preview only changes that Rate, and stale review gets skipped',()=>{
  const doc=documentFixture(),stale={...documentFixture('stale'),head:'newer'};
  const list=c.members([doc,stale],'rate','similar');
  const plan=c.planChanges([list[1],list[3]],'max_tax_rate','1600');
  assert.deepEqual(plan.changes[0].affected,['R2']);
  assert.equal(plan.skipped.length,1);
  assert.throws(()=>c.parseEdit('max_tax_rate','$1600'));
  assert.throws(()=>c.parseEdit('debt_id','55'));
  assert.equal(c.parseEdit('escalation_type_id','10'),10);
  assert.equal(c.parseEdit('escalation_rate',''),null);
});
