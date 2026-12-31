// Real workflow scheduler, exporter and evidence scorer. Only PDF and model
// processes are substituted, inside the disposable history fixture.
const {main}=require('./history-fixture.cjs')
const assert=require('node:assert/strict')
const fs=require('node:fs')

main(async ({call,wait,input,manifest,form,file,stop,start,login})=>{
  const pdf=Buffer.from('%PDF-1.7\nConditional routing')
  const clause='Each July 1 based on December CPI.'
  const quotes=['Class A maximum tax $1,574 per unit.','Class B maximum tax $2,000 per unit.']
  fs.writeFileSync(file('pdftotext'),"#!/bin/sh\necho '"+quotes.join(' ')+' '+clause+' sample'.repeat(80)+"'\n")
  const citation=(field_name,quote)=>({page:1,field_name,quote})
  const rates=quotes.map((quote,i)=>({class_name:'AB'[i],max_tax_rate:i?'2000':'1514',
    max_tax_unit:'per unit',facts:{},pattern:{},backup_tax_flag:false,evidence:[citation('max_tax_rate',quote)]}))
  fs.writeFileSync(file('model.json'),JSON.stringify({schedules:[{rate_type_id:1,cfd_area:'districtwide',
    backup_tax_flag:false,escalation_type_id:10,escalation_index_period:'M12',facts:{},rates,
    evidence:[citation('escalation_index_period','December CPI'),citation('escalation_type_id',clause)]}],issues:[]}))
  // Four of five facts agree with the baseline. The other reader fixes Class A.
  const fact={area:'districtwide',levy:1,page:1,importance:'critical'}
  const facts=quotes.flatMap((quote,i)=>{
    const row={...fact,kind:'rate',class_name:'AB'[i],basis:'per unit',quote}
    return [{...row,field:'max_tax_rate',value:i?'2000':'1574'},{...row,field:'max_tax_unit',value:'per unit'}]
  })
  facts.push({...fact,kind:'schedule',field:'escalation_index_period',value:'M12',quote:'December CPI'})
  const coverage=reliable=>fs.writeFileSync(file('model.inventory'),JSON.stringify({reliable,gaps:[],facts}))
  coverage(true)
  fs.writeFileSync(file('model'),`#!/usr/bin/env python3
import json, pathlib, sys
stub, operation=sys.argv[0], sys.argv[2]
answer=json.load(open(stub+".json"))
if operation!="-e":
    args=json.load(open(sys.argv[sys.argv.index("--json-args")+1][1:]))
with open(stub+".calls","a") as log:
    print("baseline" if operation=="-e" else args["model"],file=log)
if operation=="-e":
    print(json.dumps(answer))
    sys.exit()
if operation=="RunInventory":
    assert set(args)=={"model","rma_text"}
    if pathlib.Path(stub+".offline").exists(): sys.exit(2)
    answer=json.load(open(stub+".inventory"))
elif operation=="RunConfigured":
    rates=answer["schedules"][0]["rates"]
    if args["model"]=="peer":
        rates.reverse()
        for row in rates: row["max_tax_rate"]+=".00"
    else:
        rates[0]["max_tax_rate"]="1574"
elif operation=="RunTableReader":
    answer=[]
elif operation=="RunProposal":
    if args["model"]=="review" and pathlib.Path(stub+".review-offline").exists(): sys.exit(2)
    assert set(args)=={"model","instructions","rules","rma_text","candidates","task"}
    kinds=[c["kind"] for c in json.loads(args["candidates"])]
    if args["task"]=="reconciliation": assert kinds==["independent"]*3+["table"]
    else: assert len(kinds)==1 and "assessment" not in kinds
    answer={"review":answer,"reason":"Checked on page 1","changes":[]}
else: sys.exit(3)
print(json.dumps({"value":answer,"usage":{"input":10,"output":20}}))
`)
  let checked=0
  function checkCalls(...expected) {
    const calls=fs.readFileSync(file('model.calls'),'utf8').trim().split('\n')
    assert.deepEqual(calls.slice(checked).sort(),expected.sort())
    checked=calls.length
  }
  const step=(id,kind='independent',inputs=[],condition)=>({id,kind,inputs,condition,model:id})
  const baseline={id:'baseline',kind:'independent',inputs:[]}
  const below=threshold=>({kind:'scoreBelow',threshold})
  const different={kind:'disagreement'}
  const inventory=step('inventory','assessment')
  const peer=step('peer'),table=step('table','table')
  const review=threshold=>step('review','refinement',['baseline'],below(threshold))
  const agree=step('agree','reconciliation',['baseline','peer'],different)
  let draft,version
  async function save(...nodes) {
    draft=await call('/workflows/draft',{kind:'workflow',name:'Conditional steps',expected:draft?.id,
      expectedDefault:version?.id,content:{primary:'baseline',parallelBaseline:true,concurrency:3,nodes:[baseline,...nodes]}})
    return draft.id
  }
  const submit=(workflow,status=200)=>call('/batches',manifest([input(pdf)],{workflow}),status)
  const upload=id=>call('/runs/'+id+'/upload',form(pdf),202)
  const finish=async id=>{
    const run=await wait(id,['complete','partial','draft'])
    assert.equal(run.status,'complete',run.error)
    assert.equal(run.versions.length,1)
    return run
  }
  function decision(run,step,kind,expected) {
    const events=run.events.filter(e=>e.detail?.step===step)
    const choices=events.filter(e=>e.kind==='Routing decision')
    assert.equal(choices.length,1,step+' should have one durable decision')
    const detail=choices[0].detail
    assert.equal(detail.kind,kind)
    assert.equal(detail.run,expected,step+' — '+detail.reason)
    assert(detail.reason?.trim())
    const requested=events.findIndex(e=>e.kind==='Model requested')
    if(expected) assert(requested>events.indexOf(choices[0]),step+' must be authorized before the call')
    else {
      assert.equal(requested,-1)
      assert(!run.candidates.some(c=>c.step===step))
    }
    return detail
  }

  for(const nodes of [
    [review(90)],[review(90),inventory,step('other','assessment')],
    [review(-1),inventory],[review(101),inventory],[review(undefined),inventory],
    [step('reader','independent',[],below(80)),inventory],
    [step('wrong','refinement',['baseline'],different)],
    [table,{...agree,inputs:['baseline','table']}],
    [peer,{...agree,condition:{...different,threshold:50}}],
    [peer,{...agree,condition:{kind:'unknown'}}]
  ]) {
    const id=await save(...nodes)
    await call('/workflows/publish',{kind:'workflow',id},400)
    await submit('draft:'+id,400)
  }
  assert(!fs.existsSync(file('model.calls')))
  console.log('PASS  Incomplete conditions remain editable but cannot be published or run')

  const valid=await save(peer,step('corrected'),table,{...agree,inputs:['baseline','peer','table']},
    step('join','reconciliation',['baseline','peer','corrected','table'],different),
    step('exact','refinement',['baseline'],below(80)),step('child','refinement',['exact']),
    step('index','index',['corrected'],below(100)),step('higher','refinement',['baseline'],below(0)),
    review(80.1),inventory)
  version=await call('/workflows/publish',{kind:'workflow',id:valid})
  const [first]=(await submit(version.id)).runs
  await save(review(0),inventory)
  const frozen=await call('/runs/'+first.id+'/workflow')
  assert.equal(frozen.nodes.find(n=>n.id==='review').condition.threshold,80.1)
  await upload(first.id)
  const done=await finish(first.id)
  for(const [id,score,threshold,run] of [
    ['exact',80,80,false],['review',80,80.1,true],['index',100,100,false],['higher',80,0,false]
  ]) {
    const choice=decision(done,id,'scoreBelow',run)
    assert.equal(choice.score,score)
    assert.equal(choice.threshold,threshold)
  }
  decision(done,'child','upstreamSkipped',false)
  decision(done,'agree','disagreement',false)
  decision(done,'join','disagreement',true)
  checkCalls('baseline','corrected','inventory','join','peer','review','table')
  console.log('PASS  Frozen strict thresholds, distinct input scores, agreement despite row order, differing third answer and skipped descendants')

  coverage(false)
  const [uncertain]=(await submit('draft:'+await save(review(100),inventory))).runs
  await upload(uncertain.id)
  const withheld=await finish(uncertain.id)
  assert.equal(decision(withheld,'review','scoreBelow',false).score,null)
  checkCalls('baseline','inventory')
  console.log('PASS  Withheld score skips refinement without blocking the primary result')

  // The inventory appears after its dependents in storage. Retrying this
  // implicit dependency should unblock only its own branch after a restart.
  coverage(true)
  fs.writeFileSync(file('model.offline'),'')
  const [retry]=(await submit('draft:'+await save(peer,agree,review(90),
    step('followup','refinement',['review']),inventory))).runs
  await upload(retry.id)
  const failed=await wait(retry.id,['partial'])
  checkCalls('baseline','inventory','peer')
  const path='/runs/'+retry.id
  assert.deepEqual((await call(path)).retryableSteps,['inventory'])
  await stop()
  fs.unlinkSync(file('model.offline'))
  await start()
  await login('shared')
  await call(path+'/action',{action:'retry-step',step:'inventory',expectedAttempt:failed.attempt,confirmCharge:true})
  const recovered=await finish(retry.id)
  decision(recovered,'agree','disagreement',false)
  decision(recovered,'review','scoreBelow',true)
  checkCalls('inventory','review','followup')
  console.log('PASS  Inventory retry after restart runs only newly eligible steps and preserves unrelated skips')

  fs.writeFileSync(file('model.review-offline'),'')
  const workflow='draft:'+await save(review(90),inventory)
  const [interrupted]=(await submit(workflow)).runs
  const reviewPath='/runs/'+interrupted.id
  await upload(interrupted.id)
  const partial=await wait(interrupted.id,['partial'])
  assert.equal(decision(partial,'review','scoreBelow',true).score,80)
  assert.deepEqual((await call(reviewPath)).retryableSteps,['review'])
  checkCalls('baseline','inventory','review')
  fs.unlinkSync(file('model.review-offline'))
  await call(reviewPath+'/action',{action:'retry-step',step:'review',expectedAttempt:partial.attempt,confirmCharge:true})
  const retried=await finish(interrupted.id)
  assert.equal(retried.head,partial.head)
  assert(retried.candidates.find(c=>c.step==='review')?.result)
  assert.equal(decision(retried,'review','scoreBelow',true).score,80)
  checkCalls('review')
  console.log('PASS  Retrying a failed refinement reuses its original decision and preserves the primary review')

  await call(reviewPath+'/action',{action:'flag',reason:'Missing Rate table on the original reading'})
  const reuse={...input(pdf),fromRun:retried.id,reading:'original'}
  const [replay]=(await call('/batches',manifest([reuse],{workflow}))).runs
  await call('/runs/'+replay.id+'/upload',form(null),202)
  const flagged=await finish(replay.id)
  assert.equal(flagged.snapshot.id,retried.snapshot.id)
  const skipped=decision(flagged,'review','scoreBelow',false)
  assert.equal(skipped.score,null)
  assert.match(skipped.reason,/flag/i)
  const result=await call('/runs/'+replay.id+'/workflow-result')
  assert.equal(result.flag.run,retried.id)
  assert.equal(result.estimates.find(e=>e.step==='baseline').score,null)
  checkCalls('baseline','inventory')
  console.log('PASS  Reusing a flagged reading withholds both the routing score and the saved estimate')
}).catch(error=>{console.error(error);process.exitCode=1})
