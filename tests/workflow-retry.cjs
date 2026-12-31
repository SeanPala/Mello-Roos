// No network services. Exercise a stored draft, a transient validator failure,
// an unavailable provider and a deliberate abstention in one frozen workflow.
const {main}=require('./history-fixture.cjs')
const {chromium}=require('playwright')
const fs=require('node:fs')
const assert=require('node:assert/strict')
const {randomUUID}=require('node:crypto')

main(async ({base,cookies,call,wait,input,manifest,form,start,stop,file,delay})=>{
  const script=(name,body)=>fs.writeFileSync(file(name),'#!/usr/bin/env python3\n'+body,{mode:0o700})
  script('model',String.raw`
import json, pathlib, sys, time
stub=sys.argv[0]
answer=json.load(open(stub+".json"))
if sys.argv[2]=="-e":
    name="baseline"
else:
    args=json.load(open(sys.argv[sys.argv.index("--json-args")+1][1:]))
    name=args["model"]
with open(stub+".calls","a") as log:
    print(name,file=log)
if name=="baseline":
    while pathlib.Path(stub+".hold").exists():
        time.sleep(.025)
    print(json.dumps(answer))
    sys.exit()
if name=="reader":
    answer["schedules"][0]["rates"][0]["max_tax_rate"]="1357"
if name=="draft" and not pathlib.Path(stub+".retry").exists():
    answer["schedules"][0]["rates"][1]["max_tax_qty"]="Parcel acreage"
if name=="offline" and not pathlib.Path(stub+".retry").exists():
    sys.exit(2)
if name=="transient":
    answer["schedules"][0]["rates"][0]["max_tax_rate"]="9182"
if name=="abstain":
    answer={"review":None,"reason":"Insufficient evidence","changes":[]}
if name=="join":
    answer={"review":answer,"reason":"Agreed on the rate","changes":[]}
print(json.dumps({"value":answer,"usage":[{"usage":{"input_tokens":67}}]}))
`)
  script('validator',String.raw`
import os, pathlib, sys
marker=pathlib.Path(sys.argv[0]+".failed")
if "9182" in open(sys.argv[2]).read() and not marker.exists():
    marker.touch()
    sys.exit(2)
os.execvp("python3",["python3",*sys.argv[1:]])
`)
  await stop()
  await start({MELLOROOS_PYTHON_PATH:file('validator')})
  const calls=name=>fs.readFileSync(file('model.calls'),'utf8').trim().split('\n').filter(x=>x===name).length
  const create=(id,kind='independent',inputs=[])=>({id,kind,inputs,model:id})
  const draft=await call('/workflows/draft',{kind:'workflow',name:'Retry fixture',content:{primary:'baseline',nodes:[
    {id:'baseline',kind:'independent',inputs:[]},
    {...create('draft'),label:'Pricing check'},create('transient'),create('offline'),
    create('abstain','refinement',['baseline']),
    create('blocked','refinement',['abstain']),
    create('join','reconciliation',['baseline','draft'])
  ]}})
  const pdf=Buffer.from('%PDF-1.7\nBranch retry test')
  const {batch,runs:[run]}=await call('/batches',manifest([input(pdf)],{workflow:'draft:'+draft.id}))
  const url='/runs/'+run.id
  await call(url+'/upload',form(pdf),202)
  const failed=await wait(run.id,['partial'])
  const firstCompleted=failed.events.findIndex(e=>e.kind==='Step completed' && e.detail.step==='baseline')
  const nextRequested=failed.events.findIndex(e=>e.kind==='Model requested' && e.detail.step!=='baseline')
  assert(firstCompleted>=0 && firstCompleted<nextRequested,'Older workflows finish baseline before starting other calls')
  const retryable=async()=>[...(await call(url)).retryableSteps].sort()
  assert.deepEqual(await retryable(),['draft','offline','transient'])
  const prior=await call(url+'/candidates/draft')
  assert.match(prior.result.validationError,/max_tax_qty/)
  assert.equal(calls('join'),0)
  const retry=(step,extras={},status=409)=>call(url+'/action',{
    action:'retry-step',step,expectedAttempt:failed.attempt,confirmCharge:true,...extras
  },status)
  await retry('draft',{confirmCharge:false},400)
  await retry('draft',{expectedAttempt:randomUUID()})
  await retry('baseline')
  await retry('abstain')
  await retry('blocked')
  const saved=await call(url+'/review')
  saved.data.rawReview.cfd_rates[0].max_tax_rate='5512'
  await call(url+'/review',{requestId:randomUUID(),expected:saved.version.id,review:saved.data.rawReview})
  fs.writeFileSync(file('model.retry'),'ready')
  const browser=await chromium.launch()
  try {
    const page=await browser.newPage()
    page.setDefaultTimeout(10000)
    const [name,...value]=cookies.shared.split('=')
    await page.context().addCookies([{name,value:value.join('='),url:base}])
    await page.goto(base+'/cfd-review.html?batch='+batch)
    const button=page.getByRole('button',{name:'Retry Pricing check…',exact:true})
    await button.waitFor()
    page.once('dialog',dialog=>dialog.dismiss())
    await button.click()
    assert.equal((await call(url)).run.attempt,failed.attempt)
    page.once('dialog',dialog=>dialog.accept())
    const action=page.waitForResponse(r=>r.url().endsWith(url+'/action'))
    await button.click()
    assert.equal((await action).status(),200)
  } finally {await browser.close()}
  const picked=await wait(run.id,['partial'])
  assert.notEqual(picked.attempt,failed.attempt)
  assert.equal(calls('draft'),2)
  assert.equal(calls('join'),1)
  assert.equal(calls('offline'),1)
  assert.equal(calls('transient'),1)
  assert.deepEqual(await retryable(),['offline','transient'])
  assert.equal((await call(url+'/candidates/draft')).result.validationError,null)
  const old=await call(url+'/candidates/draft~prior1')
  assert.deepEqual(old.raw,prior.raw)
  assert.equal(old.candidate.result,prior.candidate.result)
  assert.equal(old.candidate.assessment,prior.candidate.assessment)
  await retry('offline')
  console.log('PASS  confirmed retry, stale request, archived draft and charges, selected step and newly unblocked work only')
  await stop()
  await start()
  await call(url+'/action',{action:'resume'})
  const done=await wait(run.id,['complete','partial'])
  assert.equal(done.status,'complete',done.error)
  assert.deepEqual(await retryable(),[])
  assert.equal(done.versions.length,2)
  assert.equal((await call(url+'/review')).data.rawReview.cfd_rates[0].max_tax_rate,'5512')
  assert.equal(calls('baseline'),1)
  assert.equal(calls('abstain'),1)
  assert.equal(calls('blocked'),0)
  assert.equal(calls('transient'),1)
  assert.equal(calls('offline'),2)
  assert.equal(calls('join'),1)
  assert.equal(calls('draft'),2)
  assert.equal(done.events.filter(e=>e.kind==='Abstained').length,1)
  assert(done.events.some(e=>e.kind==='Step completed' && e.detail.step==='abstain' && e.detail.usage[0].usage.input_tokens===67))
  assert(done.events.some(e=>e.kind==='Resuming saved response' && e.detail.step==='transient'))
  assert(done.events.some(e=>e.kind==='Step completed' && e.detail.step==='transient' &&
    e.detail.cost===0 && !e.detail.requested))
  const charges=done.events.filter(e=>['Step completed','Step failed'].includes(e.kind) && e.detail.step==='draft')
  assert.equal(charges.length,2)
  assert(charges.every(e=>e.detail.cost==='Unknown' && e.detail.usage[0].usage.input_tokens===67))
  console.log('PASS  stored response validation, explicit abstention, preserved human revision, valid siblings and retry accounting')

  // Hold the baseline provider until another response is on disk. A third
  // call must wait for capacity, even with baseline last in the saved order.
  const parallel=await call('/workflows/draft',{kind:'workflow',name:'Parallel readers',expected:draft.id,
    content:{primary:'baseline',concurrency:2,parallelBaseline:true,nodes:[
      create('reader'),create('third'),{id:'baseline',kind:'independent',inputs:[]}
    ]}})
  const pair=(await call('/batches',manifest([input(pdf)],{workflow:'draft:'+parallel.id}))).runs[0]
  const path='/runs/'+pair.id
  assert.equal((await call(path+'/workflow')).parallelBaseline,true)
  fs.writeFileSync(file('model.hold'),'wait')
  try {
    await call(path+'/upload',form(pdf),202)
    const deadline=Date.now()+10000
    let running
    do {
      await delay(50)
      running=(await call(path)).run
    } while ((!running.candidates.length || calls('baseline')<2) && Date.now()<deadline)
    assert.equal(calls('baseline'),2)
    assert.equal(calls('third'),0)
    assert.deepEqual(running.candidates.map(c=>[c.step,c.result]),[['reader',null]])
    assert.equal(running.head,null)
    await call(path+'/action',{action:'stop'})
  } finally {
    fs.unlinkSync(file('model.hold'))
  }
  await call(path+'/action',{action:'resume'})
  const resumed=await wait(pair.id,['complete'])
  assert.equal(calls('reader'),1,'A saved parallel response needs no additional model call')
  assert.equal(calls('third'),1)
  assert.deepEqual(resumed.candidates.map(c=>c.step),['baseline','reader','third'])
  assert.deepEqual(resumed.events.filter(e=>e.kind==='Validation').map(e=>e.detail.step),['baseline','reader','third'])
  assert.equal(resumed.versions.length,1)
  assert.equal((await call(path+'/review')).original.rawReview.cfd_rates[0].max_tax_rate,'1124')
  assert.equal((await call(path+'/candidates/reader')).result.rawReview.cfd_rates[0].max_tax_rate,'1357')
  console.log('PASS  explicit baseline overlap, concurrency limit, raw checkpoint recovery and primary publication order')
}).catch(error=>{console.error(error);process.exitCode=1})
