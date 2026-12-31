const assert=require('node:assert/strict')
const {randomUUID}=require('node:crypto')
const {chromium}=require('playwright')
const {main}=require('./history-fixture.cjs')
const fs=require('node:fs')

main(async({base,credentials,cookies,call,wait,form,calls,stop,start,file})=>{
  const browser=await chromium.launch()
  const errors=[]
  const newReader=async(target)=>{
    const page=await browser.newPage()
    page.setDefaultTimeout(9000)
    page.on('pageerror',e=>errors.push(e.message))
    await page.goto(target)
    await page.fill('[name=name]',credentials.shared.name)
    await page.fill('[name=password]',credentials.shared.password)
    await Promise.all([page.waitForURL(url=>url.pathname!='/login.html'),page.click('#login button')])
    return page
  }
  const shared=base+'/cfd-review.html?history=1'
  const past=shared+'#past'
  const pdf=Buffer.from('%PDF-1.6\nDisposable review controls')
  const fixture={name:'Navigation.pdf',mimeType:'application/pdf',buffer:pdf}
  try {
    const first=await newReader(base+'/login.html?ReturnUrl='+encodeURIComponent('https://example.invalid/cfd-review.html?run=secret'))
    assert.equal(first.url(),base+'/')
    await first.goto(shared)
    await first.waitForSelector('#history-switch:not([hidden])')
    await first.setInputFiles('#pdf-files',fixture)
    // Lose both acknowledgements after the server durably creates the manifest.
    const tokens=[]
    await first.route('**/api/history/batches',async route=>{
      tokens.push(route.request().postDataJSON().submissionId)
      if (tokens.length>2) return route.continue()
      const reply=await route.fetch()
      assert.equal(reply.status(),200)
      await route.abort('failed')
    })
    await first.click('#extract')
    await first.waitForSelector('#progress:has-text("Failed to fetch")')
    assert.equal((await call('/runs')).length,1)
    await first.reload()
    await first.waitForSelector('#history-switch:not([hidden])')
    await first.setInputFiles('#pdf-files',fixture)
    await first.click('#extract')
    await first.waitForSelector('#review:not([hidden])')
    assert.equal(new Set(tokens).size,1)
    assert.equal(tokens.length,3)
    const [run]=await call('/runs')
    assert.equal((await call('/runs')).length,1)
    assert.equal(calls(),1)
    console.log('PASS  Local login return, lost batch acknowledgements across reload, one run and one extraction')

    const fixed=base+'/cfd-review.html?run='+run.id+'&revision='+run.head
    // Keep a second document running across refreshes without starting another extraction.
    const progressPage=await browser.newPage()
    await progressPage.context().addCookies([{name:'mr_session',value:cookies.shared.split('=')[1],url:base}])
    let polls=0
    await progressPage.route('**/api/history/runs?compact=true',async route=>{
      const response=await route.fetch()
      const [saved]=await response.json()
      const running={...saved,id:'status-control',head:null,status:'running',versions:[],
        input:{name:'Current '+(++polls)+'.pdf'}}
      await route.fulfill({response,json:[saved,running]})
    })
    await progressPage.route('**/api/history/runs/status-control',route=>route.fulfill({json:{}}))
    await progressPage.goto(fixed)
    const status=progressPage.locator('#batch-status')
    await status.waitFor()
    await progressPage.waitForFunction(()=>document.querySelector('#batch-status').textContent.includes('Current 2.pdf'))
    assert(await progressPage.locator('#history-panel').isHidden())
    assert(await progressPage.locator('#facets').isVisible())
    assert(await progressPage.locator('#batch-files .batch-file').isVisible())
    await progressPage.click('#view-batch')
    await progressPage.click('#history-panel details[open] summary')
    const next=polls+1
    await progressPage.locator('#history-panel article').filter({hasText:'Current '+next+'.pdf'}).waitFor({state:'attached'})
    assert.equal(await progressPage.locator('#history-panel details[open]').count(),0)
    await progressPage.close()
    console.log('PASS  Inline batch progress, single filtered result list and collapsed batch through polling')

    const profiles=await Promise.all([newReader(fixed),newReader(fixed)])
    const pages=[first,...profiles]
    await Promise.all(pages.map(p=>p.waitForSelector('#review:not([hidden])')))
    // Keep identical versions open. Only one writer can advance the original.
    const changes=await Promise.all(pages.map(async(page,i)=>{
      const review=JSON.parse(await page.inputValue('#review-json'))
      review.cfd_rates[0].max_tax_rate=String(1800+i)
      await page.click('#advanced-review-json summary')
      await page.fill('#review-json',JSON.stringify(review))
      const response=page.waitForResponse(r=>r.url().endsWith('/review')&&r.request().method()==='POST')
      await page.click('#validate-json')
      return (await response).status()
    }))
    assert.deepEqual(changes.slice().sort(),[200,409,409])
    for (const [i,page] of pages.entries()) if(changes[i]===409) {
      await page.waitForSelector('#history-dialog[open]')
      assert.match(await page.inputValue('#review-json'),new RegExp(String(1800+i)))
      await page.click('#close-history')
      await page.click('#discard-table-changes')
    }
    assert.equal((await call('/runs/'+run.id)).run.versions.length,2)
    console.log('PASS  Three signed-in browsers, one committed winner, both stale drafts retained')

    const legacyId=randomUUID()
    const request=await fetch(base+'/api/cfd-review',{method:'POST',headers:{
      Cookie:cookies.shared,Prefer:'respond-async','X-Extraction-Run':legacyId
    },body:form(pdf)})
    assert.equal(request.status,202)
    await first.goto(past)
    await first.waitForSelector('#history-search')
    const scope='cfd-baml:shared'
    await first.evaluate(async({scope,legacyId})=>{
      const file=new File(['%PDF-1.6\nDisposable review controls'],'Legacy.pdf',{type:'application/pdf'})
      await reviewStore.save(scope,{id:legacyId,pending:true,finishedAt:1},file)
      await reviewStore.save(scope,{id:'missing',pending:true,finishedAt:2},file)
    },{scope,legacyId})
    for(let attempt=0;attempt<80;attempt++){
      const result=await fetch(base+'/api/extract/'+legacyId+'/result',{headers:{Cookie:cookies.shared}})
      if (result.status===200) break
      assert.equal(result.status,202)
      assert.ok(attempt<79,'Legacy job did not reach completion')
      await new Promise(resolve=>setTimeout(resolve,100))
    }
    await first.getByText('Import existing history',{exact:true}).click()
    const button=first.getByText('Import into this account',{exact:true})
    await button.click()
    await first.waitForSelector('#history-detail:has-text("Pending job unresolved")')
    await first.waitForSelector('#history-detail:has-text("Imported")')
    await button.click()
    await first.waitForSelector('#history-detail:has-text("Already imported")')
    assert.equal((await call('/runs')).length,2)
    assert.equal(calls(),2)
    await first.evaluate(async({scope,legacyId})=>reviewStore.remove(scope,[legacyId,'missing']),{scope,legacyId})
    assert.equal((await call('/runs')).length,2)
    await first.click('#close-history')
    await first.fill('#history-search',run.id)
    assert.equal(await first.locator('#history-panel article').count(),1)
    await first.locator('#history-panel article button:text-is("Review")').click()
    await first.locator('#revision-bar button:text-is("Back to list")').click()
    assert.equal(await first.inputValue('#history-search'),run.id)
    assert.deepEqual(errors,[])
    console.log('PASS  Non-replaying pending-job import, second import, local deletion, filtered return')
    await stop()
    const missing=file('empty-restore')
    await assert.rejects(start({MELLOROOS_HISTORY_PATH:missing,MELLOROOS_HISTORY_READ_ONLY:'true'}),/exited/)
    assert.equal(fs.existsSync(missing+'/history-v1/history.db'),false)
    await start({MELLOROOS_HISTORY_READ_ONLY:'true'})
    await call('/runs/'+run.id+'/review')
    await call('/runs/'+run.id+'/action',{action:'stop'},503)
    await stop()
    await start()
    await wait(run.id)
    assert.equal(calls(),2)
    console.log('PASS  Incomplete restore fails closed, compatible reader, no replay on resuming')

    // A fresh tab can stop the server batch without expanding the document list.
    fs.writeFileSync(file('model'),'#!/bin/sh\nexec sleep 60\n')
    const monitor=await newReader(shared)
    await monitor.check('#multiple-pdfs')
    await monitor.setInputFiles('#pdf-files',['First','Second'].map(name=>({
      name:name+'.pdf',mimeType:'application/pdf',buffer:Buffer.from('%PDF-1.6\n'+name)
    })))
    await monitor.click('#extract')
    await monitor.waitForSelector('#batch-status:has-text("Running"):has-text("queued")')
    await monitor.reload()
    await monitor.waitForSelector('#stop-batch')
    const stopButton=monitor.getByRole('button',{name:'Stop batch',exact:true})
    assert.equal(await stopButton.count(),1)
    assert(await monitor.locator('#batch-progress').evaluate(bar=>
      bar.getBoundingClientRect().bottom<=document.getElementById('intake').getBoundingClientRect().top))
    await monitor.click('#view-batch')
    await monitor.waitForSelector('#history-panel details[open] .hist-item')
    assert.equal(await stopButton.count(),1)
    assert.equal(await monitor.locator('#history-panel').getByText('Stop batch',{exact:true}).count(),0)
    await monitor.click('#workspace-tabs a[href="#results"]')
    monitor.once('dialog',dialog=>dialog.dismiss())
    await monitor.click('#stop-batch')
    assert.equal((await call('/runs')).filter(r=>['running','queued'].includes(r.status)).length,2)
    monitor.once('dialog',dialog=>dialog.accept())
    await monitor.click('#stop-batch')
    await monitor.waitForSelector('#batch-status:has-text("2 stopped")')
    assert(await monitor.locator('#stop-batch').isHidden())
    assert.equal((await call('/runs')).filter(r=>r.status==='stopped').length,2)
    assert((await call('/runs/'+run.id)).run.head)
    console.log('PASS  Stop batch after reload, cancel confirmation, stop running and queued PDFs, keep saved review')
  } finally {await browser.close()}
}).catch(e=>{console.error(e);process.exitCode=1})
