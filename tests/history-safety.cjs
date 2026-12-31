// Regression checks for scoped SQL holds, untrusted imports, failed saves,
// account boundaries and browsing large histories without eager downloads.
const assert=require('node:assert/strict')
const {randomUUID}=require('node:crypto')
const {chromium}=require('playwright')
const fs=require('node:fs')
const {main}=require('./history-fixture.cjs')

main(async({base,cookies,call,wait,manifest,form,input,calls,file,start,stop})=>{
  const pdf=Buffer.from('%PDF-1.5\nReview safety')
  const {runs:[run,other]}=await call('/batches',manifest([input(pdf,'First.pdf'),input(pdf,'Second.pdf')]))
  const a='/runs/'+run.id
  await call(a+'/upload',form(pdf),202)
  await wait(run.id)
  await call('/runs/'+other.id+'/upload',form(pdf),202)
  await wait(other.id)
  const original=await call(a+'/review')
  const s='/summaries?ids='+run.id
  await call(s,undefined,404,'other')
  const [summary]=await call(s)
  assert.equal(summary.summary,true)
  assert.equal(summary.data.insertsSql,undefined)
  assert.equal(summary.data.sqlRows.cfd_rates[0].max_tax_rate,undefined)
  assert.deepEqual(summary.data.reviewContext.evidence,[])
  assert.equal(summary.run.events,undefined)
  assert.equal(summary.run.head,original.version.id)
  assert.equal((await call('/runs?compact=true'))[0].events,undefined)
  assert.deepEqual(await call('/runs?compact=true',undefined,200,'other'),[])
  const edit=(expected,review)=>({requestId:randomUUID(),expected,review})
  const revision=original.version.id
  const review=original.data.rawReview
  await call(a+'/review',edit(null,review),400)
  await call(a+'/review',edit(revision,{...review,account_password:'dummy'}),400)
  const [one,two]=review.cfd_rates
  const scope=one.rate_key
  const finding={action:'open',revision,scope,issue:'Check maximum tax',evidence:'Page 1, first row'}
  const {findings:[{id}]}=await call(a+'/findings',finding)
  const action=(action,revision,reason)=>call(a+'/findings',{action,id,revision,reason})
  await action('confirm',revision,'Independently compared with the original PDF')
  function held(data) {
    assert.equal(data.insertsSql,'')
    assert.equal(data.legacyInsertsSql,'')
  }
  held((await call(a+'/review')).data)
  held((await call(a+'/candidates/baseline')).result)
  assert.ok((await call('/runs/'+other.id+'/review')).data.insertsSql)
  two.max_tax_qty='6'
  const newer=await call(a+'/review',edit(revision,review))
  held(newer.data)
  assert.deepEqual(newer.run.events.at(-1).detail.sourceCheck.affectedRates,[two.rate_key])
  await assert.rejects(action('verify',newer.version.id,'Only edited a sibling'),/409/)
  one.max_tax_rate='1574'
  const saved=await call(a+'/review',edit(newer.version.id,review))
  await action('verify',saved.version.id,'Checked corrected class, amount and unit against PDF page 1')
  const released=await call(a+'/review')
  assert.ok(released.data.insertsSql)
  assert.ok(released.data.legacyInsertsSql)
  held(released.original)
  held((await call(a+'/review?revision='+revision)).data)
  assert.equal(released.run.findings[0].state,'resolved')
  review.cfd_schedules[0].escalation_index_period='M11'
  const changed=await call(a+'/review',edit(saved.version.id,review))
  const checks=changed.run.events.at(-1).detail.sourceCheck
  assert.equal(checks.affectedRates.length,3)
  assert.equal(checks.changedSchedules.length,1)
  console.log('PASS  Compact scoped summaries, both SQL schemas held, unrelated edits refused, dependent Rates rechecked')

  const legacy={id:'from-browser',data:{rawReview:{cfd_rate_schedules:[{}],cfd_rates:[{}]},
    legacyInsertsSql:'stale',InsertsSQL:'stale',verifiedDebtId:123},notes:['Original note']}
  const importItem=(item,status=200)=>{
    const upload=form()
    upload.append('record',JSON.stringify(item))
    return call('/import',upload,status)
  }
  await importItem({...legacy,pending:true},400)
  await importItem({...legacy,headers:{authorization:'fake'}},400)
  await importItem({...legacy,finishedAt:{}},400)
  const items=await Promise.all([importItem(legacy),importItem(legacy)])
  assert.equal(items.filter(i=>i.imported).length,1)
  const archive='/runs/'+items[0].id
  const archived=await call(archive+'/review')
  held(archived.data)
  assert.equal(archived.data.verifiedDebtId,null)
  assert.ok(archived.run.events.some(e=>e.kind==='Original browser notes'))
  await importItem({...legacy,notes:['Changed note']},409)
  await call(archive+'/review',edit(archived.version.id,review),400)
  console.log('PASS  Untrusted, pending, malformed and concurrent imports, preserved archives and repeat-safe conflicts')

  const browser=await chromium.launch()
  try {
    const ctx=await browser.newContext()
    await ctx.addCookies([{name:'mr_session',value:cookies.shared.split('=')[1],url:base}])
    const page=await ctx.newPage()
    const errors=[],reads=[]
    page.on('pageerror',e=>errors.push(e.message))
    page.on('request',r=>reads.push(r.url()))
    page.setDefaultTimeout(7000)
    await page.goto(base+'/cfd-review.html?history=1#past')
    await page.waitForSelector('#history-panel summary')
    assert.equal(reads.filter(s=>/\/(pdf|review)(\?|$)/.test(s)).length,0)
    await page.goto(base+'/cfd-review.html?run='+archived.run.id)
    await page.waitForSelector('#history-dialog[open]')
    assert.match(await page.innerText('#history-title'),/Archived review/)
    await page.click('#close-history')
    await page.goto(base+'/cfd-review.html?run='+run.id)
    await page.waitForSelector('#review:not([hidden])')
    const dirty=JSON.parse(await page.inputValue('#review-json'))
    dirty.cfd_rates[0].max_tax_rate='9182'
    await page.click('#advanced-review-json summary')
    await page.fill('#review-json',JSON.stringify(dirty))
    for (const id of ['download-csv','download-sql','download-json','download-rows'])
      assert.equal(await page.isDisabled('#'+id),true)
    await page.locator('#history-panel button:text-is("Review")').last().click()
    await page.waitForSelector('#progress:text("pending changes")')
    assert.match(await page.inputValue('#review-json'),/9182/)
    await stop()
    await start({MELLOROOS_HISTORY_RESERVE_BYTES:'999999999999999'})
    await page.click('#validate-json')
    await page.waitForSelector('#history-warning:not([hidden])')
    assert.match(await page.inputValue('#review-json'),/9182/)
    assert.ok(await page.isDisabled('#download-json'))
    assert.equal((await call(a)).run.head,changed.version.id)
    await stop()
    await start()
    let lost=true
    await page.route('**/api/history'+a+'/review',async route=>{
      if (route.request().method()!=='POST'||!lost) return route.continue()
      const response=await route.fetch()
      assert.equal(response.status(),200)
      lost=false
      await route.abort('failed')
    })
    await page.click('#validate-json')
    await page.waitForSelector('#progress:text("Failed to fetch")')
    await page.click('#validate-json')
    await page.waitForSelector('#progress:text("new review revision")')
    assert.equal((await call(a)).run.versions.length,changed.run.versions.length+1)
    assert.equal((await call(a+'/review')).data.rawReview.cfd_rates[0].max_tax_rate,'9182')
    assert.deepEqual(errors,[])
    console.log('PASS  Lazy lists, read-only archive, dirty switch, full-disk save and lost-response retry in Chromium')
    const object=hash=>file('state/history-v1/objects/'+hash)
    fs.renameSync(object(changed.run.pdf),object(changed.run.pdf)+'.lost')
    await page.reload()
    await page.waitForSelector('#revision-bar:has-text("Could not open the stored source")')
    assert.match(await page.inputValue('#review-json'),/9182/)
    assert.equal(calls(),2)
    assert.deepEqual(errors,[])
    console.log('PASS  Missing source warns while the saved review remains readable, zero re-extractions')
  } finally {await browser.close()}
}).catch(e=>{console.error(e);process.exitCode=1})
