// Synthetic pages, scripted model. Verify both checkpoints and the absence
// of any calls outside the explicitly requested retry branch.
const {main}=require('./history-fixture.cjs')
const assert=require('node:assert/strict')
const fs=require('node:fs')

main(async ({file,call,input,manifest,wait,form,start,stop})=>{
  fs.writeFileSync(file('model'),`#!/usr/bin/env python3
import json,sys,pathlib
stub=sys.argv[0]
task=sys.argv[2]
args=json.load(open(sys.argv[sys.argv.index("--json-args")+1][1:]))
with open(stub+".calls","a") as log:
    print(task,file=log)
assert "Internal note" not in json.dumps(args)
assert "Maximum tax 1124" in args["rma_text"]
if task=="RunSchedules":
    assert args["guidance"]=="Check class boundaries" and args["model"]=="map-reader"
    quote="Maximum tax 1124 per unit." if pathlib.Path(stub+".grounded").exists() else "Invented assertion"
    answer={"schedules":[{"levy":"Facilities","area":None,"escalation":"CPI","coverage":"All","page":1,"quote":quote}],"uncertainties":[]}
elif task=="RunRates":
    assert args["schedule_map"]["schedules"][0]["quote"]=="Maximum tax 1124 per unit."
    assert args["instructions"]=="Assign the rows" and args["model"]=="rate-reader"
    if not pathlib.Path(stub+".ready").exists(): sys.exit(2)
    answer=json.load(open(stub+".json"))
else:
    assert task=="RunProposal" and len(json.loads(args["candidates"]))==1
    answer={"review":None,"reason":"No changes","changes":[]}
print(json.dumps({"value":answer,"usage":[]}))
`,{mode:0o700})
  const before=await call('/workflows')
  const prompt=await call('/workflows/draft',{kind:'prompt',name:'Rate guidance',
    content:{prompt:{instructions:'Assign the rows',rules:'Retain the year'}}})
  const pin=await call('/workflows/publish',{kind:'prompt',id:prompt.id})
  assert.equal(pin.engine,before.engine)
  const nodes=[
    {id:'map',kind:'schedules',inputs:[],model:'map-reader',guidance:'Check class boundaries',label:'Internal note'},
    {id:'prices',kind:'rates',inputs:['map'],model:'rate-reader',prompt:pin.id},
    {id:'check',kind:'refinement',inputs:['prices']}
  ]
  let expected=null
  async function draft(steps,primary='prices') {
    const version=await call('/workflows/draft',{kind:'workflow',name:'Staged',expected,content:{nodes:steps,primary}})
    expected=version.id
    return version
  }
  for (const [steps,primary] of [[nodes,'map'],[[nodes[0],{...nodes[1],inputs:[]}]],
    [[{...nodes[0],kind:'independent',guidance:null},nodes[1]]],
    [[...nodes,{id:'merge',kind:'reconciliation',inputs:['map','prices']}]]]) {
    await draft(steps,primary)
    await call('/workflows/publish',{kind:'workflow',id:expected},400)
  }
  const saved=await draft(nodes)
  assert.notEqual(saved.engine,before.engine)
  const version=await call('/workflows/publish',{kind:'workflow',id:expected})
  const pdf=Buffer.from('%PDF-1.7\nStaged test')
  const {runs:[run]}=await call('/batches',manifest([input(pdf)],{workflow:version.id}))
  assert.equal(run.engine,saved.engine)
  const url='/runs/'+run.id
  const calls=()=>fs.readFileSync(file('model.calls'),'utf8').trim().split('\n')
  await call(url+'/upload',form(pdf),202)
  const failed=await wait(run.id,['failed'])
  assert.match(failed.error,/quote from the cited page/)
  assert.deepEqual(calls(),['RunSchedules'])
  const retry=async(step,prior)=>{
    assert.deepEqual((await call(url)).retryableSteps,[step])
    await call(url+'/action',{action:'retry-step',step,expectedAttempt:prior.attempt,confirmCharge:true})
  }
  fs.writeFileSync(file('model.grounded'),'yes')
  await retry('map',failed)
  const blocked=await wait(run.id,['failed'])
  assert.deepEqual(calls(),['RunSchedules','RunSchedules','RunRates'])
  const map=await call(url+'/candidates/map')
  assert.equal(map.result,null)
  assert.equal((await call(url+'/candidates/map~prior1')).raw.schedules[0].quote,'Invented assertion')
  await stop()
  await start()
  fs.writeFileSync(file('model.ready'),'yes')
  await retry('prices',blocked)
  const complete=await wait(run.id,['complete'])
  assert.deepEqual(calls(),['RunSchedules','RunSchedules','RunRates','RunRates','RunProposal'])
  assert.equal(complete.versions.length,1)
  assert.equal(complete.candidates.find(c=>c.step==='prices').result,complete.versions[0].content)
  assert.equal((await call(url+'/workflow')).nodes[0].label,'Internal note')
  const result=await call(url+'/workflow-result')
  assert(result.original.cfd_schedules.length)
  assert.deepEqual(result.estimates.map(e=>e.step),['prices'])
  console.log('PASS typed Schedule discovery, quote guard, pinned Rates, primary review and selective retry after restart')
})
