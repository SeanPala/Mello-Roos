// Run against a disposable, authenticated history server. The BAML stub checks
// the pinned request arguments and returns saved replies without any network I/O.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const {chromium} = require('playwright')
const {main} = require('./history-fixture.cjs')
main(async ({base, cookies, call, start, stop, wait, file, input, manifest, form, calls}) => {
  const pdf = Buffer.from('%PDF-1.7\nOffline index control')
  const header = 'series_id,family,name,publisher,geography,population,frequency\n'
  const definition = 'Consumer Price Index for All Urban Consumers in Example County published by BLS.'
  const clause = 'The maximum special tax increases by the greater of the December CPI or 2%.'
  const quote = (field_name,quote) => ({page:1,field_name,quote})
  const answer = {
    value:{schedules:[{
      schedule_key:'S1', status:'governing_index',reason:'Confirm floor <img src=x onerror="window.bad=true">',
      escalation_type_id:11, escalation_rate_min:'0.02',
      evidence:[quote('escalation_type_id',clause),quote('escalation_rate_min','greater of the December CPI or 2%')],
      indices:[{family:'cpi',name:'Consumer Price Index',publisher:'BLS',geography:'Example County',
        population:'All Urban Consumers',period:'M12',candidate_series_ids:['TESTID'],
        evidence:[quote('definition',definition),quote('period','December CPI')]}]
    }]},
    usage:[{input:12,output:34}]
  }
  await stop()
  fs.writeFileSync(file('catalog.csv'),header+'TESTID,cpi,Consumer Price Index,BLS,Example County,All Urban Consumers,monthly\n')
  fs.writeFileSync(file('pdftotext'),'#!/bin/sh\necho "' + clause + ' ' + definition + ' ' + 'sample '.repeat(80) + '"\n')
  fs.writeFileSync(file('model.index.json'), JSON.stringify(answer))
  fs.writeFileSync(file('model'), '#!/usr/bin/env python3\n' + [
    'import sys, json',
    'with open(sys.argv[0]+".calls","a") as log: print("call", file=log)',
    'if sys.argv[2]=="RunIndex":',
    '    args=json.load(open(sys.argv[sys.argv.index("--json-args")+1][1:]))',
    '    assert "December CPI" in args["rma_text"]',
    '    assert json.loads(args["review_json"])["cfd_schedules"][0]["escalation_type_id"]==12',
    '    assert json.loads(args["catalog_json"])[0]["series_id"]=="TESTID"',
    '    print(open(sys.argv[0]+".index.json").read())',
    'else:',
    '    assert "ExtractCfdRateReview" in " ".join(sys.argv)',
    '    print(open(sys.argv[0]+".json").read())'
  ].join('\n') + '\n')
  await start({MELLOROOS_INDEX_CATALOG_PATH:file('catalog.csv')})
  const draft = await call('/workflows/draft',{kind:'workflow',name:'Check maximum',content:{
    primary:'baseline', nodes:[
      {id:'baseline',kind:'independent',inputs:[]},
      {id:'refine',kind:'index',inputs:['baseline']}
    ]
  }})
  const request = () => manifest([input(pdf)],{workflow:'draft:'+draft.id})
  const [run] = (await call('/batches',request())).runs
  const path = '/runs/' + run.id
  const frozen = await call(path+'/workflow')
  assert.match(frozen.catalog,/^[A-F0-9]{64}$/)
  fs.writeFileSync(file('catalog.csv'),header+'TESTID,cpi,Consumer Price Index,BLS,Example, County,All Urban Consumers,monthly\n')
  await call('/batches',request(),400)
  await call(path+'/upload',form(pdf),202)
  const finished = await wait(run.id,['complete','partial'])
  assert.equal(finished.status,'complete',finished.error)
  assert.equal(finished.versions.length,1)
  assert.equal(finished.candidates.length,2)
  assert.equal(calls(),2)
  const original = await call(path+'/review')
  const refined = await call(path+'/candidates/refine')
  assert.equal(original.data.sqlRows.cfd_schedules[0].escalation_type_id,12)
  assert.equal(refined.result.sqlRows.cfd_schedules[0].escalation_type_id,11)
  assert.equal(refined.result.sqlRows.cfd_schedules[0].escalation_series_id,'TESTID')
  assert.equal(refined.result.reviewContext.index_refinement.catalog,frozen.catalog)
  assert.ok(!refined.result.insertsSql.includes('index_refinement'))
  assert.deepEqual(refined.result.sqlRows.cfd_rates, original.data.sqlRows.cfd_rates)
  await call(path+'/candidates/refine',undefined,404,'other')
  await stop()
  await start()
  assert.deepEqual((await call(path+'/candidates/refine')).result,refined.result)
  console.log('PASS frozen series catalog, malformed CSV rejection, candidate-only result, isolated replay after restart')

  const browser = await chromium.launch()
  try {
    const page = await browser.newPage()
    page.setDefaultTimeout(8000)
    const errors = []
    page.on('pageerror', e => errors.push(e.message))
    const parts = cookies.shared.split('=')
    await page.context().addCookies([{name:parts[0],value:parts.slice(1).join('='),url:base}])
    await page.goto(base+'/cfd-review.html?run='+run.id)
    await page.locator('#revision-bar button:text-is("All activity")').click()
    await page.getByRole('button',{name:'Inspect Index review for Baseline'}).click()
    await page.getByText('Schedule S1 · Governing index',{exact:true}).click()
    const details = page.locator('details:has(> summary:text-is("Schedule S1 · Governing index"))')
    assert.match(await details.innerText(),/Catalog wording matches · TESTID/)
    assert.match(await details.innerText(),/Page 1 · Method/)
    assert.match(await details.innerText(),/Validated candidate/)
    assert.equal(await details.locator('img').count(),0)
    assert.deepEqual(errors,[])
    assert.equal(calls(),2)
    console.log('PASS index audit, proposal diff and catalog evidence render as text without model calls')
    await page.getByRole('button',{name:'Review proposed changes'}).click()
    await page.getByRole('checkbox',{name:/Schedule S1 · escalation_type_id/}).check()
    await page.getByRole('button',{name:'Preview selected changes'}).click()
    assert.match(await page.locator('dialog[open] p[role=alert]').innerText(),/dependent changes.*Floor/)
    await page.getByRole('checkbox',{name:/Schedule S1 · escalation_rate_min/}).check()
    await page.getByRole('button',{name:'Preview selected changes'}).click()
    const partial = JSON.parse(await page.getByLabel('Combined review').inputValue())
    assert.equal(partial.cfd_schedules[0].escalation_type_id,11)
    assert.equal(partial.cfd_schedules[0].escalation_rate_min,'0.02')
    assert.ok(!partial.cfd_schedules[0].escalation_series_id)
    assert.ok(partial.review_context.evidence.some(e=>e.field_name==='escalation_type_id' && e.quote===clause))
    assert.ok(!partial.review_context.evidence.some(e=>e.field_name==='escalation_series_id'))
    await page.getByRole('button',{name:'Select compatible changes'}).click()
    await page.getByRole('button',{name:'Preview selected changes'}).click()
    await page.getByRole('button',{name:'Validate and save selected changes'}).click()
    await page.getByText('Saved changes as a new review revision.',{exact:true}).waitFor()
    const after = await call(path+'/review')
    assert.equal(after.run.versions.length,2)
    assert.equal(after.data.sqlRows.cfd_schedules[0].escalation_series_id,'TESTID')
    assert.ok(after.data.reviewContext.evidence.some(e=>e.field_name==='escalation_series_id' && e.quote===definition))
    assert.ok(after.data.reviewContext.index_refinement.schedules[0].selected_fields.includes('escalation_series_id'))
    const saved = await call(path+'/review?revision='+original.version.id)
    assert.deepEqual(saved.data,original.data)
    assert.deepEqual(errors,[])
    assert.equal(calls(),2)
    console.log('PASS partial acceptance checks dependencies, preserves only selected evidence and leaves the fixed version intact')
  } finally {await browser.close()}
}).catch(e=>{console.error(e);process.exitCode=1})
