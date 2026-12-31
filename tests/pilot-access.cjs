// Disposable accounts, SQLite and local executables from the history fixture.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const {chromium} = require('playwright')
const {main} = require('./history-fixture.cjs')

main(async ({base, cookies, call, start, stop, admin, input, manifest, form, file, calls, wait, delay}) => {
  const get = (path, as) => fetch(base+path, {headers: as ? {Cookie:cookies[as]} : {}, redirect:'manual'})
  async function flags(as, historyEnabled, admin, historyReadOnly=false) {
    const response = await get('/api/me',as)
    assert.equal(response.status,200)
    assert.match(response.headers.get('cache-control'),/no-store/)
    const me = await response.json()
    assert.equal(me.historyEnabled,historyEnabled)
    assert.equal(me.admin,admin)
    assert.equal(me.historyReadOnly,historyReadOnly)
    assert.equal(me.lookupSource,'workbook')
  }
  const restart = async options => {
    await stop()
    await start(options)
  }
  await flags('shared',true,false)
  await flags('other',true,false)
  assert.equal((await get('/admin.html','shared')).status,403)
  assert.equal((await get('/api/admin/diagnostics')).status,401)
  const pdf = Buffer.from('%PDF-1.7\nPilot access fixture')
  const submission = manifest([input(pdf)])
  const original = fs.readFileSync(file('model'))
  fs.writeFileSync(file('model'),'#!/bin/sh\necho call >> "$0.calls"\nexec sleep 3\n')
  const {runs:[excluded]} = await call('/batches',submission,200,'other')
  const path = '/runs/'+excluded.id
  await call(path+'/upload',form(pdf),202,'other')
  for (let i=0;i<100 && !calls();i++) await delay(75)
  assert.equal(calls(),1)
  await stop('SIGKILL')
  fs.writeFileSync(file('model'),original)

  // Keep the existing cookies. An operator can be outside the pilot.
  const pilot = {MELLOROOS_HISTORY_ACCOUNTS:' guest, ShArEd ', MELLOROOS_ADMIN_ACCOUNTS:' OTHER '}
  await start(pilot)
  await flags('shared',true,false)
  await flags('other',false,true)
  await call('/status',undefined,401,null)
  for (const route of ['/status','/runs',path,path+'/pdf',path+'/text',path+'/workflow',
                       '/workflows','/comparisons','/evaluations','/library-identity']) {
    await call(route,undefined,403,'other')
  }
  for (const route of ['/batches',path+'/upload',path+'/action',path+'/review',
                       '/import','/workflows/preview','/groups/actions','/comparisons']) {
    await call(route,{},403,'other')
  }
  const malformed = await fetch(base+'/API/History/workflows/preview/',{
    method:'POST',headers:{Cookie:cookies.other,'Content-Type':'application/json'},body:'{'
  })
  assert.equal(malformed.status,403)
  assert.match(malformed.headers.get('cache-control'),/no-store/)
  for (const route of ['/admin.html','/ADMIN.HTML/','/api/admin/diagnostics']) {
    assert.equal((await get(route,'shared')).status,403)
  }
  assert.equal((await get('/admin.html','other')).status,200)
  assert.equal((await get('/api/library','other')).status,200)
  await call(path,undefined,404)
  const {runs:[allowed]} = await call('/batches',submission)
  await call('/runs/'+allowed.id+'/upload',form(pdf),202)
  await wait(allowed.id)
  assert.equal(calls(),2)
  console.log('PASS  Pilot and admin lists apply to existing sessions, all history routes and worker recovery')

  const browser = await chromium.launch()
  try {
    const errors = [], historyRequests = []
    async function pageFor(as) {
      const page = await browser.newPage()
      page.setDefaultTimeout(7000)
      await page.context().addCookies([{name:'mr_session',value:cookies[as].split('=')[1],url:base}])
      page.on('pageerror',error=>errors.push(error.message))
      page.on('request',r=>{if (r.url().includes('/api/history')) historyRequests.push(r.url())})
      return page
    }
    const page = await pageFor('other')
    const review = base+'/cfd-review.html'
    for (const query of ['?history=1#workflows','?run='+excluded.id,'?batch='+excluded.batch]) {
      await page.goto(review+query)
      await page.waitForSelector('#progress:has-text("unavailable for this account")')
      assert.equal(await page.isVisible('#workspace-tabs'),false)
      assert.equal(await page.isVisible('#extract'),false)
      assert.equal(await page.getAttribute('#admin-link','href'),'/admin.html')
      assert.ok(await page.isVisible('#admin-link'))
    }
    await page.click('#history-switch')
    await page.waitForSelector('#extract')
    assert.equal(page.url(),review)
    assert.equal(await page.isVisible('#history-switch'),false)
    assert.equal(await page.innerText('#settings-tab'),'Orchestration')
    await page.click('#admin-link')
    await page.waitForSelector('#sections:has-text("workflow-tools")')
    const details = await page.innerText('#sections')
    for (const field of ['Worker','Backup','Free space']) assert.ok(details.includes(field))
    for (const privateValue of [excluded.id,allowed.id,file('state'),'test-key']) {
      assert.ok(!details.includes(privateValue))
    }
    await page.context().clearCookies()
    await page.click('#refresh')
    await page.waitForSelector('#status:has-text("unavailable")')
    assert.equal(await page.innerText('#sections'),'')
    await page.context().addCookies([{name:'mr_session',value:cookies.other.split('=')[1],url:base}])
    await page.route('**/api/me',r=>r.fulfill({status:503}))
    await page.goto(review+'?history=1')
    await page.waitForSelector('#progress:has-text("verify your account")')
    assert.equal(await page.isVisible('#extract'),false)
    assert.equal(await page.isVisible('#admin-link'),false)
    assert.deepEqual(historyRequests,[])
    const reviewer = await pageFor('shared')
    await reviewer.goto(review)
    await reviewer.waitForSelector('#history-switch:has-text("Open shared history")')
    assert.equal(await reviewer.isVisible('#admin-link'),false)
    await reviewer.click('#history-switch')
    await reviewer.waitForSelector('#settings-tab:has-text("Workflows")')
    assert.deepEqual(errors,[])
    console.log('PASS  Deep links fail closed, browser reviews remain available, controls follow account access')
  } finally { await browser.close() }

  await restart({MELLOROOS_HISTORY_READ_ONLY:'true',MELLOROOS_HISTORY_ACCOUNTS:'Other'})
  await flags('other',true,false,true)
  await flags('shared',false,false)
  const {run} = await call(path,undefined,200,'other')
  assert.equal(run.status,'paused')
  assert.match(run.error,/Account unavailable/)
  await call(path+'/action',{action:'resume'},503,'other')
  await call('/status',undefined,403)
  await restart({MELLOROOS_HISTORY_ACCOUNTS:'',MELLOROOS_ADMIN_ACCOUNTS:''})
  for (const as of ['shared','other']) {
    await flags(as,false,false)
    await call('/status',undefined,403,as)
  }
  await restart({...pilot,MELLOROOS_WEB_REQUIRE_LOGIN:'false'})
  await flags(null,false,false)
  await call('/status',undefined,403,null)
  assert.equal((await get('/admin.html','other')).status,403)
  await restart({MELLOROOS_WEB_REQUIRE_LOGIN:'false'})
  await flags(null,true,false)
  await call('/status',undefined,200,null)
  await restart({...pilot,MELLOROOS_HISTORY_PATH:''})
  await flags('shared',false,false)
  await flags('other',false,true)
  await call('/status',undefined,404)
  admin('revoke','other')
  assert.equal((await get('/api/admin/diagnostics','other')).status,401)
  assert.equal(calls(),2)
  console.log('PASS  Read-only access, empty lists, login-free defaults, disabled storage and account revocation')
}).catch(error=>{console.error(error);process.exitCode=1})
