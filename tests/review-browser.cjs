// Offline characterization of the existing CFD UI. See review-compatibility.md.
// Uses real UI, IndexedDB, workbook reader, web endpoints and exporter.
// Like tests/review_progress.py, substitute the PDF tools and model process.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { spawn, execFileSync } = require('node:child_process')
const { createInterface } = require('node:readline')
const { chromium } = require('playwright')

const web = path.resolve(__dirname, '../web')
const output = path.join(web, 'bin/Debug/net10.0')
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'review-baseline-'))
const file = name => path.join(root, name)
const folder = 'Sample/Docs/Example/CFD 2018-2'
const names = ['A RMA.pdf', 'B RMA.pdf', 'C RMA.pdf']
const localPDF = 'Sample RMA.pdf'

function fixtures() {
  fs.mkdirSync(file(folder), {recursive:true})
  // Minimal sheet in the format read by ActiveDebtListing. No client workbook.
  execFileSync('python3', ['-c', String.raw`
import sys, zipfile
rows = [('DebtId','DocumentLink'), (1421,'A'), (1422,'B'), (1423,'B')]
sheet = '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>'
for n, (debt, doc) in enumerate(rows, 1):
    link = doc if n == 1 else f"office/CA/{sys.argv[1]}/{doc} RMA.pdf"
    sheet += f'<row r="{n}"><c r="A{n}" t="str"><v>{debt}</v></c><c r="B{n}" t="str"><v>{link}</v></c></row>'
with zipfile.ZipFile("listing.xlsx", "w") as out:
    out.writestr("xl/worksheets/sheet1.xml", sheet + "</sheetData></worksheet>")
`,folder], {cwd:root})
  const tools = {
    pdfinfo: 'echo "Pages: 1"',
    pdftotext: 'echo "Each July 1 based on December CPI. Maximum tax 1124 per unit. ' + 'sample '.repeat(75) + '"',
    model: 'echo call >> "$0.calls"\ncat "$0.json"'
  }
  for(const [name, body] of Object.entries(tools)) fs.writeFileSync(file(name), '#!/bin/sh\n'+body+'\n', {mode:0o700})
}

function modelAnswer(draft) {
  const rate = {max_tax_rate:'1124', max_tax_unit:'per unit', backup_tax_flag:false, facts:{}, pattern:{}, evidence:[]}
  const schedule = {
    backup_tax_flag:false, facts:{}, rate_type_id:1, escalation_type_id:12, escalation_index_period:'M12',
    evidence:[{field_name:'escalation_index_period',page:1,quote:'December CPI'}],
    rates:[rate,{...rate,max_tax_qty:draft?'Parcel acreage':'2.5'},rate]
  }
  fs.writeFileSync(file('model.json'), JSON.stringify({schedules:[schedule],issues:[]}))
}

const shared = process.argv.includes('--shared')
const navigation = {
  start: base => base + '/cfd-review.html' + (shared ? '?history=1' : ''),
  reopen: async page => {
    if (shared) await page.goto(new URL('/cfd-review.html?history=1#past',page.url()).href)
    await page.locator(shared ? '#history-panel button:text-is("Review")' : '#batch-files button:text-is("Review")').first().click()
  }
}
async function exercise(page, base) {
  page.setDefaultTimeout(8000)
  const errors = []
  page.on('pageerror', e=>errors.push(e.message))
  await page.setContent('<p>Each July 1 based on December CPI. Maximum tax 1124 per unit.</p>')
  const pdf = await page.pdf()
  for (const name of names) fs.writeFileSync(file(folder+'/'+name),pdf)
  await page.goto(navigation.start(base))
  const click = selector => page.locator(selector).click()
  const text = selector => page.locator(selector).innerText()
  async function download(selector) {
    const [item] = await Promise.all([page.waitForEvent('download', d=>/\.(json|csv|sql)$/i.test(d.suggestedFilename())),click(selector)])
    return fs.readFileSync(await item.path(),'utf8')
  }

  await click('#open-library')
  await click('#library-add-folder')
  await page.waitForSelector('#library-selection-status:text("3 selected")')
  const queue = page.locator('#library-selection .library-selection-row')
  assert.match(await queue.nth(0).innerText(),/Debt ID 1421/)
  assert.match(await queue.nth(1).innerText(),/Debt IDs 1422, 1423/)
  assert.equal(await text('#library-extract'),'Process 3 PDFs')
  const missing = queue.nth(2).locator('input')
  await missing.fill('-1')
  await click('#library-extract')
  assert(await missing.evaluate(input=>!input.checkValidity()))
  await missing.fill('987')
  await click('#close-library')
  await page.locator('#intake .library-selection-row button').first().click()
  assert.equal(await text('#extract'),'Process 2 PDFs')
  await click('#open-library')
  await click('#library-entries .batch-file:has-text("Sample") button')
  await page.waitForSelector('#library-path:has-text("Sample")')
  await click('#library-add-all')
  await page.waitForSelector('#library-selection-status:text("3 selected")')
  assert.equal(await queue.nth(1).locator('input').inputValue(),'987')
  await click('#close-library')
  console.log('PASS  Entire library, deduplication, remove, multiple IDs and optional manual Debt ID')

  const settings=shared?'#workflows':'#orchestration'
  const picker=page.locator('#pdf-files')
  const local={name:localPDF,mimeType:'application/pdf',buffer:pdf}
  assert(await picker.isVisible() && await picker.isEnabled())
  assert.equal(await picker.evaluate(input=>input.multiple),false)
  if (shared) {
    const tabs=await page.locator('#workspace-tabs a:visible').allTextContents()
    assert.deepEqual(tabs.slice(0,2),['New extraction','Workflows'])
    assert(!tabs.includes('Orchestration'))
    await page.check('#multiple-pdfs')
    await picker.setInputFiles([local,{...local,name:'Second.pdf'}])
    assert.match(await text('#selection-summary'),/2 local PDFs.*3 library PDFs/)
    assert.equal(await text('#extract'),'Process 5 PDFs')
    await queue.nth(3).locator('input').fill('654')
    await queue.nth(4).locator('button').click()
    assert.equal(await text('#extract'),'Process 4 PDFs')
    assert.equal(await queue.nth(3).locator('input').inputValue(),'654')
    await click('#clear-local')
    await page.uncheck('#multiple-pdfs')
    await click('#clear-library')
  }
  await picker.setInputFiles(local)
  await click('#workspace-tabs a[href="'+settings+'"]')
  if (shared) {
    await page.waitForSelector('#wf-canvas .wf-tile')
    assert(await page.locator('#wf-next').isHidden())
    await click('#wf-batch-settings > summary')
    assert(await page.locator('#wf-next').isVisible())
    assert(await page.locator('#threshold').isHidden())
    await page.evaluate(()=>{location.hash='orchestration'})
    await page.waitForFunction(()=>location.hash==='#workflows')
    assert.equal(await page.locator('#workspace-tabs [aria-current]').innerText(),'Workflows')
  }
  await page.fill('#model','offline-test')
  await click('#reset-model')
  assert.equal(await page.inputValue('#model'),await page.locator('#model').evaluate(e=>e.defaultValue))
  await click('#workspace-tabs a[href="#results"]')
  modelAnswer(false)
  assert.match(await text('#selection-summary'), /Local PDF/)
  assert.equal(await text('#extract'),'Process 1 PDF')
  await click('#extract')
  await page.waitForSelector('#review:not([hidden])')
  assert.match(await page.getAttribute('#open-source-pdf','href'),/^blob:/)
  assert.match(await text('#evidence'),/December CPI/)
  const categories=await page.locator('#facets .filter-trigger').allTextContents()
  for (const label of ['Escalation','Parcel allocation','Levy purpose','Areas','Classes','Tax basis',
                       'Zone or area','Rate selector','Calculation type','Source check','Model']) {
    assert(categories.includes(label), 'Missing filter '+label)
  }
  await click('#facets .filter-trigger:text-is("Escalation")')
  await page.check('#filter-method input[value="Index"]')
  await page.keyboard.press('Escape')
  await click('#review-rules summary')
  await page.selectOption('#rule-mode','always')
  await click('#save-rule')
  assert.match(await text('#review-requirement'),/Review optional/)
  assert.match(await text('#audit-status'),/Unchecked/)
  await click('#saved-rules .row:has-text("Index") button')
  assert.match(await text('#review-requirement'),/Review required/)
  await click('#workspace-tabs a[href="'+(shared?'#accuracy':settings)+'"]')
  await page.fill('#threshold','89')
  assert.equal(await text('#threshold-label'),'89%')
  if (!shared) await click('#workspace-tabs a[href="#accuracy"]')
  assert.match(await text('#facets'),/Escalation · Index/)
  assert.match(await text('#scores'),/0 \/ 0/)
  await click('#sample')
  await click('[data-verdict="Incorrect"]')
  assert.match(await text('#audit-status'),/explain the error/)
  await click('[data-verdict="Correct"]')
  await page.waitForSelector('#next-review')
  assert.match(await text('#audit-status'),/^Correct ·/)
  assert(await page.isDisabled('#next-review'))
  assert.match(await text('#next-review-status'),/No more unchecked/)
  await click('#workspace-tabs a[href="#accuracy"]')
  assert.match(await text('#scores'),/1 \/ 1/)
  const log=JSON.parse(await download('#export-audit'))
  assert.equal(log[0].history.at(-1).decision,'Correct')
  assert.equal(log[0].prediction.rules[0].fields.escalation_index_period,'M12')
  await click('#workspace-tabs a[href="#results"]')
  console.log('PASS  Model reset, upload, evidence, filters, optional routing, preview, sampling, score and log')

  await page.selectOption('#table-choice','cfd_rates')
  const cell=page.locator('td[title="Double-click to edit max_tax_rate"]').first()
  async function edit(value) {
    await cell.dblclick()
    await cell.locator('input').fill(value)
    await cell.locator('input').press('Enter')
    assert(await page.isDisabled('#download-sql'))
  }
  await edit('500')
  await click('#discard-table-changes')
  assert.equal(await cell.innerText(),'1124')
  await edit('1127')
  await click('#apply-table-changes')
  await page.waitForSelector('#download-sql:enabled')
  const json=JSON.parse(await page.inputValue('#review-json'))
  assert.equal(String(json.cfd_rates[0].max_tax_rate),'1127')
  json.cfd_rates[0].max_tax_rate='1129'
  await click('#advanced-review-json summary')
  await page.fill('#review-json',JSON.stringify(json))
  await click('#validate-json')
  await page.waitForSelector('#table-view td:text-is("1129")')
  const review=JSON.parse(await download('#download-json'))
  const rows=JSON.parse(await download('#download-rows'))
  assert.equal(review.cfd_rates[0].schedule_key,review.cfd_schedules[0].schedule_key)
  assert.equal(rows.cfd_rates[0].cfd_schedule_id,rows.cfd_schedules[0].cfd_schedule_id)
  assert.equal(String(rows.cfd_rates[0].max_tax_rate),'1129')
  assert.match(await download('#download-csv'),/source_file_path[\s\S]*1129/)
  assert.match(await download('#download-sql'),/1129/)
  await page.reload()
  await navigation.reopen(page)
  await page.waitForSelector('#review:not([hidden])')
  assert.equal(JSON.parse(await page.inputValue('#review-json')).cfd_rates[0].max_tax_rate.toString(),'1129')
  await click('#workspace-tabs a[href="#accuracy"]')
  const saved=JSON.parse(await download('#export-audit'))[0]
  assert.deepEqual(saved.prediction,log[0].prediction)
  if (shared) {
    assert.equal(saved.history.length,0)
    assert.deepEqual(saved.decisions[0],log[0].decisions[0])
    assert.equal(saved.versions.length,3)
  } else assert.deepEqual(saved.history[0],log[0].history[0])
  await click('#workspace-tabs a[href="#results"]')
  console.log('PASS  Discard, table and JSON edits, linked rows, CSV, SQL preview, browser restore')

  modelAnswer(true)
  await click('#open-library')
  await page.check('#library-path-toggle')
  await page.fill('#library-filepath','U:/'+folder+'/'+names[2])
  await click('#library-lookup')
  await page.waitForSelector('#library-path-status:text("Selected")')
  await click('#library-extract')
  await click('.batch-file:has(.draft-status) button:text-is("Review")')
  const original=JSON.parse(await download('#repair-download'))
  assert.equal(original.cfd_rates[1].max_tax_qty,'Parcel acreage')
  await click('#repair-edit')
  await page.fill('#repair-value','2.5')
  await click('#repair-submit')
  await page.waitForSelector('#progress:text("Corrections validated")')
  assert.equal(JSON.parse(await page.inputValue('#review-json')).cfd_rates.length,3)
  const repaired=JSON.parse(await download('#download-rows'))
  assert.equal(String(repaired.cfd_rates[1].max_tax_qty),'2.5')
  // Observe the current duplicate policy without making it a requirement for future experiments.
  await click('#workspace-tabs a[href="#accuracy"]')
  console.log('Same PDF submitted again, visible score group:',(await page.locator('#scores td').allTextContents()).join(' | '))
  assert.equal(fs.readFileSync(file('model.calls'),'utf8').trim().split('\n').length,2)
  if (!shared) {
    await click('#workspace-tabs a[href="#results"]')
    await page.locator('#batch-files button:text-is("Review")').first().click()
    await page.waitForSelector('#next-review:enabled')
    await page.fill('#audit-note','Unsaved note')
    assert(await page.isDisabled('#next-review'))
    await page.fill('#audit-note','')
    await click('[data-verdict="Unchecked"]')
    await page.waitForSelector('#next-review',{state:'hidden'})
    await click('[data-verdict="Correct"]')
    await page.waitForSelector('#next-review:enabled')
    await click('#next-review')
    assert.match(await text('#review-title'),/C RMA\.pdf/)
    assert.match(await text('#audit-status'),/Unchecked/)
    await click('[data-verdict="Unsure"]')
    await page.waitForSelector('#next-review-status:has-text("No more")')
    console.log('PASS  Browser queue protects an unsaved note, respects reset and advances to a repaired RMA')
  }
  assert.deepEqual(errors,[])
  console.log('PASS  Unbound direct path, original draft, targeted repair and no repeat model call')
}

async function main(extra) {
  let server,browser
  try {
    assert(fs.existsSync(path.join(output,'MelloRoos.Web.dll')),'Run dotnet build web first')
    assert(!fs.existsSync(path.join(output,'cfd-review')),'Use a development build without the packed model client')
    fixtures()
    server=spawn('dotnet',[path.join(output,'MelloRoos.Web.dll'),'--urls','http://127.0.0.1:0'],{
      cwd:web, stdio:['ignore','pipe','inherit'],
      env:{PATH:root+path.delimiter+process.env.PATH,HOME:root,TMPDIR:root,
        MELLOROOS_HISTORY_PATH:file('history'), MELLOROOS_BAML_PATH:file('model'),MELLOROOS_RMA_LIBRARY_ROOT:root,
        MELLOROOS_DEBT_LISTING_PATH:file('listing.xlsx'),MELLOROOS_CLIENTS_PATH:file('clients.json'),
        MELLOROOS_DEBT_LOOKUP:'workbook',MELLOROOS_WEB_REQUIRE_LOGIN:'false',OPENAI_API_KEY:'offline-test',
        Logging__LogLevel__Default:'Warning','Logging__LogLevel__Microsoft.Hosting.Lifetime':'Information'}
    })
    const base=await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(new Error('Local web app startup timed out')),15000)
      const lines=createInterface({input:server.stdout})
      lines.on('line',line=>{
        const address=line.match(/Now listening on: (http:\/\/127\.0\.0\.1:\d+)/)
        if(address){clearTimeout(timer);resolve(address[1])}
      })
      server.once('exit',()=>{clearTimeout(timer);reject(new Error('Web app exited'))})
      server.once('error',reject)
    })
    browser=await chromium.launch()
    const page=await browser.newPage()
    try {await (extra || exercise)(page,base,{file,modelAnswer,folder,names,server,browser})}
    catch(error){console.error(await page.locator('#progress, #run-issues, #library-status, #repair-error').allTextContents());throw error}
  } finally {
    if(browser) await browser.close()
    if(server?.pid&&server.exitCode===null) {
      await new Promise(resolve=>{server.once('exit',resolve);server.kill()})
    }
    fs.rmSync(root,{recursive:true,force:true})
  }
}
module.exports = {main,fixtures,modelAnswer,file,folder,names,web,root,output}
if (require.main === module) main().catch(error=>{console.error(error);process.exitCode=1})
