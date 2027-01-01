const assert=require('node:assert/strict')
const fs=require('node:fs')
const {randomUUID}=require('node:crypto')
const {main}=require('./history-fixture.cjs')
main(async({base,credentials,cookies,env,start,stop,login,admin,call,wait,digest,input,manifest,form,calls,
    file,modelAnswer,folder,names,delay,root})=>{
  const pdf=Buffer.from('%PDF-1.5\nHistory fixture')
  const other=Buffer.from('%PDF-1.5\nDifferent fixture')
  const path=folder+'/'+names[0]
  fs.writeFileSync(file('library/'+path),pdf)
  const lib={...input(pdf,names[0]),relativePath:path,debtId:1421}
  const request=manifest([lib,input(other),input(pdf),input(pdf)])
  const {batch,runs}=await call('/batches',request)
  const [a,b,c,d]=runs.map(r=>'/runs/'+r.id)
  assert.equal((await call('/batches',request)).batch,batch)
  await call('/batches',{...request,model:'different'},409)
  await call(a+'/upload',form(),202)
  await call(a+'/upload',form())
  await call(a+'/upload',form(other),409)
  await call(b+'/upload',form(pdf),409)
  assert.equal((await call(b)).run.status,'rejected')
  await call(b+'/upload',form(other),202)
  const first=await wait(runs[0].id)
  await wait(runs[1].id)
  assert.equal(calls(),2)
  assert.equal(first.verifiedPath,'office/CA/'+path)
  assert.equal((await call(c)).run.status,'uploading')
  fs.writeFileSync(file('library/'+path),other)
  const newLib=(await call('/batches',manifest([lib]))).runs[0]
  await call('/runs/'+newLib.id+'/upload',form(),409)
  const badBound=(await call('/batches',manifest([{...lib,debtId:1422}]))).runs[0]
  await call('/runs/'+badBound.id+'/upload',form(),400)
  const revision=first.head
  const old=(await call(a+'/review')).data
  assert.equal(old.rawReview.cfd_schedules[0].debt_id,1421)
  assert.equal((await call(a+'/candidates/baseline')).raw.schedules.length,1)
  const citation=(await call(a+'/text')).text
  assert.match(citation,/December CPI/)
  for (const route of [a,a+'/pdf',a+'/text',a+'/review',a+'/review?revision='+revision,a+'/candidates/baseline','/batches/'+batch]) {
    await call(route,undefined,401,null)
    await call(route,undefined,404,'other')
  }
  await call(a+'/review?revision='+randomUUID(),undefined,404)
  assert.deepEqual(await call('/runs',undefined,200,'other'),[])
  await call(a+'/action',{action:'stop'},404,'other')
  console.log('PASS  manifest retry, content and workbook binding, account isolation, lazy source reads')

  function edit(expected,amount) {
    const review=structuredClone(old.rawReview)
    review.cfd_rates[0].max_tax_rate=String(amount)
    return {requestId:randomUUID(),expected,review}
  }
  const change=edit(revision,1574)
  await call(a+'/review',change,404,'other')
  const pinned=(await call(a+'/review',change)).version.id
  assert.equal((await call(a+'/review',change)).version.id,pinned)
  const saves=await Promise.allSettled([call(a+'/review',edit(pinned,1514)),call(a+'/review',edit(pinned,1514))])
  assert.equal(saves.filter(s=>s.status==='fulfilled').length,1)
  assert.match(saves.find(s=>s.status==='rejected').reason.message,/409/)
  const latest=(await call(a)).run.head
  await call(a+'/review',edit(pinned,2000),409)
  const target={id:first.id,revision:pinned,count:0}
  const check={targets:[target],decision:'Correct',note:'old only'}
  await call('/checks',check)
  await call('/checks',check,409)
  assert.equal((await call(a)).run.decisions[0].revision,pinned)
  await call('/checks',{...check,targets:[{...target,revision:latest}],decision:'Batch approved',sample:[]},409)
  assert.equal((await call('/evaluations')).length,1)
  const finding={revision:latest,action:'open',scope:'R1',issue:'Verify quantity',evidence:'PDF p.1'}
  const f1=(await call(a+'/findings',finding)).findings[0].id
  await call(a+'/findings',{...finding,scope:'R2'})
  await call(a+'/findings',{...finding,id:f1,action:'dismiss',reason:'Confirmed row against PDF'})
  assert.ok((await call(a+'/review')).data.insertsSql)
  await call(a+'/findings',{...finding,id:f1,action:'confirm',reason:'invalid'},409)
  console.log('PASS  concurrent saves, repeat-safe edits, fixed decisions and scoped findings')

  modelAnswer(true)
  await call(c+'/upload',form(pdf),202)
  const draft=await wait(runs[2].id,['draft'])
  assert.equal(draft.snapshot.id,first.snapshot.id)
  const repair=(await call(c+'/review')).data.rawReview
  await call(c+'/review',{expected:draft.head,requestId:randomUUID(),review:repair},400)
  await call(c+'/aside',{revision:draft.head,aside:true})
  repair.cfd_rates[1].max_tax_qty='2.5'
  await call(c+'/review',{expected:draft.head,requestId:randomUUID(),review:repair})
  assert.ok((await call(c+'/review?revision='+draft.head)).data.validationError)
  assert.equal(calls(),3)
  modelAnswer(false)
  const replay=(await call('/batches',manifest([{...input(pdf),fromRun:runs[2].id}]))).runs[0]
  const again='/runs/'+replay.id
  await call(again+'/upload',form(),202)
  await wait(replay.id)
  assert.equal((await call('/batches/'+batch)).runs.length,4)
  assert.equal((await call('/runs')).filter(r=>r.pdf===digest(pdf)).length,3)
  await stop()
  await start()
  assert.equal((await call(a+'/review')).data.rawReview.cfd_rates[0].max_tax_rate,'1514')
  assert.equal((await call(a+'/review?revision='+pinned)).data.rawReview.cfd_rates[0].max_tax_rate,'1574')
  assert.equal((await call(a+'/text')).text,citation)
  assert.deepEqual(await call(a+'/pdf'),pdf)
  assert.equal(calls(),4)
  console.log('PASS  repair, snapshot reuse, rerun identity, stable pinned and latest reviews after restart')

  const imports=form(pdf)
  imports.append('record',JSON.stringify({id:'legacy-test',data:old,history:[{decision:'Correct'}]}))
  const imported=await call('/import',imports)
  assert.equal((await call('/import',imports)).imported,false)
  assert.equal((await call('/runs/'+imported.id)).run.versions[0].kind,'Earliest saved review')
  const import2=form()
  import2.append('record',JSON.stringify({id:'legacy-2',data:old}))
  assert.equal((await call('/import',import2)).missingPdf,true)
  await call(d+'/action',{action:'stop'})
  await stop()
  await start({MELLOROOS_HISTORY_RESERVE_BYTES:'999999999999999'})
  await call('/batches',manifest([input(pdf)]),507)
  await call(a+'/review',edit(latest,30),507)
  await call(a+'/pdf')
  await stop()
  await start()
  assert.equal((await call(d)).run.status,'stopped')
  const count=calls()
  // Block validation after raw output is committed, then kill the app and
  // ensure the model is never called twice for this operation.
  fs.writeFileSync(file('pause'), '#!/bin/sh\nexit 1\n',{mode:0o700})
  await stop()
  await start({MELLOROOS_PYTHON_PATH:file('pause')})
  const interrupted=(await call('/batches',manifest([input(other)]))).runs[0]
  const retry='/runs/'+interrupted.id
  await call(retry+'/upload',form(other),202)
  const failed=await wait(interrupted.id,['failed'])
  assert.equal(failed.lastCompleted,'First model output')
  await stop()
  await start()
  await call(retry+'/action',{action:'resume'})
  await wait(interrupted.id)
  assert.equal(calls(),count+1)

  const multi={...input(pdf,names[1]),relativePath:folder+'/'+names[1]}
  const missing={...input(pdf,names[2]),relativePath:folder+'/'+names[2]}
  for (const source of [multi,missing]) fs.writeFileSync(file('library/'+source.relativePath),pdf)
  for (const item of [{...lib,manualDebtId:1},{...input(pdf),manualDebtId:0},{...input(pdf),debtId:1}])
    await call('/batches',manifest([item]),400)
  const {runs:items}=await call('/batches',manifest([
    {...multi,direct:true},{...multi,manualDebtId:100},missing,{...missing,manualDebtId:100},
    {...input(pdf),manualDebtId:101}
  ]))
  const accept=(i,body=form(),code=202)=>call('/runs/'+items[i].id+'/upload',body,code)
  assert.deepEqual((await accept(0)).verifiedDebtIds,[1422,1423])
  await accept(1,form(),400)
  assert.equal((await accept(2)).verifiedPath,null)
  for (const i of [3,4]) {
    const accepted=await accept(i,i===4?form(pdf):form())
    assert.equal(accepted.verifiedPath,null)
    assert.equal(accepted.verifiedDebtIds,null)
    await wait(accepted.id)
    const {data}=await call('/runs/'+accepted.id+'/review')
    assert.equal(data.verifiedDebtId,null)
    assert.equal(data.rawReview.cfd_schedules[0].debt_id,accepted.input.manualDebtId)
  }
  fs.renameSync(file('listing.xlsx'),file('unavailable.xlsx'))
  const scan=await fetch(base+'/api/library/scan',{headers:{Cookie:cookies.shared}})
  assert.equal(scan.status,200)
  assert((await scan.json()).files.every(f=>!f.match))
  const unavailable=(await call('/batches',manifest([multi]))).runs[0]
  assert.equal((await call('/runs/'+unavailable.id+'/upload',form(),202)).verifiedPath,null)
  await wait(unavailable.id)
  console.log('PASS  all exact path IDs, optional manual IDs, and extraction without the workbook')

  const model=JSON.parse(fs.readFileSync(file('model.json')))
  model.schedules.push({...model.schedules[0],rate_type_id:2})
  fs.writeFileSync(file('model.json'),JSON.stringify(model))
  const submitted=manifest([input(pdf)])
  const original=await call('/batches',submitted)
  await call('/runs/'+original.runs[0].id+'/upload',form(pdf),202)
  await wait(original.runs[0].id)
  assert.equal((await call('/batches/'+original.batch)).runs.length,2)
  assert.equal((await call('/batches',submitted)).runs.length,1)
  admin('revoke','shared')
  await call(a+'/pdf',undefined,401)
  console.log('PASS  repeated import, missing source, disk pause, intentional stop, retry after validation failure and revoked session')
}).catch(e=>{console.error(e);process.exitCode=1})
