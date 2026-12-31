// Isolated process with an allowlist of environment variables. No real keys,
// installed BAML client, remote library or SQL connection can be selected.
const {file,fixtures,modelAnswer,folder,names,web,root,output}=require('./review-browser.cjs')
const fs=require('node:fs')
const path=require('node:path')
const {spawn,execFileSync}=require('node:child_process')
const {once}=require('node:events')
const {createInterface}=require('node:readline')
const assert=require('node:assert/strict')
const crypto=require('node:crypto')
const delay=ms=>new Promise(r=>setTimeout(r,ms))
const dll=path.join(output,'MelloRoos.Web.dll')
const env={
  PATH:root+path.delimiter+process.env.PATH,HOME:root,TMPDIR:root,
  MELLOROOS_BAML_PATH:file('model'),MELLOROOS_RMA_LIBRARY_ROOT:file('library'),
  MELLOROOS_DEBT_LISTING_PATH:file('listing.xlsx'),MELLOROOS_CLIENTS_PATH:file('clients.json'),
  MELLOROOS_WEB_KEY_PATH:file('auth'),MELLOROOS_HISTORY_PATH:file('state'),
  MELLOROOS_WEB_REQUIRE_LOGIN:'true',MELLOROOS_DEBT_LOOKUP:'workbook',OPENAI_API_KEY:'test-key',
  Logging__LogLevel__Default:'Warning','Logging__LogLevel__Microsoft.Hosting.Lifetime':'Information'
}
let base,server
const admin=(...args)=>execFileSync('dotnet',[dll,'client',...args],{cwd:web,env,encoding:'utf8'})
const credentials={}
const cookies={}
async function start(overrides={}) {
  server=spawn('dotnet',[dll,'--urls',base||'http://127.0.0.1:0'],{cwd:web,env:{...env,...overrides},stdio:['ignore','pipe','inherit']})
  base=await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(new Error('Server startup timed out')),15000)
    const lines=createInterface({input:server.stdout})
    lines.on('line',line=>{
      const address=line.match(/Now listening on: (http:\/\/127\.0\.0\.1:\d+)/)
      if (address) {clearTimeout(timer);resolve(address[1])}
      else if(line.trim()&&!line.includes('Microsoft.Hosting.Lifetime'))console.log(line)
    })
    server.once('exit',()=>{clearTimeout(timer);reject(new Error('Local server exited'))})
    server.once('error',reject)
  })
  return base
}
async function stop(signal='SIGTERM'){
  if (!server || server.exitCode!==null || server.signalCode) return
  const done=once(server,'exit')
  server.kill(signal)
  await done
}
async function login(name) {
  const res=await fetch(base+'/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(credentials[name])})
  assert.equal(res.status,200)
  cookies[name]=res.headers.get('set-cookie').split(';')[0]
}
async function call(url,body,expected=200,as='shared') {
  const options={headers:as?{Cookie:cookies[as]}:{},redirect:'manual'}
  if (body!==undefined) {
    options.method='POST'
    if (body instanceof FormData) options.body=body
    else {
      options.headers['Content-Type']='application/json'
      options.body=JSON.stringify(body)
    }
  }
  const res=await fetch(base+'/api/history'+url,options)
  if(res.status!==expected) throw new Error(url+' returned '+res.status+' expected '+expected+' '+(await res.text()).slice(0,350))
  if (res.headers.get('content-type')?.includes('application/pdf')) return Buffer.from(await res.arrayBuffer())
  const data=await res.text()
  return data?JSON.parse(data):null
}
async function wait(id,states=['complete','draft'],limit=20000) {
  const until=Date.now()+limit
  let last
  do {
    const {run}=await call('/runs/'+id)
    last=run
    if (states.includes(run.status)) return run
    if (['paused','failed','rejected'].includes(run.status)) break
    await delay(125)
  } while(Date.now()<until)
  throw new Error(JSON.stringify([last.status,last.error,last.lastCompleted]))
}
const digest=buffer=>crypto.createHash('sha256').update(buffer).digest('hex').toUpperCase()
const input=(buffer,name='RMA.pdf')=>({name,digest:digest(buffer)})
const manifest=(items,extras={})=>({items,model:'offline',submissionId:crypto.randomUUID(),...extras})
const form=(buffer,key)=>{
  const data=new FormData()
  if(buffer) data.append('pdf',new Blob([buffer],{type:'application/pdf'}),'RMA.pdf')
  if(key) data.append('apiKey',key)
  else data.append('source','fixture')
  return data
}
const calls=()=>fs.existsSync(file('model.calls'))?fs.readFileSync(file('model.calls'),'utf8').trim().split('\n').length:0
async function main(test) {
  try {
    assert(fs.existsSync(dll),'Run dotnet build web first')
    for(const binary of ['cfd-review','workflow-tools'])
      assert(!fs.existsSync(path.join(output,binary)),'Use an unpacked dev build')
    fixtures()
    modelAnswer(false)
    fs.mkdirSync(file('library/'+folder),{recursive:true})
    for (const name of ['shared','other']) credentials[name]={name,password:admin('add',name).match(/Password:\s+(\S+)/)[1]}
    await start()
    for (const name in credentials) await login(name)
    await test({base,credentials,cookies,env,start,stop,login,admin,call,wait,digest,input,manifest,form,calls,
      file,modelAnswer,folder,names,delay,root})
  } finally {
    await stop()
    fs.rmSync(root,{recursive:true,force:true})
  }
}
module.exports={main}
