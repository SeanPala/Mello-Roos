// Run against an unpacked build. The history harness supplies a fresh VM
// directory, account pair, model/PDF doubles, writable workbook and loopback host.
const assert=require('node:assert/strict')
const fs=require('node:fs')
const {randomUUID}=require('node:crypto')
const {execFileSync}=require('node:child_process')
const {chromium}=require('playwright')
const {main}=require('./history-fixture.cjs')

main(async({base,credentials,cookies,call,wait,input,manifest,form,calls,file,start,stop,login})=>{
  const source='Class A maximum tax $1,574 per unit. Each July 1 based on December CPI.'
  fs.writeFileSync(file('pdftotext'),'#!/bin/sh\necho "' + source.replace('$','\\$') + ' sample'.repeat(80)+'"\n')
  const model=amount=>({schedules:[{rate_type_id:1,cfd_area:'districtwide',backup_tax_flag:false,
    escalation_type_id:10,escalation_index_period:'M12',facts:{},
    evidence:[{page:1,quote:'December CPI',field_name:'escalation_index_period'},
      {page:1,quote:'Each July 1 based on December CPI.',field_name:'escalation_type_id'}],
    rates:[{class_name:'A',max_tax_rate:amount,max_tax_unit:'per unit',facts:{},pattern:{},
      backup_tax_flag:false,evidence:[{page:1,quote:'Class A maximum tax $1,574 per unit.',field_name:'max_tax_rate'}]}]}],
    issues:[]})
  const fact={kind:'rate',class_name:'A',area:'districtwide',levy:1,basis:'per unit',page:1,
    quote:'Class A maximum tax $1,574 per unit.',importance:'critical'}
  const inventory={reliable:true,gaps:[],facts:[
    {...fact,field:'max_tax_rate',value:'1574'},
    {...fact,field:'max_tax_unit',value:'per unit'},
    {...fact,kind:'schedule',class_name:null,basis:null,field:'escalation_index_period',value:'M12',quote:'December CPI'}]}
  fs.writeFileSync(file('model.json'),JSON.stringify(model('1514')))
  fs.writeFileSync(file('model.trial'),JSON.stringify({value:model('1574'),usage:{input:123,output:987}}))
  fs.writeFileSync(file('model.inventory'),JSON.stringify({value:inventory,usage:{input:312,output:87}}))
  fs.writeFileSync(file('model'),'#!/bin/sh\necho call >> "$0.calls"\ncase "$2" in\n'+
    '  RunConfigured) cat "$0.trial";;\n  RunInventory) cat "$0.inventory";;\n  RunTableReader) cat "$0.table";;\n'+
    '  -e) cat "$0.json";;\n  *) exit 1;;\nesac\n')
  const graph=await call('/workflows/draft',{kind:'workflow',name:'Independent assessment',
    expected:null,expectedDefault:null,content:{primary:'baseline',nodes:[
      {id:'baseline',kind:'independent',inputs:[]},{id:'trial',kind:'independent',inputs:[]},
      {id:'inventory',kind:'assessment',inputs:[]}]}})
  const pdf=Buffer.from('%PDF-1.5\nSan Diego fixture')
  const submission=await call('/batches',manifest([input(pdf)],{workflow:'draft:'+graph.id}))
  const id=submission.runs[0].id
  await call('/runs/'+id+'/upload',form(pdf),202)
  const run=await wait(id)
  assert.equal(run.candidates.length,3)
  assert.equal(calls(),3)
  const assessed=await call('/runs/'+id+'/assessment')
  assert.equal(assessed.current.score,66.7)
  assert.equal(assessed.estimates.find(c=>c.step==='trial').captured.estimate.score,100)
  await call('/runs/'+id+'/assessment',undefined,404,'other')
  await call('/runs/'+id+'/assessment?revision=missing',undefined,404)
  const body={requestId:randomUUID(),title:'Matched county trial',scope:'workflow',county:'San Diego',
    runIds:[id,id],baselineStep:'baseline',alternatives:[
      {label:'Trial',batch:run.batch,step:'trial'},{label:'Unavailable',batch:null,step:'missing'}]}
  const saved=await call('/comparisons',body)
  const endpoint='/comparisons/'+saved.id
  assert.equal((await call('/comparisons',body)).id,saved.id)
  await call('/comparisons',{...body,title:'Changed'},409)
  await call('/comparisons',body,404,'other')
  await call(endpoint,undefined,404,'other')
  await call(endpoint+'/drill/0/0/0',undefined,404,'other')
  await call(endpoint+'/sample',{},404,'other')
  const first=await call(endpoint)
  assert.equal(first.set.repeats,1)
  assert.equal(first.set.documents.length,1)
  const [a,b,missing]=first.set.documents[0].outputs
  assert.equal(a.estimate.score,66.7)
  assert.equal(a.estimate.materialConcerns,1)
  assert.equal(b.estimate.score,100)
  assert.equal(missing.status,'unavailable')
  assert.equal(a.cost,null)
  const drill=await call(endpoint+'/drill/0/0/0')
  assert.equal(drill.validated.cfd_rates[0].max_tax_rate,'1514')
  assert(!drill.insertsSql)
  const sample=await call(endpoint+'/sample',{})
  const verdict={requestId:randomUUID(),target:sample.target,sample:sample.id,verdict:'Correct',seconds:12}
  await call(endpoint+'/checks',{...verdict,sample:'invented'},400)
  await call(endpoint+'/checks',verdict)
  await call(endpoint+'/checks',verdict)
  await call(endpoint+'/checks',{...verdict,requestId:randomUUID()},409)
  const check=await call(endpoint)
  assert.deepEqual(check.set,first.set)
  assert.equal(check.checks.length,1)
  assert.equal(check.checks[0].mode,'random')
  assert.equal((await call('/runs/'+id)).run.decisions.length,0)
  console.log('PASS  Independent inventory, immutable pairwise outputs, repeated submissions, account denial, separate fact checks')

  const groupAction={requestId:randomUUID(),action:'flag',note:'Check this Rate',
    members:[{run:id,revision:run.head,schedule:'S1',rate:'R1',count:0}]}
  await call('/groups/actions',groupAction,404,'other')
  const [receipt]=await call('/groups/actions',groupAction)
  assert.equal(receipt.saved,true)
  assert.deepEqual(await call('/groups/actions',groupAction),[receipt])
  assert.equal((await call('/groups/actions',{...groupAction,requestId:randomUUID()}))[0].saved,false)
  const group=await call('/groups')
  assert.equal(group[0].actions.length,1)
  assert.equal(group[0].head,run.head)
  assert.deepEqual(await call('/groups',undefined,200,'other'),[])
  await stop();await start();await login('shared')
  assert.deepEqual((await call(endpoint)).set,first.set)
  assert.equal((await call('/groups'))[0].actions.length,1)
  assert.equal(calls(),3)
  console.log('PASS  Group decisions preserve extraction values, detect races and survive restart')

  const browser=await chromium.launch()
  const page=await browser.newPage({viewport:{width:1260,height:800}})
  page.setDefaultTimeout(6000)
  const errors=[]
  page.on('pageerror',e=>errors.push(e.message))
  page.on('dialog',d=>d.accept())
  await page.context().addCookies([{url:base,name:'mr_session',value:cookies.shared.split('=').slice(1).join('=')}])
  const panel=page.locator('#comparison-panel')
  const click=async name=>panel.getByRole('button',{name,exact:true}).first().click()
  const waitFor=async text=>panel.getByText(text,{exact:true}).first().waitFor()
  try {
    await page.goto(base+'/cfd-review.html?history=1#comparison')
    await waitFor('County table')
    await click('Improved')
    await waitFor('Check fact')
    await click('Check fact')
    const dialog=panel.locator('dialog')
    await dialog.getByLabel('Verdict').selectOption('Incorrect')
    await dialog.getByLabel('Correction or note').fill('Class A has a rate of 1574.')
    await click('Save check')
    await dialog.waitFor({state:'detached'})
    assert.equal((await call(endpoint)).checks.length,2)
    assert.deepEqual((await call(endpoint)).set,first.set)
    await click('New comparison')
    await panel.getByLabel('Automatic output').selectOption('trial')
    await click('Freeze and compare')
    await waitFor('County table')
    assert.equal((await call('/comparisons')).length,2)
    await click('Grouped review')
    await waitFor('Selected provisions')
    await panel.getByLabel('Filter scope').selectOption('rate')
    await waitFor('Partially reviewed')
    await click('Select matches')
    await panel.getByText('Correct selected values').click()
    await panel.getByLabel('Field',{exact:true}).selectOption('max_tax_rate')
    await panel.getByLabel('New value').fill('1574')
    await click('Preview changes')
    await click('Validate selected changes')
    await click('Confirm 1 document changes')
    await waitFor('Save results')
    const current=async()=> (await call('/runs/'+id+'/review')).data.rawReview.cfd_rates[0].max_tax_rate
    assert.equal(await current(),'1574')
    const revised=await call('/runs/'+id+'/assessment')
    assert.equal(revised.current.score,100)
    assert.deepEqual(revised.estimates,assessed.estimates)
    assert.equal((await call('/runs/'+id+'/assessment?revision='+run.head)).current.score,66.7)
    await click('Undo')
    await panel.getByText(/Restored .* as revision/).waitFor()
    assert.equal(await current(),'1514')
    assert.equal((await call('/runs/'+id)).run.versions.length,3)
    await click('County comparisons')
    await waitFor('County table')
    await page.setViewportSize({width:390,height:850})
    assert.equal(await page.evaluate(()=>document.querySelector('#comparison-panel').scrollWidth <=
      document.querySelector('#comparison-panel').clientWidth+2),true)
    assert.equal(calls(),3)
    assert.deepEqual(errors,[])
    console.log('PASS  Browser filtering, pair drill-down, scoring isolation, bulk preview, saved correction, undo and narrow layout')

    await page.goto(base+'/cfd-review.html?run='+id+'&revision='+run.head)
    await page.getByRole('button',{name:'Assess evidence'}).click()
    const assessment=page.getByRole('dialog',{name:'Automated evidence assessment'})
    await assessment.getByText('66.7/100',{exact:true}).first().waitFor()
    await assessment.getByText(/Original automatic estimate · Alternate reader/).click()
    await assessment.getByText('100/100',{exact:true}).waitFor()
    await assessment.getByRole('button',{name:'Close'}).click()
    await assessment.waitFor({state:'detached'})
    assert.equal(calls(),3)
    console.log('PASS  Revision-specific saved assessment, independent automatic estimates and zero provider calls on recheck')

    const partial={...body,requestId:randomUUID(),scope:'partial',feature:'Amount'}
    const restricted=await call('/comparisons',partial)
    const task=(await call('/comparisons/'+restricted.id)).set
    assert.equal(task.feature,'Amount')
    assert.deepEqual(task.documents[0].outputs.map(o=>o.estimate?.score),[0,100,undefined])
    await call('/comparisons',{...partial,feature:'invented'},400)
    await call('/comparisons',{...partial,scope:'workflow'},400)

    // Deliberately different source amounts prevent copying a correction
    // from one similar-looking RMA into its neighbour.
    const others=['Source','Target'].map(name=>Buffer.from('%PDF-1.5\n'+name))
    const cohort=await call('/batches',manifest(others.map((pdf,n)=>input(pdf,['Source.pdf','Target.pdf'][n])),
      {workflow:'draft:'+graph.id}))
    const [one,two]=cohort.runs.map(r=>r.id)
    const feedback='/batches/'+cohort.batch+'/feedback'
    await call('/runs/'+one+'/upload',form(others[0]),202)
    await wait(one)
    for (const name of ['pdftotext','model.inventory','model.json','model.trial'])
      fs.writeFileSync(file(name),fs.readFileSync(file(name),'utf8').replaceAll('1,574','1,676').replaceAll('1574','1676'))
    await call('/runs/'+two+'/upload',form(others[1]),202)
    const target=await wait(two)
    const originalTarget=(await call('/runs/'+two+'/review')).data.rawReview
    assert.equal(calls(),9)
    const save=async amount=>{
      const url='/runs/'+one+'/review'
      const {version,data}=await call(url)
      data.rawReview.cfd_rates[0].max_tax_rate=amount
      const payload={expected:version.id,requestId:randomUUID(),review:data.rawReview}
      const saved=await call(url,payload)
      assert.equal((await call(url,payload)).version.id,saved.version.id)
      return saved.version.id
    }
    await save('1515')
    assert.equal((await call(feedback)).reviews.length,0)
    const pair=await call('/comparisons',{...body,title:'Feedback baseline',requestId:randomUUID(),runIds:[one,two],
      alternatives:[{label:'Trial',batch:null,step:'trial'}]})
    const blind=await call('/comparisons/'+pair.id)
    assert.equal(blind.set.documents[1].outputs[1].estimate.score,100)
    const settings=await call(feedback)
    assert.equal(settings.rules.mode,'Suggest')
    assert.equal(settings.frozen,2)
    await call(feedback,undefined,404,'other')
    await call(feedback,{...settings.rules,model:'unsaved'},400)
    const revision=await save('1574')
    const suggestions=(await call(feedback)).reviews
    assert.equal(suggestions.length,1)
    assert.deepEqual(suggestions[0].targets,[two])
    assert.equal(suggestions[0].assisted,null)
    await call(feedback+'/'+revision,undefined,404)
    await call(feedback+'/'+revision+'/recheck',{},404,'other')

    await page.goto(base+'/cfd-review.html?history=1#comparison')
    await waitFor('County table')
    await click('Batch feedback')
    await panel.getByLabel('Feedback batch').selectOption(cohort.batch)
    await waitFor('Recheck similar provisions')
    await click('Recheck similar provisions')
    await waitFor('1676')
    const result=await call(feedback+'/'+revision)
    assert.equal(result.checks.length,1)
    assert.equal(result.checks[0].run,two)
    assert.equal(result.checks[0].revision,target.head)
    assert.equal(result.checks[0].expected,'1676')
    assert.equal(result.checks[0].actual,'1514')
    assert.equal(result.checks[0].outcome,'different')
    assert.deepEqual(await call(feedback+'/'+revision+'/recheck',{}),result)
    await panel.getByLabel('Recheck mode').selectOption('Off')
    await click('Save settings')
    await waitFor('Active · Off')
    await call(feedback,settings.rules,409)
    await save('1514')
    assert.equal((await call(feedback)).reviews.length,1)
    await call(feedback+'/'+revision+'/recheck',{},400)
    await panel.getByLabel('Recheck mode').selectOption('Automatic')
    await panel.getByLabel('Saved assessment model').selectOption(settings.models[0])
    await click('Save settings')
    await waitFor('Active · Automatic')
    const automatic=await save('1574')
    const rerun=await call(feedback+'/'+automatic)
    assert.deepEqual(rerun.checks,result.checks)
    assert.equal((await call(feedback)).reviews.length,2)
    assert.deepEqual((await call('/runs/'+two+'/review')).data.rawReview,originalTarget)
    assert.deepEqual(await call('/comparisons/'+pair.id),blind)
    assert.equal(calls(),9)
    assert.deepEqual(errors,[])
    console.log('PASS  Partial task scope, blind freeze, Off / Suggest / Automatic feedback, own-PDF evidence, repeated saves and account isolation')

    const config=(await call(feedback)).rules
    const local=await call(feedback,{...config,agent:'passages',model:null,fields:['Rate']})
    assert.equal(local.agent,'passages')
    const nearby=await save('1514')
    const passages=await call(feedback+'/'+nearby)
    assert.equal(passages.checks[0].outcome,'different')
    assert.equal(passages.checks[0].expected,'1,676')
    assert.match(passages.gaps[0].reason,/independent inventory/)
    const missingText=file('state/history-v1/objects/'+target.snapshot.text)
    fs.renameSync(missingText,file('unplugged'))
    try {
      const stillSaved=await save('1574')
      const unavailable=await call(feedback+'/'+stillSaved)
      assert.equal(unavailable.checks.length,0)
      assert.equal(unavailable.gaps[0].run,two)
      assert.equal((await call('/runs/'+one)).run.head,stillSaved)
      assert.match((await call('/runs/'+two+'/assessment')).problems[0],/Unable to recheck/)
    } finally {
      fs.renameSync(file('unplugged'),missingText)
    }
    assert.equal(calls(),9)
    console.log('PASS  Local passage recheck and a missing target source preserve the successful review save')

    const recoveryGraph=await call('/workflows/draft',{kind:'workflow',name:'Retry inventory',
      expected:graph.id,expectedDefault:null,content:{primary:'baseline',nodes:[
        {id:'baseline',kind:'independent',inputs:[]},{id:'rows',kind:'table',inputs:[]},
        {id:'inventory',kind:'assessment',inputs:[]}]}})
    const recoveryPdf=Buffer.from('%PDF-1.5\nInventory outage')
    const outage=(await call('/batches',manifest([input(recoveryPdf)],{workflow:'draft:'+recoveryGraph.id}))).runs[0]
    fs.writeFileSync(file('model.table'),JSON.stringify({value:[{page:1,quote:'Class A maximum tax $1,676 per unit.',
      property_class:'A',amount:'$1,676',basis:'per unit'}],usage:{input:5,output:2}}))
    fs.writeFileSync(file('model.badinventory'),fs.readFileSync(file('model.inventory')))
    fs.writeFileSync(file('model.inventory'),'{}')
    await call('/runs/'+outage.id+'/upload',form(recoveryPdf),202)
    const failedInventory=await wait(outage.id,['partial'])
    const prior=failedInventory.candidates.find(c=>c.step==='baseline').assessment
    assert(prior)
    fs.renameSync(file('model.badinventory'),file('model.inventory'))
    await call('/runs/'+outage.id+'/action',{action:'resume'})
    const recovered=await wait(outage.id,['complete'])
    const later=recovered.candidates.find(c=>c.step==='baseline').assessment
    assert.notEqual(prior,later)
    assert.equal(recovered.events.find(e=>e.kind==='Prior evidence estimate').detail.assessment,prior)
    const rows=await call('/comparisons',{...body,title:'Saved table rows',requestId:randomUUID(),
      scope:'partial',runIds:[outage.id],alternatives:[{label:'Printed rows',batch:null,step:'rows'}]})
    await page.reload()
    await waitFor('Saved table rows')
    await click('Uncertain')
    await waitFor('Table coverage · Unverified')
    await panel.getByText('$1,676',{exact:true}).first().waitFor()
    assert.equal(calls(),13)
    assert.deepEqual(errors,[])
    console.log('PASS  Partial table view and inventory retry retain the earlier estimate without repeating successful steps')

    const backup=(...args)=>execFileSync('python3',['-B','scripts/history_backup.py',...args],{encoding:'utf8'}).trim()
    fs.mkdirSync(file('backups'))
    const snapshot=backup('backup',file('state/history-v1'),file('backups'))
    const manifestObjects=JSON.parse(fs.readFileSync(snapshot+'/manifest.json','utf8')).objects
    const assisted=(await call(feedback)).reviews.map(r=>r.assisted)
    for (const object of [prior,later,pair.content,rows.content,...assisted]) {
      assert(object)
      assert(manifestObjects.includes(object),'missing backup object '+object)
    }
    fs.mkdirSync(file('restored'))
    backup('restore',snapshot,file('restored/history-v1'))
    await stop()
    await start({MELLOROOS_HISTORY_PATH:file('restored'),MELLOROOS_HISTORY_READ_ONLY:'true'})
    await login('shared')
    assert.deepEqual(await call(feedback+'/'+revision),result)
    assert.deepEqual(await call('/comparisons/'+pair.id),blind)
    assert.equal((await call('/runs/'+outage.id+'/assessment')).estimates[0].captured.estimate.score,66.7)
    await call(feedback+'/'+automatic+'/recheck',{},503)
    assert.equal(calls(),13)
    console.log('PASS  Verified backup and read-only restore preserve assisted checks, prior estimates and frozen comparisons')
  } catch (error) {
    console.error({errors,url:page.url(),text:(await panel.textContent()).slice(-1200)})
    throw error
  } finally {
    await browser.close()
  }
}).catch(e=>{console.error(e);process.exitCode=1})
