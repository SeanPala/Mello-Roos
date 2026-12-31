// Disposable credentials, PDF tools and an explicit BAML stub. No external calls.
const {main}=require('./history-fixture.cjs')
const {chromium}=require('playwright')
const fs=require('node:fs')
const assert=require('node:assert/strict')

main(async ({base,cookies,call,start,stop,wait,file,input,manifest,form,delay})=>{
  const literal='$'+'{1 + 2} <img src=x onerror="window.untrusted=true">'
  const pdf=Buffer.from('%PDF-1.7 Offline branch test')
  const fixture=JSON.parse(fs.readFileSync(file('model.json'),'utf8'))
  const rates=fixture.schedules[0].rates
  for (const [i,rate] of rates.entries()) {
    rate.class_name='ABC'[i]
    rate.evidence=[{page:1,field_name:'max_tax_rate',quote:'Class '+rate.class_name+' maximum tax 1124 per unit.'}]
  }
  fs.writeFileSync(file('model.json'),JSON.stringify(fixture))
  fs.writeFileSync(file('pdftotext'),'#!/bin/sh\necho "Each July 1 based on December CPI. '+
    rates.map(r=>r.evidence[0].quote).join(' ')+' sample'.repeat(75)+'"\n')
  fs.writeFileSync(file('model'),[
    '#!/usr/bin/env python3',
    'import json, os, sys',
    'name=sys.argv[2]',
    'answer=json.load(open(sys.argv[0]+".json"))',
    'if name=="-e":',
    '    name="baseline"',
    '    if "ExtractCfdRateReview" not in " ".join(sys.argv): sys.exit(7)',
    'else:',
    '    args=json.load(open(sys.argv[sys.argv.index("--json-args")+1][1:]))',
    'with open(sys.argv[0]+".calls","a") as log: print(name,file=log)',
    'if name=="baseline": print(json.dumps(answer)); sys.exit()',
    'if name=="PreviewConfigured":',
    '    print(json.dumps(args["instructions"]+"\\nSCHEMA\\n"+args["rules"]+"\\n"+args["rma_text"]));sys.exit()',
    'if name=="ReplayConfigured": print(args["reply"]);sys.exit()',
    'if name=="RunConfigured":',
    '    if args["model"]=="second" and not os.path.exists(sys.argv[0]+".retry"): sys.exit(15)',
    '    answer["schedules"][0]["rates"][0]["max_tax_rate"]="1255"',
    '    if args["model"]!="second": answer["schedules"][0]["rates"].reverse()',
    'elif name=="RunInventory":',
    '    assert sorted(args)==["model","rma_text"]',
    '    answer={"reliable":False,"gaps":["No sources"],"facts":[]}',
    'elif name=="RunProposal":',
    '    assert len(json.loads(args["candidates"]))==2',
    '    answer={"review":answer,"reason":"Observed on page 1","changes":[]}',
    'elif name=="RunSuggestion":',
    '    answer=[{"section":"instructions","before":"Extract all","after":"Read each","reason":"Avoid missing a Rate","example":"Page 1"}]',
    'else: sys.exit(9)',
    'print(json.dumps({"value":answer,"usage":[{"usage":{"input_tokens":99,"output_tokens":57}}]}))'
  ].join('\n')+'\n')
  const calls=()=>fs.readFileSync(file('model.calls'),'utf8').trim().split('\n')
  const draft=async(kind,content,expected=null,expectedDefault=null)=>
    call('/workflows/draft',{kind,name:'Workflow test',content,expected,expectedDefault})
  const publish=(v,expectedDefault=null)=>call('/workflows/publish',{id:v.id,kind:v.kind,expectedDefault})
  const original=await call('/workflows')
  for (const [kind,content] of [['prompt',{}],['prompt',{prompt:{instructions:'Missing rules'}}],
      ['workflow',{}],['workflow',{nodes:[null]}],['workflow',{nodes:[{id:'broken',kind:'assessment',inputs:null}]}],
      ['workflow',{nodes:[{id:'broken',kind:'assessment',inputs:[null]}]}]]) {
    await call('/workflows/draft',{kind,name:'Invalid shape',content},400,'other')
  }
  for (const [kind,content] of [['prompt',{prompt:{instructions:'',rules:''}}],
      ['workflow',{nodes:[{id:'pending',kind:'evidence',inputs:[]}]}]]) {
    const unfinished=await call('/workflows/draft',{kind,name:'Incomplete',content},200,'other')
    await call('/workflows/publish',{kind,id:unfinished.id},400,'other')
  }
  console.log('PASS malformed drafts rejected, incomplete drafts editable and blocked from publication')
  assert.match(original.original.instructions,/Levy purpose/)
  assert.match(original.original.rules,/Schedule boundaries/)
  const p1=await draft('prompt',{prompt:{instructions:'Extract all '+literal,rules:'Use exact quotations.'}})
  const p=await publish(p1)
  await call('/workflows/publish',{id:p1.id,kind:'prompt'},409)
  await call('/workflows/draft',{kind:'prompt',name:'Overwrite',content:p.content,expectedDefault:p.id},409)
  const p2=await draft('prompt',{prompt:{instructions:'My change',rules:'Review each page.'}},p1.id,p.id)
  const revision=await publish(p2,p.id)
  assert.equal((await call('/workflows',undefined,200,'other')).versions.length,0)
  await call('/workflows/restore',{kind:'prompt',id:p.id,expectedDefault:revision.id})
  const invalid=await draft('workflow',{primary:'bad',nodes:[
    {id:'bad',kind:'independent',provider:'jev',model:'jev-1.16.0',inputs:[]}]})
  await call('/workflows/publish',{kind:'workflow',id:invalid.id},400)
  const stale=await draft('workflow',{primary:'baseline',nodes:[
    {id:'baseline',kind:'independent',inputs:[]},
    {id:'external',kind:'table',provider:'clairic',model:'clairic',inputs:[]}
  ]},invalid.id)
  await call('/batches',manifest([input(pdf)],{workflow:'draft:'+stale.id}),403)
  await call('/batches',manifest([input(pdf)],{workflow:'draft:'+stale.id,authorizeExternal:true}),400)
  const w1=await draft('workflow',{primary:'baseline',nodes:[
    {id:'baseline',kind:'independent',inputs:[]},
    {id:'second',kind:'independent',inputs:[],model:'second',prompt:p.id},
    {id:'inventory',kind:'assessment',inputs:[]},
    {id:'join',kind:'reconciliation',inputs:['baseline','second'],prompt:p.id}
  ],concurrency:2},stale.id)
  const w=await publish(w1)
  await call('/batches',manifest([input(pdf)],{workflow:'draft:'+stale.id}),409)
  const run=(await call('/batches',manifest([input(pdf)],{workflow:w.id}))).runs[0]
  const path='/runs/'+run.id
  const frozen=await call(path+'/workflow')
  assert.equal(frozen.prompts[p.id].instructions,'Extract all '+literal)
  await call(path+'/workflow',undefined,404,'other')
  await call('/workflows/restore',{kind:'prompt',id:revision.id,expectedDefault:p.id})
  assert.deepEqual(await call(path+'/workflow'),frozen)
  await call('/workflows/suggest',{prompt:p.content.prompt,request:'No authorisation',model:'test',confirm:false},400)
  console.log('PASS immutable prompts, separate defaults, conflict protection, authorization, graph checks and frozen pins')
  await call(path+'/upload',form(pdf),202)
  const partial=await wait(run.id,['partial'])
  assert.equal(partial.versions.length,1)
  assert.equal(partial.candidates.length,2)
  assert.equal(calls().filter(c=>c==='RunProposal').length,0)
  const review=await call(path+'/review')
  review.data.rawReview.cfd_rates[1].max_tax_rate='9876'
  await call(path+'/review',{expected:review.version.id,requestId:crypto.randomUUID(),review:review.data.rawReview})
  fs.writeFileSync(file('model.retry'),'ready')
  await stop()
  await start()
  await call(path+'/action',{action:'resume'})
  const complete=await wait(run.id,['complete','partial'])
  assert.equal(complete.status,'complete',complete.error)
  assert.equal(complete.candidates.length,4)
  assert.equal(complete.versions.length,2)
  assert.equal((await call(path+'/review')).data.rawReview.cfd_rates[1].max_tax_rate,'9876')
  const captured=await call(path+'/workflow-result')
  await call(path+'/workflow-result',undefined,404,'other')
  assert.equal(captured.original.cfd_rates[1].max_tax_rate,'1124')
  assert(captured.estimates.some(e=>e.step==='baseline' && e.score===null))
  assert(!captured.insertsSql)
  assert.equal(calls().filter(c=>c==='baseline').length,1)
  assert.equal(calls().filter(c=>c==='RunInventory').length,1)
  assert.equal(calls().filter(c=>c==='RunProposal').length,1)
  assert.equal(calls().filter(c=>c==='RunConfigured').length,2)
  assert.equal(complete.events.filter(e=>e.kind==='Step failed').length,1)
  assert(complete.events.some(e=>e.kind==='Step completed' && e.detail.usage?.[0].usage.input_tokens===99))
  console.log('PASS partial retry, independent inventory, dependency blocking, first answer checkpoint and human save preservation')

  const browser=await chromium.launch()
  try {
    const page=await browser.newPage()
    page.setDefaultTimeout(10000)
    const errors=[]
    page.on('pageerror',e=>errors.push(e.message))
    page.on('dialog',dialog=>dialog.accept())
    const [name,...value]=cookies.shared.split('=')
    await page.context().addCookies([{name,value:value.join('='),url:base}])
    await page.goto(base+'/cfd-review.html?history=1#prompts')
    await page.waitForSelector('#wf-rendered:text("SCHEMA")')
    assert.equal(await page.locator('#wf-rendered img').count(),0)
    assert.equal(await page.inputValue('#wf-instructions'),'My change')
    await page.fill('#wf-instructions','Extract all '+literal)
    await page.waitForSelector('#wf-prompt-status:text("Draft saved")')
    await page.locator('#wf-example').selectOption(run.id)
    await page.waitForSelector('#wf-correction:has-text("9876")')
    assert.match(await page.locator('#wf-correction blockquote').innerText(),/Class B maximum tax/)
    await page.waitForSelector('#wf-rendered:text("December CPI")')
    assert.equal(await page.locator('#wf-rendered img').count(),0)
    await page.locator('#wf-prompt-source').selectOption(run.id)
    await page.getByRole('button',{name:'Parse saved answer'}).click()
    await page.waitForSelector('#wf-prompt-output:has-text("parsed locally")')
    await page.locator('#wf-suggestions summary').click()
    await page.fill('#wf-suggestion','Use the heading')
    await page.getByRole('button',{name:'Request proposed edits'}).click()
    await page.getByRole('button',{name:'Apply to draft'}).click()
    assert.match(await page.inputValue('#wf-instructions'),/^Read each/)
    await page.waitForSelector('#wf-prompt-status:text("Draft saved")')
    const shared=(await call('/workflows')).drafts.prompt
    await call('/workflows/draft',{kind:'prompt',name:'Teammate title',summary:'Teammate summary',origin:'reviewer',
      basedOn:p.id,expected:shared.id,expectedDefault:revision.id,content:shared.content})
    await page.fill('#wf-instructions','Keep this local instruction')
    await page.waitForSelector('#wf-prompt-conflict:has-text("Shared work changed")')
    await page.getByLabel('Use my instructions').check()
    await page.getByRole('button',{name:'Reapply to the latest draft'}).click()
    await page.waitForSelector('#wf-prompt-status:text("Draft saved")')
    const resolved=(await call('/workflows')).drafts.prompt
    assert.equal(resolved.content.prompt.instructions,'Keep this local instruction')
    assert.equal(resolved.name,'Teammate title')
    assert.equal(resolved.summary,'Teammate summary')
    assert.equal(resolved.basedOn,p.id)
    assert.equal(resolved.origin,'reviewer')
    console.log('PASS record-specific citation and reapplying one local edit preserves shared metadata')
    await page.locator('#wf-prompt-source').selectOption(run.id)
    const started=page.waitForResponse(r=>r.url().endsWith('/api/history/batches') && r.request().method()==='POST')
    await page.getByRole('button',{name:'Test draft'}).click()
    const trial=(await (await started).json()).runs[0]
    await wait(trial.id)
    await page.getByRole('button',{name:'Refresh results'}).click()
    const result=page.locator('#wf-prompt-output')
    await result.getByText('Automatic answers · source alignment').click()
    const changes=JSON.parse(await result.locator('details:has(summary:text("Automatic answers")) pre').innerText())
    assert.equal(changes.length,1,JSON.stringify(changes))
    assert.match(changes[0].scope,/class_name a/)
    assert.equal(changes[0].field,'max_tax_rate')
    assert.equal(changes[0].before,'1124')
    assert.equal(changes[0].after,'1255')
    assert.equal(await result.locator('.wf-estimate').count(),2)
    assert.match(await result.innerText(),/Withheld/)
    console.log('PASS trial alignment ignores changed row order and human edits, with original assessments on both sides')
    await page.locator('#workspace-tabs a[href="#workflows"]').click()
    await page.waitForSelector('#wf-canvas .wf-tile')
    assert.equal(await page.locator('#wf-canvas .wf-tile').count(),5)
    assert.equal(await page.locator('#wf-canvas path').count(),5)
    await page.getByLabel('Preset').selectOption('evidence')
    await page.waitForSelector('#wf-workflow-status:text("Draft saved")')
    assert.match(await page.locator('.wf-issues').innerText(),/Disabled on this host/)
    assert.equal(await page.locator('#wf-next').inputValue(),w.id)
    assert.deepEqual(errors,[])
    assert.equal(calls().filter(c=>c==='RunSuggestion').length,1)
    console.log('PASS split preview, literal content, change review, offline replay, editable proposal and branch canvas')
    await page.getByLabel('Preset').selectOption('pair')
    await page.waitForSelector('#wf-workflow-status:text("Draft saved")')
    assert.equal(await page.locator('#wf-canvas .wf-root').count(),1)
    assert.equal(await page.locator('#wf-canvas .wf-tile').count(),5)
    await page.route('**/api/history/workflows',async route=>{
      const response=await route.fetch()
      const json=await response.json()
      json.drafts.prompt.content={prompt:{instructions:'Older incompatible format'}}
      await route.fulfill({response,json})
    })
    await page.goto(base+'/cfd-review.html?history=1&legacy-fixture=1#prompts')
    await page.waitForSelector('#wf-prompt:has-text("The shared draft could not be opened.")')
    await page.fill('#wf-instructions','Local recovery copy')
    await delay(1100)
    assert.equal((await call('/workflows')).drafts.prompt.id,resolved.id)
    await page.locator('#workspace-tabs a[href="#workflows"]').click()
    await page.waitForSelector('#wf-canvas .wf-tile')
    await page.setViewportSize({width:390,height:844})
    assert(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth+1))
    await page.locator('#workspace-tabs a[href="#past"]').click()
    await page.waitForSelector('#history-panel button:text-is("Review")')
    assert.deepEqual(errors,[])
    console.log('PASS unreadable legacy draft isolates errors and leaves workflow controls and reviews accessible')
    assert(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth+1))
    await delay(50)
  } finally {await browser.close()}
}).catch(error=>{console.error(error);process.exitCode=1})
