// Run against a disposable account and simulated PDFs only. Check downloaded bytes,
// not just the number on the export button.
const assert=require('node:assert/strict')
const fs=require('node:fs')
const path=require('node:path')
const {chromium}=require('playwright')
const {main}=require('./history-fixture.cjs')

main(async({base,cookies,call,wait,manifest,form,input,modelAnswer,calls})=>{
  async function batch(names) {
    const pdfs=names.map(name=>Buffer.from('%PDF-1.6\n'+(name==='North Copy'?'South Point':name)))
    const {runs}=await call('/batches',manifest(names.map((name,i)=>input(pdfs[i],name+'.pdf'))))
    for (const [i,run] of runs.entries()) {
      if (names[i]==='North Pending') continue // no saved revision
      const draft=names[i]==='North Draft'
      modelAnswer(draft)
      await call('/runs/'+run.id+'/upload',form(pdfs[i]),202)
      runs[i]=await wait(run.id,[draft?'draft':'complete'])
    }
    return runs
  }
  const [lake,hill,draft,pending,point]=await batch(['North Lake','North Hill','North Draft','North Pending','South Point'])
  const [grove]=await batch(['North Grove'])
  const [creek,copy,bay]=await batch(['North Creek','North Copy','South Bay'])
  await call('/checks',{targets:[{id:hill.id,revision:hill.head,count:0}],decision:'Correct',note:''})
  const findings='/runs/'+creek.id+'/findings'
  const {findings:[{id}]}=await call(findings,{action:'open',revision:creek.head,scope:'R1',
    issue:'Check maximum rate',evidence:'Page 1'})
  await call(findings,{action:'confirm',id,revision:creek.head,reason:'Compared with the PDF on page 1'})
  const before=await call('/runs'), initialCalls=calls()
  const browser=await chromium.launch()
  try {
    const page=await browser.newPage({viewport:{width:1440,height:960}})
    await page.context().addCookies([{name:'mr_session',value:cookies.shared.split('=')[1],url:base}])
    page.setDefaultTimeout(9000)
    const errors=[],requests=[]
    page.on('pageerror',e=>errors.push(e.message))
    page.on('request',request=>{
      if (request.url().includes('/sql-previews?')) requests.push(request.url())
    })
    const row=run=>page.locator('#overview-batches tr[data-batch="'+run.batch+'"]')
    const select=run=>row(run).locator('input[type=checkbox]')
    const shown=page.locator('#batch-files .batch-file:visible')
    const dialog=page.locator('#sql-preview-dialog')
    async function download(button) {
      await button.click()
      await page.waitForSelector('#save-sql-preview:enabled')
      if (process.env.PREVIEW_DIR && (await dialog.innerText()).includes('1 skipped')) {
        await dialog.screenshot({path:path.join(process.env.PREVIEW_DIR,'sql-preview.png')})
      }
      const [file]=await Promise.all([page.waitForEvent('download'),page.click('#save-sql-preview')])
      assert.match(file.suggestedFilename(),/\.sql$/i)
      const text=fs.readFileSync(await file.path(),'utf8')
      if (await dialog.isVisible()) await page.keyboard.press('Escape')
      await dialog.waitFor({state:'hidden'})
      return text
    }
    function containsOnly(sql,expected) {
      for (const run of before) {
        assert.equal(sql.includes(run.id),expected.some(r=>r.id===run.id),run.input.name)
        if (expected.some(r=>r.id===run.id) && run.head) assert(sql.includes(run.head),run.input.name)
      }
    }

    await page.goto(base+'/cfd-review.html?history=1#needs')
    await select(lake).waitFor()
    await page.selectOption('#queue','')
    assert.equal(await shown.count(),8)
    await select(lake).check()
    await select(creek).check()
    await page.click('#refresh-overview')
    await page.waitForSelector('#refresh-overview:enabled')
    assert.equal(await shown.count(),7)
    assert.equal(await requests.length,0)
    if (process.env.PREVIEW_DIR) {
      for (const [width,height] of [[390,844],[1440,960]]) {
        await page.setViewportSize({width,height})
        assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
        await page.screenshot({path:path.join(process.env.PREVIEW_DIR,'overview-'+width+'.png'),fullPage:true})
      }
    }
    await page.selectOption('#overview-status','Correct')
    assert.equal(await shown.count(),1)
    assert.match(await shown.innerText(),/North Hill/)
    await page.selectOption('#overview-status','held')
    assert.equal(await shown.count(),1)
    assert.match(await shown.innerText(),/North Creek[\s\S]*SQL on hold/)
    await shown.getByRole('button',{name:'Review',exact:true}).click()
    await page.waitForSelector('#download-sql:text-is("Download SQL preview")')
    const individual=await download(page.locator('#download-sql'))
    containsOnly(individual,[creek])
    assert.match(individual,/SQL HOLD/)
    assert.match(individual,/INSERT INTO/)
    await page.locator('#revision-bar button:text-is("Back to list")').click()
    await select(lake).waitFor()
    assert.equal(await page.inputValue('#overview-status'),'held')
    await page.selectOption('#overview-status','')
    await shown.filter({hasText:draft.input.name}).getByRole('button',{name:'Review',exact:true}).click()
    const draftSql=await download(page.locator('#repair-sql'))
    containsOnly(draftSql,[draft])
    assert.match(draftSql,/OPENJSON/i)
    assert.doesNotMatch(draftSql,/INSERT INTO/i)
    await page.click('#repair-close')
    // The draft opens on the extraction page. Return to the selected batches.
    await page.click('#workspace-tabs a[href="#needs"]')
    await select(lake).waitFor()
    await page.selectOption('#queue','required')
    assert.equal(await shown.count(),5)
    await page.fill('#overview-search','North')
    assert.equal(await shown.count(),3)
    await page.click('#more-filters')
    await page.click('#facets .filter-trigger:text-is("Source check")')
    await page.check('#filter-check input[value="Page not verified"]')
    await page.keyboard.press('Escape')
    assert.equal(await shown.count(),2)
    assert.equal(await shown.filter({hasText:'North Creek.pdf'}).count(),1)
    assert.equal(await shown.filter({hasText:'North Lake.pdf'}).count(),1)
    assert(!(await select(grove).isChecked()))

    await page.route('**/api/history/sql-previews?*',route=>route.fulfill({
      status:503,json:{error:'Preview unavailable'}
    }),{times:1})
    await page.click('#filtered-sql')
    await dialog.locator('[role=alert]:has-text("Preview unavailable")').waitFor()
    assert(await page.isDisabled('#save-sql-preview'))
    await page.keyboard.press('Escape')
    await dialog.waitFor({state:'hidden'})
    const filtered=await download(page.locator('#filtered-sql'))
    containsOnly(filtered,[lake,creek])
    assert.match(filtered,/hold|held/i)
    assert.equal(filtered.match(/INSERT INTO \[dbo\]\.\[cfd_schedules\]/g)?.length,2)
    assert.match(filtered,/^GO\s*$/m)
    const whole=await download(row(lake).locator('.batch-sql'))
    containsOnly(whole,[lake,hill,draft,pending,point])
    assert.match(whole,/uploading/i)
    assert.match(whole,/3 scripts need a Debt ID/)
    assert.equal(whole.match(/DECLARE @actor_party_id int = NULL;/g)?.length,3)
    assert.match(whole,/OPENJSON/i)
    assert.equal(whole.match(/INSERT INTO \[dbo\]\.\[cfd_schedules\]/g)?.length,3)
    assert.deepEqual(await call('/runs'),before)
    assert.equal(calls(),initialCalls)
    console.log('PASS  Filtered and whole-batch SQL, held inserts, draft rows and skipped uploads without changing reviews')

    // The middle batch has a matching unchecked document. Next must skip over it.
    await shown.filter({hasText:'North Creek.pdf'}).getByRole('button',{name:'Review',exact:true}).click()
    await page.waitForSelector('#review-title:has-text("North Creek.pdf")')
    await page.click('[data-verdict="Correct"]')
    await page.click('#next-review:enabled')
    await page.waitForSelector('#review-title:has-text("North Lake.pdf")')
    await page.locator('#revision-bar button:text-is("Back to list")').click()
    await select(lake).waitFor()
    assert(await select(lake).isChecked() && await select(creek).isChecked())
    assert.equal(await page.inputValue('#overview-search'),'North')
    assert.equal(await page.inputValue('#queue'),'required')
    assert(await page.isChecked('#filter-check input[value="Page not verified"]'))
    assert.equal(await shown.count(),1)
    await page.click('#all-batches')
    assert.equal(await shown.count(),2)
    assert.equal(await shown.filter({hasText:grove.input.name}).count(),1)
    await page.fill('#overview-search','No such document')
    assert.equal(await shown.count(),0)
    assert(await page.isDisabled('#filtered-sql'))
    await page.goto(base+'/cfd-review.html?batch='+creek.batch)
    const past=await download(page.locator('#history-panel .batch-sql'))
    containsOnly(past,[creek,copy,bay])
    assert.equal(calls(),initialCalls)
    assert.deepEqual(errors,[])
    console.log('PASS  Selected batches, search and filters survive Next and Back, all batches restored, past batch SQL')
  } finally {await browser.close()}
}).catch(e=>{console.error(e);process.exitCode=1})
