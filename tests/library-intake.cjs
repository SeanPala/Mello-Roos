// Exercise the full picker and submit loop at library scale without thousands of model calls.
const assert=require('node:assert/strict')
const fs=require('node:fs')
const {main}=require('./review-browser.cjs')

main(async (page,base,{file,folder,modelAnswer})=>{
  const count=3101
  await page.goto(base+'/cfd-review.html?history=1')
  await page.waitForSelector('#open-library')
  await page.evaluate(count=>{
    const original=window.fetch
    const files=Array.from({length:count},(_,i)=>({relativePath:'County/'+i+' RMA.pdf'}))
    const stats=window.stats={identities:0,uploads:0,active:0,peak:0,outOfOrder:false}
    let runs
    window.fetch=async (path,opts)=>{
      if (path==='/api/library/scan?path=') return Response.json({files})
      if (path==='/api/history/batches') {
        const {items}=JSON.parse(opts.body)
        stats.items=items.length
        stats.manual=items[0].manualDebtId
        stats.last=items.at(-1).name
        runs=items.map((input,position)=>({input,position,id:String(position),batch:'fixture',status:'uploading'}))
        return Response.json({batch:'fixture',runs})
      }
      if (!path.startsWith('/api/history/library-identity?') && !path.endsWith('/upload')) return original(path,opts)
      stats.peak=Math.max(stats.peak,++stats.active)
      await Promise.resolve()
      stats.active--
      if (path.endsWith('/upload')) {
        const run=runs[stats.uploads++]
        if (path!=='/api/history/runs/'+run.position+'/upload') stats.outOfOrder=true
        if (opts.body.has('pdf')) stats.local=opts.body.get('pdf').name
        return Response.json({...run,pdf:run.input.digest,status:'complete'})
      }
      stats.identities++
      const relative=new URL(path,location.origin).searchParams.get('path')
      if (stats.identities===1) return Response.json({}, {status:503})
      if (relative===files[1].relativePath) return Response.json({}, {status:400})
      return Response.json({digest:'A'.repeat(64)})
    }
  },count)
  await page.setInputFiles('#pdf-files',{name:'Local.pdf',mimeType:'application/pdf',buffer:Buffer.from('%PDF-1.6')})
  await page.click('#open-library')
  await page.click('#library-add-all')
  await page.waitForSelector('#library-selection-status:has-text("3102 selected")')
  await page.locator('#library-selection input').first().fill('718')
  await page.click('#library-extract')
  await page.waitForSelector('#progress:has-text("unreadable")')
  assert.deepEqual(await page.evaluate(()=>window.stats),{
    identities:count+1,uploads:count,active:0,peak:1,outOfOrder:false,items:count,
    manual:718,last:'Local.pdf',local:'Local.pdf'
  })
  assert.equal(await page.innerText('#extract'),'Process 1 PDF')
  assert.match(await page.innerText('#library-selection'),/County\/1 RMA.pdf/)
  console.log('PASS  3,101 library PDFs, one request at a time, transient retry, unreadable source retained and local upload preserved')

  modelAnswer(false)
  const pdf=Buffer.from('%PDF-1.6\nOffline library test')
  fs.writeFileSync(file(folder+'/C RMA.pdf'),pdf)
  await page.reload()
  await page.click('#open-library')
  await page.click('#library-add-all')
  await page.fill('#library-selection input','765')
  await page.click('#library-extract')
  await page.waitForSelector('#review:not([hidden])')
  assert.equal(JSON.parse(await page.inputValue('#review-json')).cfd_schedules[0].debt_id,765)
  console.log('PASS  Unmatched shared library PDF extracted with a manual Debt ID')

  const answer=JSON.parse(fs.readFileSync(file('model.json')))
  answer.schedules.push({...structuredClone(answer.schedules[0]),rate_type_id:2})
  fs.writeFileSync(file('model.json'),JSON.stringify(answer))
  await page.goto(base+'/cfd-review.html')
  await page.setInputFiles('#pdf-files',{name:'Mixed.pdf',mimeType:'application/pdf',buffer:pdf})
  await page.click('#extract')
  await page.waitForSelector('#progress:has-text("2 ready")')
  await page.reload()
  const rows=page.locator('#batch-files .batch-file')
  await rows.nth(1).waitFor()
  const purposes=[]
  for (const row of await rows.all()) {
    await row.locator('button:text-is("Review")').click()
    const schedules=JSON.parse(await page.inputValue('#review-json')).cfd_schedules
    assert.equal(schedules.length,1)
    purposes.push(schedules[0].rate_type_id)
    assert.match(await page.getAttribute('#open-source-pdf','href'),/^blob:/)
    assert.equal(await page.inputValue('#result-debt-id'),'')
    if (purposes.length===2) {
      await page.fill('#result-debt-id',String(9100+purposes[0]))
      await page.click('#confirm-debt')
      await page.waitForSelector('#debt-error:has-text("already assigned")')
    }
    const debt=9100+schedules[0].rate_type_id
    await page.fill('#result-debt-id',String(debt))
    await page.click('#confirm-debt')
    await page.waitForSelector('#result-debt strong:has-text("'+debt+'")')
  }
  assert.deepEqual(purposes.sort(),[1,2])
  await page.click('#approve-result')
  await page.waitForSelector('#approve-result:text("Undo result approval")')
  await page.reload()
  await rows.nth(1).waitFor()
  assert.equal(await rows.filter({hasText:'Result approved'}).count(),1)
  for (const row of await rows.all()) {
    await row.locator('button:text-is("Review")').click()
    const [schedule]=JSON.parse(await page.inputValue('#review-json')).cfd_schedules
    assert.equal(schedule.debt_id,9100+schedule.rate_type_id)
  }
  console.log('PASS  Unbound mixed PDF retains distinct reviews and manual Debt IDs after reload')
  answer.schedules[0].rates[1].max_tax_qty='Parcel acreage'
  fs.writeFileSync(file('model.json'),JSON.stringify(answer))
  await page.setInputFiles('#pdf-files',{name:'Repair.pdf',mimeType:'application/pdf',buffer:pdf})
  await page.click('#extract')
  await page.click('.batch-file:has(.draft-status) button:text-is("Review")')
  const calls=fs.readFileSync(file('model.calls'),'utf8')
  await page.click('#repair-edit')
  await page.fill('#repair-value','2.5')
  await page.click('#repair-submit')
  await page.waitForSelector('#progress:text("Corrections validated")')
  await page.reload()
  const repaired=rows.filter({hasText:'Repair.pdf'})
  await repaired.nth(1).waitFor()
  assert.equal(await repaired.count(),2)
  assert.equal(await repaired.filter({hasText:'Facilities'}).count(),1)
  assert.equal(await repaired.filter({hasText:'Services'}).count(),1)
  assert.equal(fs.readFileSync(file('model.calls'),'utf8'),calls)
  console.log('PASS  A repaired mixed draft splits once and both results survive reload')
}).catch(error=>{console.error(error);process.exitCode=1})
