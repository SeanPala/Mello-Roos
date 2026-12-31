// Offline escalation accuracy, immutable review cutoffs and transactional approvals.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const {randomUUID} = require('node:crypto')
const {chromium} = require('playwright')
const {main} = require('./history-fixture.cjs')

main(async ({call,wait,input,manifest,form,file,modelAnswer,base,cookies,calls}) => {
  const path = r => '/runs/' + r.id
  const target = (r,count=0) => ({id:r.id,revision:r.head,count})
  const check = (entry,decision='Correct',note='') => call('/checks',{targets:[entry],decision,note})
  const runBatch = async (pdfs,extras={}) => {
    const {runs,batch} = await call('/batches',manifest(pdfs.map((pdf,i)=>input(pdf,'Example '+i+'.pdf')),extras))
    for (const [i,r] of runs.entries()) await call(path(r)+'/upload',form(pdfs[i]),202)
    await wait(runs.at(-1).id,['complete','draft'],90000)
    const results = (await call('/batches/'+batch)).runs
    assert.ok(results.every(r=>r.head))
    return results
  }
  const save = async (run,change) => {
    const endpoint = path(run)+'/review'
    const review = (await call(endpoint)).data.rawReview
    change(review)
    return (await call(endpoint,{expected:run.head,review,requestId:randomUUID()})).run
  }
  const pdf = Buffer.from('%PDF-1.5\nFirst')
  const [first] = await runBatch([pdf])
  await call('/checks',{decision:'Correct',note:'',targets:[target(first)],filters:{api_key:'fixture'}},400)
  await check(target(first))
  const [frozen] = await call('/evaluations')
  assert.equal(frozen.members.length,1)
  assert.equal(frozen.members[0].check,'Correct')
  assert.equal(frozen.members[0].revision,first.head)
  assert.equal(frozen.members[0].prediction,first.versions[0].content)
  assert.equal(frozen.members[0].checkId,frozen.id)
  assert.equal(frozen.members[0].snapshot,first.snapshot.id)
  modelAnswer(true)
  const [draft] = await runBatch([pdf])
  assert.equal(draft.status,'draft')
  const repaired = await save(draft,x=>x.cfd_rates[1].max_tax_qty='2.5')
  await check(target(repaired))
  assert.deepEqual((await call('/evaluations'))[0].members,[])
  assert.deepEqual((await call('/evaluations')).at(-1),frozen)
  assert.deepEqual(await call('/evaluations',undefined,200,'other'),[])
  const summary = (await call('/evaluations?summary=true')).at(-1)
  assert.equal(summary.checkedCount,1)
  assert.equal(summary.members,undefined)
  assert.deepEqual(await call('/evaluations/'+frozen.id),frozen)
  await call('/evaluations/'+frozen.id,undefined,404,'other')
  console.log('PASS  Frozen 1/1 retains inputs and verdict after duplicate PDF, repair and corrected-answer check')

  const clause = 'The Maximum Special Tax shall increase by two percent (2%) each Fiscal Year.'
  const schedule = {
    backup_tax_flag:false,facts:{},rate_type_id:1,escalation_type_id:1,escalation_rate:'0.02',
    evidence:[{field_name:'escalation_type_id',page:1,quote:clause}],
    rates:[{max_tax_rate:'1124',max_tax_unit:'per unit',backup_tax_flag:false,facts:{},pattern:{},evidence:[]}]
  }
  fs.writeFileSync(file('model.json'),JSON.stringify({schedules:[schedule],issues:[]}))
  fs.writeFileSync(file('pdftotext'),'#!/bin/sh\necho "' + clause + ' ' + 'sample '.repeat(90)+'"\n')
  const runs = await runBatch(Array.from({length:37},(_,i)=>Buffer.from('%PDF-1.5\nFixed '+i)))
  const data = (await call(path(runs[0])+'/review')).data
  assert.equal(data.manifest.escalation_profile.supported,true,JSON.stringify(data.manifest.escalation_profile))
  const sample = runs.slice(0,35).map(r=>target(r,1))
  const targets = runs.slice(35).map(r=>target(r))
  const approval = {decision:'Batch approved',note:'',targets,sample,population:runs.map(r=>r.id)}
  for (const r of runs.slice(0,34)) await check(target(r))
  await call('/checks',{...approval,sample:sample.slice(0,34)},400)
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage()
    page.setDefaultTimeout(10000)
    const errors = []
    page.on('pageerror',e=>errors.push(e.message))
    page.on('dialog',d=>d.accept())
    await page.context().addCookies([{url:base,name:'mr_session',value:cookies.shared.split('=').slice(1).join('=')}])
    const click = selector => page.locator(selector).click()
    const tab = name => click('#workspace-tabs a[href="#'+name+'"]')
    const history = base+'/cfd-review.html?history=1'
    await page.goto(history+'#accuracy')
    await page.waitForSelector('#scores td:text-is("34 / 34")')
    assert.equal(await page.locator('#scores button').count(),0)
    await page.fill('#threshold','89')
    await page.waitForSelector('#simulation:text("3 of 39")')
    assert.equal(await page.locator('#scores button').count(),0)
    assert.equal((await call(path(runs[36]))).run.decisions.length,0)
    await check(target(runs[34]))
    const edited = await save(runs[0],x=>x.cfd_rates[0].max_tax_rate='1514')
    await check(target(edited),'Incorrect','Inspect the amended rule')
    await call('/checks',approval,409)
    sample[0].head=edited.head
    await call('/checks',{...approval,sample:[target(edited,1),...sample.slice(1)]},409)
    await check(target(runs[1],1),'Unsure')
    await call('/checks',approval,409)
    await check(target(runs[1],2),'Correct')
    sample[1].count=3
    await check(target(runs[36]),'Unsure')
    await call('/checks',approval,409)
    assert.equal((await call(path(runs[35]))).run.decisions.length,0)
    await check(target(runs[36],1),'Unchecked')
    await call('/checks',approval,409)
    await call('/groups/actions',{requestId:randomUUID(),action:'checked',members:[
      {run:runs[35].id,revision:runs[35].head,schedule:'S1',count:0}]})
    assert.deepEqual((await call(path(runs[35]))).run.decisions,[])
    console.log('PASS  34/34 remains below live threshold, slider previews only, stale sample and target rejected atomically')

    await page.reload()
    await page.waitForSelector('#scores td:text-is("35 / 35")')
    await page.waitForSelector('#scores button:text-is("Approve 2")')
    await click('#score-snapshots > summary')
    await page.getByText(/· 1 \/ 1 original manual checks · 1 unique PDF/).last().click()
    await page.waitForSelector('#score-snapshots button:text("'+first.id.slice(0,8)+'")')
    await click('#score-snapshots > summary')
    await click('#more-filters')
    assert.equal(await page.locator('#facets .filter-trigger').count(),11)
    const choose = async (key,value) => {
      const label = key==='method' ? 'Escalation' : 'Source check'
      await click('#facets .filter-trigger:has-text("'+label+'")')
      await page.check('#filter-'+key+' input[value="'+value+'"]')
      await page.keyboard.press('Escape')
    }
    await choose('method','Fixed percentage')
    await choose('method','Index')
    await choose('check','Page matched')
    assert.match(await page.innerText('#coverage'),/37 of 39/)
    await click('#sample')
    await page.waitForSelector('#audit-status:text("Unchecked")')
    assert.equal(await page.locator('#batch-files .batch-file:visible').count(),37)
    assert(await page.locator('#history-panel').isHidden())
    assert(await page.locator('#batch-files').evaluate(list=>{
      const filters=document.getElementById('facets')
      const top=filters.getBoundingClientRect().top
      const bounds=list.getBoundingClientRect()
      list.scrollTop=150
      return filters.getBoundingClientRect().bottom<=bounds.top && bounds.height<=innerHeight/2+1 &&
        list.scrollTop>0 && filters.getBoundingClientRect().top===top
    }),'Results should scroll inside the card below the filters')
    await tab('accuracy')
    await page.waitForSelector('#scores button:text-is("Approve 2")')
    const response = page.waitForResponse(r=>r.url().endsWith('/api/history/checks'))
    await click('#scores button')
    const saved = await response
    assert.equal(saved.status(),200,await saved.text())
    const decisions = await saved.json()
    assert.equal(decisions.length,2)
    assert.equal(decisions[0].evidence.checkedCount,35)
    assert.equal(decisions[0].evidence.scope,'Escalation only')
    assert.ok(decisions[0].evidence.lower>=0.90)
    assert.equal(decisions[0].evidence.sample.find(s=>s.id===edited.id).revision,runs[0].head)
    const latest = (await call('/evaluations'))[0]
    assert.equal(latest.members.length,37)
    assert.equal(latest.members.filter(m=>m.check==='Correct').length,35)
    assert.equal(latest.members.find(m=>m.id===edited.id).check,'Correct')
    assert.deepEqual(latest.filters.check,['Page matched'])
    assert.equal(latest.rules[0].minimum,null)
    await page.waitForSelector('#coverage:text("2 batch approved")')
    const [item] = await Promise.all([page.waitForEvent('download'),click('#export-audit')])
    const log = JSON.parse(fs.readFileSync(await item.path(),'utf8'))
    assert.equal(log.length,39)
    assert.equal(log.find(e=>e.id===edited.id).history[0].decision,'Incorrect')
    assert.equal(log.find(e=>e.id===first.id).evaluations[0].id,frozen.id)
    await click('#reset-filters')
    assert.match(await page.innerText('#coverage'),/39 of 39/)
    await page.waitForSelector('#scores tr:has-text("Duplicate PDF") td:text-is("0 / 0")')
    assert.equal(await page.locator('#sample').isDisabled(),true)
    assert.equal(calls(),39)
    assert.deepEqual(errors,[])
    console.log('PASS  35/35 original approval, grouped action isolation, random unchecked sampling, filters, reset and whole-account audit')
  } finally {await browser.close()}
}).catch(e=>{console.error(e);process.exitCode=1})
