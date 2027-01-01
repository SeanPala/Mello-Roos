// The editor remains the one in cfd-review.js. Only the persistence and navigation
// adapter changes when a reviewer follows a history link.
const reviewHistory = (() => {
  const $ = id => document.getElementById(id);
  const url = new URL(location.href);
  const enabled = ['run','batch','history'].some(k => url.searchParams.has(k));
  const endpoint = '/api/history';
  const runUrl = id => endpoint + '/runs/' + encodeURIComponent(id);
  const link = params => location.origin + '/cfd-review.html?' + new URLSearchParams(params);
  const display = v => v == null ? '—' : typeof v === 'object' ? JSON.stringify(v,null,2) : String(v);
  const time = value => new Date(value).toLocaleString();
  const short = id => id?.slice(0,8);
  const element = (tag,text,cls) => {
    const node=document.createElement(tag);
    if (text != null) node.textContent=text;
    if (cls) node.className=cls;
    return node;
  };
  const row = (...items) => {
    const node=element('div',null,'hist-tools');
    node.append(...items);
    return node;
  };
  const button = (label,action,primary=false) => {
    const node=element('button',label,primary ? '' : 'secondary');
    node.type='button';
    node.onclick=async () => {
      node.disabled=true;
      try {await action(node);} catch(error){fail(error);}
      finally {node.disabled=false;}
    };
    return node;
  };
  function select(options,value,change) {
    const node=element('select');
    for (const [key,label] of options) node.add(new Option(label,key));
    node.value=value;
    node.onchange=()=>Promise.resolve(change(node.value)).catch(fail);
    return node;
  }
  const details=(title,body)=>{
    const node=element('details');
    node.append(element('summary',title),body instanceof Node ? body : element('pre',display(body)));
    return node;
  };
  const pending = r => ['running','queued'].includes(r.status);
  const stoppable = r => pending(r) || ['uploading','rejected'].includes(r.status);
  const decisions = (run,revision) => run.decisions.filter(d=>d.revision===revision)
    .map(d=>({...d,decision:d.decisionValue}));
  const versionName = (r,v) => 'v'+(r.versions.findIndex(a=>a.id===v.id)+1)+' · '+v.kind+' · '+time(v.at);
  const optionVersions = r=>r.versions.map(v=>[v.id,versionName(r,v)]);
  const reviewPath=(id,rev)=>runUrl(id)+'/review'+(rev?'?revision='+encodeURIComponent(rev):'');
  let ui, panel, dialog, body, controller;
  let runs=[], activeBatch=null, batchView=null, query='', state='', expansion=new Map();
  let returnTo=null, refreshing=false, readOnly=false, polling=false;
  const materialized = new Map();
  const saveIds=new Map();
  const outstanding=new Map();
  const stopping=new Map();
  const trialWatchers=new Set();

  function watchTrial(batchId,refresh) {
    // A reviewer can switch batches while the trial continues in the background.
    const state=()=>runs.filter(r=>r.batch===batchId).map(r=>[r.id,r.status,r.head].join('/')).join('|');
    let previous=state();
    const update=()=>{
      const current=state();
      if (current===previous) return;
      previous=current;
      refresh();
    };
    trialWatchers.add(update);
    return ()=>trialWatchers.delete(update);
  }

  function warning(message) {
    const warning=$('history-warning');
    warning.hidden=!message;
    warning.textContent=message||'';
  }
  async function checkStorage() {
    const status=await api(endpoint+'/status');
    readOnly=status.readOnly;
    warning(readOnly?'Shared history is read-only during recovery. Changes and processing are paused.':
      status.lowSpace?'History storage is low. Uploads, processing and saves are paused. Saved reviews remain readable.':'');
  }

  function fail(error){
    const msg=error.message || String(error);
    if (dialog?.open) dialog.querySelector('p[role=alert]').textContent=msg;
    else if ($('repair-dialog').open) $('repair-error').textContent=msg;
    else ui.message(msg,true);
  }
  function modal(title) {
    $('history-title').textContent=title;
    dialog.querySelector('p[role=alert]').textContent='';
    body.replaceChildren();
    if (!dialog.open) dialog.showModal();
    else dialog.scrollTop=0;
    return body;
  }
  const copy=(label,params)=>button(label,async node=>{
    const href=link(params);
    try { await navigator.clipboard.writeText(href); node.textContent='Copied'; setTimeout(()=>node.textContent=label,1600); }
    catch { window.prompt('Copy this address',href); }
  });
  async function api(path,options) {
    const response=await fetch(path,{cache:'no-store',...options});
    const data=await response.json().catch(()=>null);
    if (!response.ok) {
      const message=response.status===401 ? 'Sign in again to continue. Keep this tab open to preserve edits.' :
        data?.error || data?.detail || 'Request failed ('+response.status+')';
      if (response.status===507) warning(message);
      throw Object.assign(new Error(message),{status:response.status,detail:data});
    }
    if (!data) throw new Error('No confirmation received. Retry the same action.');
    return data;
  }
  const post=(path,value)=>api(path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(value)});
  const action=(run,kind,extra={})=>post(runUrl(run.id)+'/action',{action:kind,...extra});
  const digest=async file=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',await file.arrayBuffer())))
    .map(v=>v.toString(16).padStart(2,'0')).join('').toUpperCase();
  const transient = e => !e.status || [408,429,500,502,503,504].includes(e.status);
  async function libraryIdentity(path) {
    const identify=()=>api(endpoint+'/library-identity?path='+encodeURIComponent(path),{signal:AbortSignal.timeout(30000)});
    try {return (await identify()).digest;}
    catch(e) {
      if (!transient(e)) throw e;
      return (await identify()).digest;
    }
  }
  function updateRun(run) {
    const index=runs.findIndex(r=>r.id===run.id);
    if (index>=0) runs[index]=run;
    else runs.unshift(run);
  }
  function makeEntry(payload,previous) {
    const {run,version,data,original,originalDraft,summary}=payload;
    const checks=decisions(run,version.id);
    const repaired=original.validationError && !data.validationError;
    const edit=version.id!==run.versions[0].id || repaired || run.import;
    data.setAside=run.aside;
    const source=repaired?data:original;
    const entry={id:run.id,run,version,data,summary,edited:!!edit,revisedMethod:undefined,finishedAt:Date.parse(version.at),
      file:previous?.file || {name:run.input.name},relativePath:run.input.relativePath,
      history:checks,originalHistory:decisions(run,run.versions[0].id),
      originalDraft:summary?null:originalDraft || (repaired ? original.rawReview : null),
      prediction:!source.validationError && source.rawReview.cfd_schedules ?
        escalationReview.snapshot(source) : undefined};
    if (entry.prediction && (run.import || repaired || run.versions[0].kind!=='Original review')) {
      // Imported snapshots stay available through the full audit. They cannot
      // establish the original revision or supply batch approval evidence.
      entry.prediction.hash=run.pdf;
      entry.prediction.supported=false;
    }
    return entry;
  }
  async function loadFile(entry) {
    if (!entry.run.pdf || entry.file instanceof Blob) return;
    const response=await fetch(runUrl(entry.id)+'/pdf',{cache:'no-store'});
    if (!response.ok) throw Object.assign(new Error('Could not open the stored source PDF ('+response.status+').'),{status:response.status});
    entry.file=new File([await response.blob()],entry.run.input.name,{type:'application/pdf'});
  }
  async function sync() {
    if (refreshing) return refreshing;
    refreshing=(async()=>{
      [runs]=await Promise.all([api(endpoint+'/runs?compact=true'),checkStorage()]);
      const waiting=runs.filter(r=>r.head && materialized.get(r.id)!==stamp(r));
      // Keep requests bounded on county batches. Activity, SQL, raw evidence,
      // and PDFs are requested separately when someone inspects a run.
      while (waiting.length) {
        const ids=waiting.splice(0,40).map(r=>r.id);
        const summaries=await api(endpoint+'/summaries?ids='+ids.join(','));
        for (const response of summaries) {
          const r=response.run;
          if (response.error) {r.error=response.error;updateRun(r);continue;}
          try {
            response.original??=response.data;
            if (!response.data.archived) ui.put(makeEntry(response));
            updateRun(r);
            materialized.set(r.id,stamp(r));
          } catch (e) {fail(e);}
        }
      }
      ui.refresh();
      for (const update of trialWatchers) update();
    })().finally(()=>{refreshing=false;});
    return refreshing;
  }
  const stamp=r=>[r.head,r.decisions.length,r.aside,r.eventCount??r.events.length,r.status].join('/');
  async function open(id,revision,{remember=true,fromHistory=false,canAdvance}={}) {
    if (ui.dirty()) throw new Error('Apply or discard pending changes before opening another review.');
    const result=await api(reviewPath(id,revision));
    if (!result.data.rawReview.cfd_schedules) {
      const root=modal('Archived review · '+result.run.input.name);
      root.append(element('p','Earlier schema · read only. Original prepared text unavailable.'),
        row(sourceLink(result.run),copy('Copy link to this revision',{run:id,revision:result.version.id})),
        details('Linked review',result.data.rawReview),details('Saved rows',result.data.sqlRows));
      return;
    }
    const entry=makeEntry(result);
    try { await loadFile(entry); }
    catch (error) {
      if (error.status===401) throw error;
      entry.sourceError=error.message;
    }
    if (ui.dirty()) throw new Error('A new edit is pending. Finish it first.');
    if (canAdvance && !canAdvance()) return;
    // Recheck after loading the PDF. Polling may have picked up a new revision.
    if (canAdvance && (entry.data.validationError || escalationReview.verdict(entry)!=='Unchecked' ||
        entry.version.id!==ui.find(id)?.version.id)) {
      await sync();
      throw new Error('The next review changed. Check the updated queue and try again.');
    }
    dialog.close();
    if (remember) {
      returnTo=location.hash && location.hash!=='#results' ? {
        hash:location.hash,position:scrollY,batchView,
        query:fromHistory ? query : '',state:fromHistory ? state : ''
      } : null;
    }
    activeBatch=entry.run.batch;
    if (location.hash!=='#results') {
      history.pushState(null,'','#results');
      ui.workspace();
    }
    if (canAdvance && url.searchParams.has('run')) history.replaceState(null,'',link({run:id})+'#results');
    // A fixed view does not replace the latest result in the live queues.
    if (entry.version.id===entry.run.head) {
      updateRun(entry.run);
      ui.put(entry);
      materialized.set(id,stamp(entry.run));
    }
    ui.refresh();
    if (entry.data.validationError) ui.draft(entry);
    else ui.show(entry);
    return entry;
  }

  async function upload(run,file,key) {
    const form=new FormData();
    if (file) form.append('pdf',file);
    if (key) form.append('apiKey',key);
    const send=()=>api(runUrl(run.id)+'/upload',{method:'POST',body:form});
    try {return await send();}
    catch(e) {
      if (!transient(e)) throw e;
      const current=await api(runUrl(run.id));
      return current.run.pdf ? current.run : send();
    }
  }
  async function submit(files,model,key,workflow) {
    if (readOnly) throw new Error('History is read-only.');
    if (ui.dirty()) throw new Error('Finish your pending review before submitting.');
    if (window.reviewWorkflows && !await window.reviewWorkflows.confirmProviders(workflow))
      throw new Error('Submission cancelled.');
    const items=[],sources=[],unidentified=new Set();
    for (const [index,file] of files.entries()) {
      const {relativePath,debtId,direct,manualDebtId}=file;
      if (file instanceof File) items.push({name:file.name,digest:await digest(file),manualDebtId});
      else if (file.fromRun) items.push(file);
      else {
        ui.message('Checking PDF '+(index+1)+' of '+files.length+' · '+relativePath);
        const hash=await file.identity;
        if (!hash) {
          file.identity=null;
          unidentified.add(relativePath);
          continue;
        }
        items.push({name:relativePath.split('/').at(-1),relativePath,debtId,direct,digest:hash,manualDebtId});
      }
      sources.push(file);
    }
    if (!items.length) throw new Error('Could not read the selected library PDFs. Check the paths and try again.');
    const input={model,personal:!!key,items,workflow,authorizeExternal:!!window.reviewWorkflows};
    // Reuse the submission token after an ambiguous network loss, including
    // a reload. Keep no credential, path, file bytes or prompt in storage.
    const token='mr-submit:'+await digest(new Blob([JSON.stringify([ui.scope(),input])]));
    let pendingId=outstanding.get(token);
    try {pendingId??=localStorage.getItem(token);} catch {}
    input.submissionId=pendingId||crypto.randomUUID();
    outstanding.set(token,input.submissionId);
    try {localStorage.setItem(token,input.submissionId);} catch {}
    const send=()=>post(endpoint+'/batches',input);
    let result;
    try {result=await send();}
    catch (e) {if(e.status) throw e; result=await send();}
    outstanding.delete(token);
    try {localStorage.removeItem(token);} catch {}
    activeBatch=result.batch;
    returnTo=null;
    batchView=null;
    for (const r of result.runs) updateRun(r);
    ui.refresh();
    paint();
    for (const run of result.runs) {
      if (run.pdf || !['uploading','rejected'].includes(run.status)) continue;
      if (stopping.has(result.batch)) await stopping.get(result.batch);
      if (runs.find(r=>r.id===run.id)?.status==='stopped') continue;
      const file=sources[run.position];
      ui.message('Uploading '+(run.position+1)+' of '+items.length+' · '+run.input.name);
      try {updateRun(await upload(run,file instanceof File ? file : null,key));}
      catch(e){
        try {updateRun((await api(runUrl(run.id))).run);}
        catch {run.error=e.message;}
        fail(e);
      }
      batchProgress(!location.hash || location.hash==='#results');
    }
    const incomplete=runs.filter(r=>r.batch===result.batch && !r.pdf && r.status!=='stopped').length;
    const warnings=[];
    if (incomplete) warnings.push(incomplete+' uploads need attention. Open the batch to retry.');
    if (unidentified.size) warnings.push(unidentified.size===1
      ? 'One unreadable PDF was skipped and remains selected for retry.'
      : unidentified.size+' unreadable PDFs were skipped and remain selected for retry.');
    ui.message(warnings.join(' '),!!warnings.length);
    paint();
    poll();
    return {...result,unidentified};
  }
  async function submitTrial({runIds,workflow,model,reading='automatic'}) {
    // Refresh sources in the editor can reveal a teammate's new upload
    // before the next history poll. Leave the polling snapshot untouched.
    const index=list=>new Map(list.map(run=>[run.id,run]));
    let sources=index(runs);
    if (runIds.some(id=>!sources.get(id)?.pdf))
      sources=index(await api(endpoint+'/runs?compact=true'));
    const files=runIds.map(id=>{
      const run=sources.get(id);
      if (!run?.pdf) throw new Error('Original PDF unavailable. Choose another source.');
      return {...run.input,fromRun:id,reading,digest:run.pdf};
    });
    const key=$('api-key').value.trim();
    try {return await submit(files,model||ui.model(),key,workflow);}
    finally {$('api-key').value='';}
  }
  async function rerun(r,reading) {
    if (r.personal && !$('api-key').value.trim()) throw new Error('Supply your personal key in Workflows before rerunning.');
    const result=await submitTrial({runIds:[r.id],workflow:'saved:'+r.id,model:r.model,reading});
    dialog.close();
    viewBatch(result.batch);
  }
  async function poll() {
    if (polling || readOnly) return;
    polling=true;
    try {
      while (runs.some(pending)) {
        await new Promise(resolve=>setTimeout(resolve,850));
        const prior=runs;
        await sync();
        paint();
        const latest=runs.filter(r=>r.batch===activeBatch);
        const completed=latest.find(r=>r.head && !prior.find(p=>p.id===r.id)?.head);
        if (completed && latest.length===1 && !ui.dirty() && !completed.versions[0].kind.includes('draft') &&
          !dialog.open && !['#past','#needs','#comparison','#workflows','#prompts','#orchestration','#accuracy'].includes(location.hash))
          await open(completed.id,null,{remember:false});
      }
    } catch(e){
      fail(e);
      if (e.status!==401 && runs.some(pending)) setTimeout(poll,4000);
    }
    finally {polling=false;}
  }
  function viewBatch(batch) {
    batchView=activeBatch=batch;
    expansion.set('batch:'+batch,true);
    state=query='';
    ui.refresh();
    if (location.hash!=='#past') location.hash='past';
    else paint();
  }
  async function control(run,kind,extra={}) {
    const key=run.personal ? $('api-key').value.trim() : '';
    await action(run,kind,{apiKey:key,...extra});
    if (key) $('api-key').value='';
    await sync();paint();poll();
  }
  async function stopBatch(run) {
    if (stopping.has(run.batch) || readOnly) return;
    const count=runs.filter(r=>r.batch===run.batch && stoppable(r)).length;
    if (!confirm('Stop '+count+' unfinished PDF'+(count===1?'':'s')+' in batch '+short(run.batch)+
      '? Completed reviews stay saved. A call already in progress may still be charged.')) return;
    const request=action(run,'stop').then(items=>items.forEach(updateRun)).catch(fail);
    stopping.set(run.batch,request);
    paint();
    try { await request; }
    finally { stopping.delete(run.batch); paint(); }
    await sync();paint();poll();
  }
  function addActions(container,r) {
    const tools=row(button('Run '+short(r.id),()=>activity(r)));
    if (r.head) tools.append(button('Review',()=>open(r.id,null,{fromHistory:true}),true),copy('Copy link',{run:r.id}),
      copy('Copy link to this revision',{run:r.id,revision:r.head}));
    if (!readOnly && stoppable(r))
      tools.append(button('Skip PDF',()=>control(r,'skip')));
    if (!readOnly && ['paused','failed','stopped','partial'].includes(r.status))
      tools.append(button('Resume',()=>control(r,'resume')));
    const stepName=workflowGraph.runNames(r);
    if (!readOnly) for (const step of r.retryableSteps||[])
      tools.append(button('Retry '+stepName(step)+'…',()=>{
        if (!confirm('Request a new answer for '+stepName(step)+' and continue blocked steps? This may incur charges. Previous attempts remain available.')) return;
        return control(r,'retry-step',{step,expectedAttempt:r.attempt,confirmCharge:true});
      }));
    if (r.status==='confirm') tools.append(button('Check reading',()=>readingDialog(r)));
    if (!readOnly && ['uploading','rejected'].includes(r.status)) {
      const retry=async file=>{
        const key=r.personal ? $('api-key').value.trim() : '';
        await upload(r,file,key);
        if (key) $('api-key').value='';
        await sync();paint();poll();
      };
      if (r.input.fromRun || r.input.relativePath) tools.append(button('Retry upload',()=>retry()));
      else {
        const file=element('input'); file.type='file';file.accept='application/pdf';
        file.onchange=()=>retry(file.files[0]).catch(fail);
        tools.append('Resubmit local PDF',file);
      }
    }
    if (r.pdf) {
      if (!readOnly) tools.append(button('Rerun…',()=>readingDialog(r)));
      if (runs.some(o=>o.id!==r.id && o.pdf===r.pdf))
        tools.append(button('Compare runs',()=>compare(r)));
    }
    container.append(tools);
  }
  function batchProgress(resultsPage) {
    const target=runs.find(r=>r.batch===activeBatch && stoppable(r)) ??
      runs.find(r=>r.status==='running') ?? runs.find(pending);
    const batch=target?.batch ?? (resultsPage ? activeBatch : null);
    const list=batch ? runs.filter(r=>r.batch===batch) : [];
    $('batch-progress').hidden=!list.length;
    if (!list.length) return;
    $('view-batch').hidden=location.hash==='#past' && batchView===batch;
    $('view-batch').onclick=()=>viewBatch(batch);
    $('stop-batch').hidden=readOnly || !target;
    $('stop-batch').disabled=stopping.has(batch);
    $('stop-batch').onclick=target ? ()=>stopBatch(target).catch(fail) : null;
    const counts=new Map();
    for (const r of list) counts.set(r.status,(counts.get(r.status)||0)+1);
    const current=list.find(r=>r.status==='running');
    const parts=Array.from(counts,([status,count])=>status==='running' && count===1
      ? 'Running '+current.input.name : count+' '+status);
    const label='Batch '+short(batch)+' · '+parts.join(' · ');
    if ($('batch-status').textContent!==label) $('batch-status').textContent=label;
  }

  function matchesSearch(r,search) {
    if (!search) return true;
    const debt=r.assignedDebtId ?? (!r.debtPurpose ? r.input.debtId ?? r.input.manualDebtId : null);
    const terms=[r.input.name,r.input.relativePath,debt,r.debtPurpose,r.model,r.id,r.batch,r.created,time(r.created)]
      .join(' ').toLowerCase();
    return terms.includes(search.toLowerCase()) || terms.replaceAll('-',' ').includes(search.toLowerCase());
  }
  // Choosing batches for review never changes the active upload or the stop target.
  const selectedBatches=new Set();
  let overviewQuery='', overviewStatus='';
  const held=r=>r.sqlHeld ?? r.findings?.some(f=>f.state==='hold');
  function inOverview(r) {
    if ((selectedBatches.size && !selectedBatches.has(r.batch)) || !matchesSearch(r,overviewQuery)) return false;
    if (!overviewStatus) return true;
    if (overviewStatus==='approved') return r.resultApproved;
    if (overviewStatus==='unapproved') return ['complete','partial'].includes(r.status) && !r.resultApproved;
    if (overviewStatus==='held') return held(r);
    return r.status!=='draft' && (decisions(r,r.head).at(-1)?.decision || 'Unchecked')===overviewStatus;
  }
  function batchSql(id) {
    const control=button('Batch SQL',()=>ui.exportSql(runs.filter(r=>r.batch===id),'Whole batch '+short(id)));
    control.classList.add('batch-sql');
    control.title='Download SQL for the whole batch, regardless of filters';
    return control;
  }
  function buildBatchRow(id,list) {
    const tr=element('tr');
    tr.dataset.batch=id;
    const check=element('input');
    check.type='checkbox';
    check.value=id;
    check.onchange=()=>{
      if (check.checked) selectedBatches.add(id);
      else selectedBatches.delete(id);
      ui.refresh();
    };
    const first=list[0];
    const sources=[...new Set(list.map(r=>r.input.relativePath?.split('/')[0] || 'Local upload'))];
    const pdfs=list.filter(r=>!r.outputGroup || r.id===r.outputGroup).length;
    const name=sources[0]==='Local upload' ? first.input.name+(pdfs>1?' +'+(pdfs-1):'') :
      sources[0].replaceAll('-',' ')+(sources.length>1?' +'+(sources.length-1):'');
    const label=element('label');
    const caption=element('span');
    caption.append(element('strong',name),element('small',short(id)+' · '+time(first.created)));
    label.title=[...sources,id,...new Set(list.map(r=>r.model))].join(' · ');
    label.append(check,caption);
    const header=element('th');
    header.scope='row';
    header.append(label);
    tr.append(header);
    const columns=$('overview-batches').closest('table').tHead.rows[0].cells;
    for (const column of Array.from(columns).slice(1,-1)) tr.insertCell().dataset.label=column.textContent;
    tr.insertCell().append(button('View',()=>viewBatch(id)),batchSql(id));
    return tr;
  }
  function updateOverview(entries,shown) {
    if (location.hash!=='#needs') return;
    const body=$('overview-batches');
    const batches=new Map(), matches=new Set(shown.map(e=>e.id));
    const required=new Set(entries.filter(e=>e.queue==='required').map(e=>e.id));
    for (const r of runs) {
      if (!batches.has(r.batch)) batches.set(r.batch,[]);
      batches.get(r.batch).push(r);
    }
    // Reuse the controls during polling so the keyboard focus and scroll stay put.
    const rows=new Map(Array.from(body.rows,tr=>[tr.dataset.batch,tr]));
    let index=0,count=0,total=0,progress=0,complete=0,drafts=0,outstanding=0;
    for (const [id,list] of batches) {
      const tr=rows.get(id) || buildBatchRow(id,list);
      rows.delete(id);
      if (body.rows[index]!==tr) body.insertBefore(tr,body.rows[index] || null);
      index++;
      tr.querySelector('input').checked=selectedBatches.has(id);
      const active=list.filter(r=>pending(r)||r.status==='uploading').length;
      const done=list.filter(r=>r.status==='complete').length;
      const draft=list.filter(r=>r.status==='draft').length;
      const other=list.length-active-done-draft;
      const needs=list.filter(r=>r.status==='draft' ? !r.aside : required.has(r.id)).length;
      tr.cells[5].title=other ? [...new Set(list.map(r=>r.status).filter(s=>
        !['running','queued','uploading','complete','draft'].includes(s)))].join(', ') : '';
      const shownCount=list.filter(r=>matches.has(r.id)).length;
      const pdfs=list.filter(r=>!r.outputGroup || r.id===r.outputGroup).length;
      const values=[pdfs,active,done,draft,other,needs,shownCount];
      values.forEach((n,i)=>{
        if (tr.cells[i+1].textContent!==String(n)) tr.cells[i+1].textContent=n;
      });
      if (!selectedBatches.size || selectedBatches.has(id)) {
        count++; total+=pdfs; progress+=active; complete+=done; drafts+=draft; outstanding+=needs;
      }
    }
    for (const tr of rows.values()) tr.remove();
    $('all-batches').disabled=!selectedBatches.size;
    $('overview-scroll').hidden=!batches.size;
    const scope=selectedBatches.size ? count+' of '+batches.size+' batches selected' :
      count===1 ? '1 batch' : 'All '+count+' batches';
    const summary=[scope,total+(total===1?' PDF':' PDFs'),progress+' in progress',complete+' complete',
      drafts+(drafts===1?' draft':' drafts'),outstanding+(outstanding===1?' needs review':' need review')].join(' · ');
    if ($('overview-summary').textContent!==summary) $('overview-summary').textContent=summary;
  }
  function inReviewScope(r) {
    if (returnTo?.hash==='#needs') return inOverview(r);
    if (r.batch!==activeBatch) return false;
    if (returnTo?.hash!=='#past') return true;
    return (!returnTo.state || returnTo.state==='pending') && matchesSearch(r,returnTo.query);
  }
  function paint() {
    const past=location.hash==='#past';
    const resultsPage=!location.hash || location.hash==='#results';
    batchProgress(resultsPage);
    panel.hidden=!past;
    if (!past) return;
    const selected=batchView;
    const focus=$('history-search')===document.activeElement;
    const caret=focus ? document.activeElement.selectionStart : null;
    panel.replaceChildren();
    const heading=row(element('h2',selected?'Batch overview':'Past extractions'),
      button('Refresh',async()=>{await sync();paint();poll();}));
    if (selected) heading.append(button('All batches',()=>{batchView=null;query=state='';paint();}));
    if (!readOnly) heading.append(button('Import existing history',importHistory));
    panel.append(heading);
    const find=element('input');find.id='history-search';find.type='search';find.value=query;
    find.placeholder='Document, Debt ID, county, run, batch or date';
    find.setAttribute('aria-label',find.placeholder);
    find.oninput=()=>{query=find.value;paint();};
    const filter=select([['','All statuses'],['pending','Pending review'],['checked','Escalation checked'],
      ['draft','Drafts'],['interrupted','Interruptions']],state,v=>{state=v;paint();});
    panel.append(row(find,filter,button('Clear',()=>{query=state='';paint();})));
    if (focus) {find.focus({preventScroll:true});find.setSelectionRange(caret,caret);}
    const batches=new Map();
    for (const r of runs) {
      if (selected && r.batch!==selected) continue;
      if (!batches.has(r.batch)) batches.set(r.batch,[]);
      batches.get(r.batch).push(r);
    }
    let shown=0;
    for (const [id,list] of batches) {
      const matching=list.filter(r=>{
        if (!matchesSearch(r,query)) return false;
        const last=decisions(r,r.head).at(-1)?.decision;
        const checked=last && last!=='Unchecked';
        const required=ui.required(r.id) || r.status==='draft' && !r.aside;
        return !state || (state==='pending' && required) || (state==='checked' && checked) ||
          (state==='draft' && r.status==='draft') || (state==='interrupted' && ['stopped','failed','paused','partial','confirm','rejected','uploading'].includes(r.status));
      });
      if (!matching.length && !selected) continue;
      shown+=matching.length;
      const group=element('details');
      const key=(selected?'batch:':'past:')+id;
      group.open=expansion.get(key) ?? (!!selected || !!query || !panel.querySelector('details'));
      group.ontoggle=()=>{if (group.isConnected) expansion.set(key,group.open);};
      const totals=Array.from(new Set(list.map(r=>r.status))).map(s=>list.filter(r=>r.status===s).length+' '+s);
      const outstanding=list.filter(r=>ui.required(r.id)||r.status==='draft'&&!r.aside).length;
      if (outstanding) totals.push(outstanding+' need review');
      group.append(element('summary','Batch '+short(id)+' · '+time(list[0].created)+' · '+matching.length+' of '+list.length+' · '+totals.join(' · ')));
      group.append(row(element('small',[...new Set(list.map(r=>r.model))].join(', ')),button('Open whole batch',()=>viewBatch(id)),
        batchSql(id),copy('Copy batch link',{batch:id})));
      for (const r of matching) {
        const item=element('article',null,'hist-item');
        item.dataset.state=r.status;
        const last=decisions(r,r.head).at(-1)?.decision;
        const debt=r.assignedDebtId ?? (!r.debtPurpose ? r.input.debtId ?? r.input.manualDebtId : null);
        item.append(element('strong',r.input.name+(r.debtPurpose?' · '+r.debtPurpose:'')+' · '+r.status+(r.resultApproved?' · Result approved':'')+(r.aside?' · Set aside':'')+(last?' · Escalation '+last:'')),
          element('small',[r.input.relativePath,debt?'Debt ID '+debt:r.verifiedDebtIds?.length>1?'Confirm Debt ID':null,r.model,
            r.versions.length+' saved versions',r.lastCompleted?'Last completed · '+r.lastCompleted:'No step completed yet'].filter(Boolean).join(' · ')));
        if (r.error) item.append(element('span',r.error,'error'));
        if (r.status==='running') {
          const step=element('small','Starting…');
          item.append(step);
          api(runUrl(r.id)).then(({progress,lowSpace})=>{
            if (lowSpace) step.textContent='Storage low. Processing paused.';
            else if (progress) step.textContent=Math.round(progress.elapsedMs/1000)+' s · '+progress.history.slice(-4).map(e=>e.step).join(' → ');
          }).catch(fail);
        }
        addActions(item,r);
        group.append(item);
      }
      panel.append(group);
    }
    if (!shown) panel.append(element('p','No matching documents.','muted'));
  }


  // Within a review, linked keys survive reordering. Across independent runs use
  // source context, never the proposed price, exported IDs or array index.
  function records(review,within) {
    const rows=new Map(), ambiguous=[];
    const schedules=review?.cfd_schedules || [];
    function add(type,key,item,index,label) {
      const id=type+'|'+key;
      if (rows.has(id)) {
        ambiguous.push(label);
        rows.set(id,null);
      } else rows.set(id,{type,item,index,label});
    }
    const scope=s=>[s.rate_type_id,s.cfd_area,s.description_short || s.description];
    for (const [i,s] of schedules.entries())
      add('cfd_schedules',within?s.schedule_key:JSON.stringify(scope(s)),s,i,'Schedule '+s.schedule_key);
    for (const [i,r] of (review?.cfd_rates || []).entries()) {
      const schedule=schedules.find(s=>s.schedule_key===r.schedule_key);
      const identity=[scope(schedule||{}),r.class_name,r.land_use,r.class_description,r.min_sqft,r.max_sqft];
      add('cfd_rates',within?r.rate_key:JSON.stringify(identity),r,i,'Rate '+r.rate_key+' · '+(r.class_name||r.land_use||r.schedule_key));
    }
    return {rows,ambiguous};
  }
  function differences(before,after,within=true) {
    const a=records(before,within),b=records(after,within);
    const changes=[];
    for (const id of new Set([...a.rows.keys(),...b.rows.keys()])) {
      const one=a.rows.get(id), two=b.rows.get(id);
      if (!one || !two) {
        changes.push({label:one?.label||two?.label||'Ambiguous match',old:one?.item,value:two?.item,
          warning:one===null||two===null?'Ambiguous rows':'Unmatched row'});
        continue;
      }
      for (const field of new Set([...Object.keys(one.item),...Object.keys(two.item)])) {
        if (!within && ['rate_key','schedule_key','class_id','cfd_rate_id','cfd_schedule_id'].includes(field)) continue;
        const old=one.item[field],value=two.item[field];
        if (JSON.stringify(old)===JSON.stringify(value)) continue;
        changes.push({id,field,old,value,label:one.label+' · '+field});
      }
    }
    if (within && JSON.stringify(before.review_context)!==JSON.stringify(after.review_context))
      changes.push({context:true,label:'Supporting evidence and review context',old:before.review_context,value:after.review_context});
    return changes;
  }
  function differencesTable(changes,labels=['Earlier','Selected']) {
    if (!changes.length) return element('p','No field differences.');
    const table=element('table');
    const header=table.createTHead().insertRow();
    for (const name of ['Field',...labels]) header.append(element('th',name));
    for (const c of changes) {
      const line=table.insertRow();
      line.insertCell().textContent=c.label+(c.warning?' · '+c.warning:'');
      line.insertCell().textContent=display(c.old);
      line.insertCell().textContent=display(c.value);
    }
    return table;
  }
  function merge(base,desired,current,within) {
    const choices=differences(base,desired,within);
    const destination=records(current,within).rows;
    for (const item of choices) {
      const target=destination.get(item.id);
      if (item.context) item.latest=current.review_context;
      else if (!target || item.warning || item.field==='rate_key' || item.field==='schedule_key' && !within)
        item.warning='Inspect this link or unmatched row manually';
      else {
        item.target=target;
        item.latest=target.item[item.field];
        if (target.type==='cfd_schedules')
          item.affected=current.cfd_rates.filter(r=>r.schedule_key===target.item.schedule_key).map(r=>r.rate_key);
      }
    }
    return choices;
  }
  function selectChanges(entry,latest,desired,proposal=false) {
    const title=proposal?'Review proposed changes':'Another reviewer saved changes';
    const root=modal(title);
    const before=entry.data.rawReview;
    const current=latest.data.rawReview;
    const changes=merge(proposal ? current : before,desired,current,!proposal);
    if (!proposal) root.append(element('p','Your pending work is intact. Select changes to reapply on top of the latest saved review.'),
      details('Changes since you opened this review',differencesTable(differences(before,current),['Opened','Latest'])));
    else root.append(element('p','Compare against the current draft. Changes are saved only after you inspect and validate the combined review.'));
    const list=element('div');
    const table=element('table'),header=table.createTHead().insertRow();
    for (const name of ['Reapply','Opened',proposal?'Your draft':'Latest',proposal?'Proposal':'Your edit'])
      header.append(element('th',name));
    for (const c of changes) {
      const tr=table.insertRow();
      const choose=element('input');choose.type='checkbox';
      choose.disabled=!!c.warning;
      const label=element('label',null,'inline');
      label.append(choose,c.label);
      const first=tr.insertCell();
      first.append(label);
      if (c.affected?.length) first.append(element('small','Affects '+c.affected.join(', ')));
      if (c.warning) first.append(element('small',c.warning,'error'));
      tr.insertCell().textContent=display(c.old);
      const value=tr.insertCell(); value.textContent=display(c.latest);
      if (display(c.old)!==display(c.latest)) value.className='changed';
      tr.insertCell().textContent=display(c.value);
      c.choose=choose;
    }
    list.append(table);
    const preview=element('textarea');preview.setAttribute('aria-label','Combined review');
    const confirm=button('Validate and save selected changes',async()=>{
      if (ui.dirty() && ui.current()?.id!==entry.id)
        throw new Error('Apply or discard pending changes on the open review first.');
      const next=JSON.parse(preview.value);
      const payload=await save(entry.id,latest.version.id,next,proposal?'Accepted proposal':'Reapplied changes',
        {...latest,id:entry.id});
      dialog.close();
      if ($('repair-dialog').open) $('repair-dialog').close();
      ui.discard();
      await open(payload.run.id,payload.version.id,{remember:false});
      ui.message('Saved changes as a new review revision.');
    },true);
    confirm.disabled=true;
    list.onchange=()=>{preview.value='';confirm.disabled=true;};
    root.append(button('Select compatible changes',()=>{
      for (const c of changes) c.choose.checked=!c.warning && display(c.old)===display(c.latest);
      list.onchange();
    }),list,button('Preview selected changes',()=>{
      const result=structuredClone(current);
      const chosen=changes.filter(c=>c.choose.checked);
      if (!chosen.length) throw new Error('Select at least one change.');
      for (const c of chosen) {
        if (c.context) result.review_context=c.value;
        else result[c.target.type][c.target.index][c.field]=c.value;
      }
      if (proposal && desired.review_context?.index_refinement)
        window.indexRefinement.mergeEvidence(result,desired,chosen);
      preview.value=display(result); confirm.disabled=false;
    }),preview,confirm,details('Full proposed review',desired));
  }
  async function save(id,revision,review,reason,entry) {
    if (!entry && ui.dirty() && ui.current()?.id===id)
      throw new Error('Apply or discard your pending edits in individual review first.');
    const signature=JSON.stringify([id,revision,review,reason]);
    const requestId=saveIds.get(signature)||crypto.randomUUID();
    saveIds.set(signature,requestId);
    try {
      const payload=await post(runUrl(id)+'/review',{expected:revision,requestId,review,reason});
      saveIds.delete(signature);
      if (!$('history-warning').hidden) checkStorage().catch(fail);
      updateRun(payload.run);
      if (!entry) {
        ui.put(makeEntry(payload));ui.refresh();paint();
      }
      return payload;
    } catch(e) {
      if (entry && e.status===409) {
        const latest=await api(reviewPath(id));
        selectChanges(entry,latest,review);
        throw new Error('Conflicting save. Your edits are still pending.');
      }
      throw e;
    }
  }
  async function apply(entry,review) {
    const saved=await save(entry.id,entry.version.id,review,'Individual review',entry);
    if (saved.run.outputGroup && !entry.run.outputGroup) await sync();
    Object.assign(entry,makeEntry(saved,entry));
    ui.put(entry);
    ui.refresh();
    paint();
    return entry.data;
  }
  async function record(entries,decision,note,evidence) {
    const target=e=>({id:e.id,revision:e.version.id,count:e.history.length});
    const saved=await post(endpoint+'/checks',{targets:entries.map(target),decision,note,
      sample:evidence?.sample,filters:evidence?.filters||ui.filters(),rules:evidence?.rules,
      population:evidence?.population});
    for (const [index,e] of entries.entries()) {
      const d=saved[index];
      e.run.decisions.push(d);
      e.history=decisions(e.run,e.version.id);
      e.originalHistory=decisions(e.run,e.run.versions[0].id);
      const latest=ui.find(e.id);
      if (latest && latest!==e) {
        // A fixed link may predate checks of other revisions. Merge only
        // the inspected revision's history without replacing those checks.
        latest.run.decisions=latest.run.decisions.filter(a=>a.revision!==d.revision)
          .concat(e.run.decisions.filter(a=>a.revision===d.revision));
        latest.history=decisions(latest.run,latest.version.id);
        latest.originalHistory=decisions(latest.run,latest.run.versions[0].id);
      }
      const listed=runs.find(r=>r.id===e.id);
      if (listed && !listed.decisions.some(a=>a.evaluation===d.evaluation)) listed.decisions.push(d);
    }
    paint();
  }
  async function approve(entry,approved) {
    const run=await post(runUrl(entry.id)+'/approval',{revision:entry.version.id,approved});
    updateRun(run);
    entry.run=run;
    ui.put(entry);
    paint();
  }
  async function aside(entry) {
    const result=await post(runUrl(entry.id)+'/aside',{revision:entry.version.id,aside:!entry.data.setAside});
    entry.data.setAside=result.aside;entry.run=result;
    updateRun(result);paint();
  }
  async function activity(r,revision,versions=false) {
    const {run}=await api(runUrl(r.id));
    const root=modal('Run '+short(run.id)+' · '+run.input.name);
    const stepName=workflowGraph.runNames(run);
    const selected=revision||run.head;
    const tabs=row(button('All activity',()=>activity(run,selected),!versions),
      button('Saved versions',()=>activity(run,selected,true),versions),copy('Copy link',{run:run.id}));
    root.append(tabs);
    if (!versions) {
      root.append(element('p',run.lastCompleted || 'No completed step yet.'));
      for (const event of [...run.events].reverse()) {
        const item=element('div',null,'hist-item');
        item.append(element('strong',event.kind+(event.detail?.step?' · '+stepName(event.detail.step):'')),element('small',time(event.at)+' · '+(event.by||'Local account')+
          (event.revision?' · v'+(1+run.versions.findIndex(v=>v.id===event.revision)):'')));
        if (event.kind==='Routing decision' && event.detail && window.reviewWorkflows)
          item.append(window.reviewWorkflows.routingDecision(event.detail,stepName));
        if (event.detail) item.append(details('Details',event.detail));
        if (event.revision) item.append(button('Inspect version',()=>activity(run,event.revision,true)));
        root.append(item);
      }
      if (run.snapshot) root.append(button('Prepared text',()=>readingDialog(run)));
      for (const c of run.candidates) root.append(button('Inspect '+stepName(c.step),()=>candidate(run,c)));
      return;
    }
    if (!selected) return root.append(element('p','No review has been saved.'));
    const options=optionVersions(run);
    const previous=run.versions[run.versions.findIndex(v=>v.id===selected)-1]?.id;
    const payload=await api(reviewPath(run.id,selected));
    const first=run.candidates.find(c=>c.result===run.versions[0]?.content) || run.candidates.find(c=>c.result);
    const change=element('div');
    const showDiff=async id=>{
      if (id==='model') {
        const output=await api(runUrl(run.id)+'/candidates/'+encodeURIComponent(first.step));
        const columns=element('div',null,'hist-compare');
        columns.append(element('pre',display(output.raw)),element('pre',display(payload.data.rawReview)));
        change.replaceChildren(columns);
      } else if (id) {
        const old=await api(reviewPath(run.id,id));
        change.replaceChildren(differencesTable(differences(old.data.rawReview,payload.data.rawReview)));
      } else change.replaceChildren(element('pre',display(payload.data.rawReview)));
    };
    const compareOptions=[['','No comparison'],...options];
    if (first) compareOptions.push(['model','First model output · '+stepName(first.step)]);
    root.append(row('Viewing',select(options,selected,v=>activity(run,v,true)),
      button('Open revision',()=>open(run.id,selected)),copy('Copy link to this revision',{run:run.id,revision:selected})),
      row('Compare with',select(compareOptions,previous||'',showDiff),sourceLink(run)),change);
    await showDiff(previous);
  }
  function sourceLink(r) {
    if (!r.pdf) return element('span','Original PDF unavailable','muted');
    const source=element('a','Open PDF'); source.href=runUrl(r.id)+'/pdf';
    source.target='_blank';source.rel='noopener';return source;
  }
  async function candidate(run,c) {
    const payload=await api(runUrl(run.id)+'/candidates/'+encodeURIComponent(c.step));
    const root=modal('Candidate · '+workflowGraph.runNames(run)(c.step));
    root.append(element('p',c.model+' · '+(c.durationMs/1000).toFixed(1)+' s'),
      details('Original output',payload.raw),sourceLink(run));
    if (payload.result) {
      root.append(details('Validated result',payload.result.rawReview));
      if (payload.result.reviewContext?.index_refinement) window.indexRefinement.render(root,payload.result);
      if (run.head) {
        const base=await api(reviewPath(run.id));
        const current=ui.current();
        const entry=current?.id===run.id ? current : makeEntry(base);
        const draft=current?.id===run.id ? ui.draftValue() : base.data.rawReview;
        root.append(differencesTable(differences(draft,payload.result.rawReview,false),['Review','Candidate']));
        if (!readOnly && !payload.result.validationError) root.append(button('Review proposed changes',()=>
          selectChanges(entry,{version:entry.version,data:{rawReview:draft}},payload.result.rawReview,true)));
      }
    }
  }
  async function compare(run) {
    const siblings=runs.filter(r=>r.pdf && r.pdf===run.pdf);
    const choices=siblings.map(r=>[r.id,[r.debtPurpose,short(r.id),time(r.created),r.model].filter(Boolean).join(' · ')]);
    const selected=[run,siblings.find(r=>r.id!==run.id)];
    const revisions=selected.map(r=>r.head);
    const root=modal('Compare runs · same PDF');
    async function draw(){
      const columns=element('div',null,'hist-compare');
      const pair=await Promise.all(selected.map((r,i)=>revisions[i]?api(reviewPath(r.id,revisions[i])):null));
      for (const [i,r] of selected.entries()) {
        const pane=element('section',null,'hist-pane');
        pane.append(select(choices,r.id,id=>{
          selected[i]=siblings.find(o=>o.id===id);revisions[i]=selected[i].head;return draw();
        }));
        if (pair[i]) pane.append(select(optionVersions(r),revisions[i],v=>{revisions[i]=v;return draw();}),
          row(button('Open review',()=>open(r.id,revisions[i])),sourceLink(r)),details('Full review',pair[i].data.rawReview));
        else pane.append(element('p','No answer · '+r.status),sourceLink(r));
        columns.append(pane);
      }
      root.replaceChildren(row(button('Compare originals',()=>{
        selected.forEach((r,i)=>revisions[i]=r.versions[0]?.id);return draw();
      }),button('Compare latest',()=>{selected.forEach((r,i)=>revisions[i]=r.head);return draw();})),columns);
      if (pair.every(Boolean)) root.append(differencesTable(differences(pair[0].data.rawReview,pair[1].data.rawReview,false),['Left','Right']));
      else root.append(element('p','Missing answers are excluded from disagreements.'));
    }
    await draw();
  }


  async function readingDialog(run) {
    const root=modal('Prepared text · '+run.input.name);
    root.append(sourceLink(run));
    if (!run.snapshot) root.append(element('p','Original prepared text unavailable.'));
    else {
      const {text,metadata,flag}=await api(runUrl(run.id)+'/text');
      const shared=run.id!==run.snapshot.ownerRun;
      root.append(element('p',(shared?'Reused from '+short(run.snapshot.ownerRun)+' · no new preparation. Original ':'Prepared in ')+
        (run.snapshot.durationMs/1000).toFixed(1)+' s · Local preparation · '+metadata.pdf_page_count+' pages · OCR '+(metadata.ocr_pages.join(', ')||'none')));
      if (flag) root.append(element('p','Flagged source · '+flag.reason,'error'));
      if (run.status==='confirm' && !readOnly) {
        const columns=element('div',null,'hist-compare');
        const page=metadata.repair?.page||metadata.empty_pages?.[0]||1;
        const pdf=element('iframe');pdf.src=runUrl(run.id)+'/pdf#page='+page;pdf.title='Original PDF';
        const side=element('div');
        if (metadata.repair?.reason) side.append(element('p',metadata.repair.reason,'error'));
        if (metadata.empty_pages?.length) side.append(element('p','No text on pages '+metadata.empty_pages.join(', '),'error'));
        const previous=run.input.fromRun||metadata.repair?.previousRun;
        if (previous) {
          const prior=runs.find(r=>r.id===previous);
          if (prior?.snapshot) {
            try {side.append(details('Previous reading',(await api(runUrl(prior.id)+'/text')).text));}
            catch {side.append(element('p','Previous reading unavailable. Check the PDF.','error'));}
          }
        }
        side.append(element('strong','New reading'),element('pre',text));
        columns.append(pdf,side);
        root.append(columns,element('p','Check missing content and any blank pages against the PDF. Confirm only if the new reading is complete.'),
          button('Confirm reading and continue',async()=>{await control(run,'confirm');dialog.close();},true));
      } else root.append(details('Text by page',text));
      if (!readOnly) root.append(button('Report missing or incorrect text',async()=>{
        const reason=prompt('Describe the omission and page. Automatic reuse will stop on all affected runs.');
        if (reason?.trim()) {await action(run,'flag',{reason});await readingDialog(run);}
      }));
    }
    if (!run.pdf || readOnly) return;
    const choices=row(button('Automatic',()=>rerun(run,'automatic')),button('Read PDF again',()=>rerun(run,'again')));
    if (run.snapshot) choices.append(button('Use original text',()=>rerun(run,'original')),
      button('Read again with OCR and check repair',()=>rerun(run,'repair')));
    root.append(element('strong','Rerun as a new extraction'),element('p','These actions start a new submission with the saved settings. A new model call may incur charges. Prior reviews stay available.','muted'),choices);
  }
  function findings(root,entry) {
    const run=entry.run;
    const revision=entry.version.id;
    const open=run.findings.filter(f=>f.revision===revision || f.state==='hold');
    const panel=details('Findings · '+open.filter(f=>['hold','open'].includes(f.state)).length,element('div'));
    const check=async value=>{
      const changed=await post(runUrl(run.id)+'/findings',{revision,...value});
      const fresh=await api(reviewPath(run.id,revision));
      entry.run=changed;
      entry.data.insertsSql=fresh.data.insertsSql;
      entry.data.legacyInsertsSql=fresh.data.legacyInsertsSql;
      updateRun(changed);
      ui.refresh();
      bar(entry);
      ui.updatePending();
      $('revision-bar').querySelector('.hist-findings').open=true;
    };
    const groups=element('div');
    const byRate=element('input');byRate.type='checkbox';
    function draw(){
      groups.replaceChildren();
      const grouped=new Map();
      for (const f of open) {
        const key=byRate.checked?f.id:f.issue;
        if (!grouped.has(key)) grouped.set(key,[]);
        grouped.get(key).push(f);
      }
      for (const set of grouped.values()) {
        const summary=details(set[0].issue+' · '+set.map(f=>f.scope).join(', '),element('div'));
        for (const f of set) {
          const item=row(element('strong',f.scope),f.evidence,' · '+f.state+(f.reason?' · '+f.reason:''));
          if (!readOnly && f.state==='open') {
            item.append(button('False alarm',()=>{
              const reason=prompt('Optional reason for this revision only');
              if (reason!==null) return check({id:f.id,action:'dismiss',reason});
            }),button('Confirm material error',()=>{
              const reason=prompt('How did you independently verify this material error against the PDF? Confirmation holds SQL for this document.');
              if (reason?.trim()) return check({id:f.id,action:'confirm',reason});
            }));
          }
          if (!readOnly && f.state==='hold' && f.revision!==revision) item.append(button('Verify correction',()=>{
            const reason=prompt('Describe how you checked the corrected assignment and source, including amount and charge basis.');
            if (reason?.trim()) return check({id:f.id,action:'verify',reason});
          }));
          summary.append(item);
        }
        groups.append(summary);
      }
    }
    byRate.onchange=draw;draw();
    panel.classList.add('hist-findings');
    const controls=row(byRate,'Show individual findings');
    if (!readOnly) controls.append(button('Add finding',()=>{
      const scope=prompt('Affected Rate, Schedule or provision');
      const issue=scope && prompt('Question to resolve');
      const evidence=issue && prompt('Page and source passage');
      if (evidence) return check({scope,issue,evidence,action:'open'});
    }));
    panel.append(controls,groups);
    if (open.some(f=>f.state==='hold')) root.append(element('p','SQL is on hold for a confirmed material error. You can download a flagged preview. Verify the correction against its source before using the inserts.','error'));
    root.append(panel);
  }
  function bar(entry) {
    const root=$('revision-bar'),r=entry.run;
    const version=entry.version.id;
    root.hidden=false;
    root.replaceChildren();
    const tools=row(element('strong','Run '+short(r.id)),
      select(optionVersions(r),version,id=>open(r.id,id,{remember:false})),
      button('All activity',()=>activity(r,version)),button('Saved versions',()=>activity(r,version,true)),
      copy('Copy link',{run:r.id}),copy('Copy link to this revision',{run:r.id,revision:version}),
      button('Batch overview',()=>viewBatch(r.batch)),button('Prepared text & rerun',()=>readingDialog(r)));
    if (runs.some(o=>o.id!==r.id && r.pdf && o.pdf===r.pdf)) tools.append(button('Compare runs',()=>compare(r)));
    if (returnTo) tools.prepend(button('Back to list',()=>{
      const {hash,position,batchView:previous}=returnTo;
      batchView=previous;location.hash=hash;
      setTimeout(()=>window.scrollTo(0,position),100);
    }));
    if (window.comparison?.assess) tools.append(button('Assess evidence',()=>window.comparison.assess(r.id,version)));
    if (window.reviewWorkflows) tools.append(button('Improve prompt',()=>window.reviewWorkflows.openPrompt(r.id)));
    root.append(tools);
    if (r.outputGroup) {
      const siblings=runs.filter(o=>o.id!==r.id && o.outputGroup===r.outputGroup);
      root.append(row('Other results from this PDF',...siblings.map(o=>button(
        [o.debtPurpose,o.assignedDebtId ? 'Debt ID '+o.assignedDebtId : 'Unassigned'].join(' · '),
        ()=>open(o.id,null,{remember:false})))));
    }
    if (version!==r.head) root.append(row('Viewing an earlier save. Corrections will be compared with the latest revision.',button('Open latest',()=>open(r.id,null,{remember:false}))));
    if (!r.snapshot) root.append(element('p','Original prepared text unavailable. Source support is unverified.','muted'));
    else api(runUrl(r.id)).then(({flag})=>{
      if (flag && ui.current()===entry) root.append(element('p','Prepared text flagged · '+flag.reason,'error'));
    }).catch(fail);
    if (!r.pdf) root.append(element('p','Original PDF unavailable.','error'));
    if (entry.sourceError) root.append(element('p',entry.sourceError,'error'));
    const checked=r.events.find(e=>e.revision===version && e.detail?.sourceCheck)?.detail.sourceCheck;
    if (checked?.status) root.append(details('Evidence after edit · '+checked.status+
      ' · '+checked.concerns+' concerns · '+checked.affectedRates.length+' affected Rates',checked));
    if (entry.data.reviewContext?.index_refinement) window.indexRefinement.render(root,entry.data);
    findings(root,entry);
  }
  async function importHistory() {
    const root=modal('Import existing history');
    const records=await reviewStore.load(ui.scope(),true);
    root.append(element('p',records.length+' browser records. Local copies stay intact. Browser-only reviews can be lost if you clear storage before importing.'));
    const report=element('div');
    root.append(button('Import into this account',async()=>{
      report.replaceChildren();
      const queue=await reviewStore.load(ui.scope(),true);
      for (const {file,...stored} of queue) {
        let result;
        let record=stored;
        try {
          if (record.orphan) throw new Error('Saved PDF has no linked result. Original kept in this browser.');
          if (record.pending) {
            // The previous extractor owns this job. Only retrieve results, never
            // submit a new extraction or replay one that expired on the server.
            const response=await fetch('/api/extract/'+encodeURIComponent(record.id)+'/result',{cache:'no-store'});
            if (response.status===202) throw new Error('Extraction is still running. Retry import later.');
            if (![200,422].includes(response.status))
              throw new Error('Pending job unresolved. Nothing was resubmitted. Check Browser reviews.');
            const payload=await response.json();
            const data=response.status===422 ? payload.draft : payload;
            if (!data?.rawReview) throw new Error('Incomplete job. Check Browser reviews.');
            delete data.steps;
            const completed=reviewStore.completedReviews({...record,data,finishedAt:Date.now()});
            const [resolved,...others]=await reviewStore.finishPending(ui.scope(),completed,file);
            if (!resolved) throw new Error('This record was removed in another tab.');
            for (const other of others) queue.push({...other,file});
            const {scope,...saved}=resolved;
            record=saved;
          }
          const data=new FormData();
          data.append('record',JSON.stringify(record,(key,value)=>{
            const normalized=key.replaceAll(/[-_]/g,'').toLowerCase();
            if (/apikey|password|authorization|secret|^(access|refresh|auth)?token$/.test(normalized))
              throw new Error('Remove credentials before importing.');
            return value;
          }));
          if (file) data.append('pdf',file);
          const item=await api(endpoint+'/import',{method:'POST',body:data});
          result=item.imported?'Imported'+(item.missingPdf?' · missing source PDF':''):'Already imported';
        } catch (e) {result='Skipped · '+e.message;}
        report.append(element('p',(file?.name||stored.id)+' · '+result));
      }
      await sync();paint();
    },true),report);
  }
  async function evaluations(){
    const box=$('score-snapshots');
    box.hidden=false;
    if (!box.open) return;
    const list=box.querySelector('div');
    const snapshots=await api(endpoint+'/evaluations?summary=true');
    list.replaceChildren();
    for (const s of snapshots) {
      const label=s.batch ? 'Approved escalation · ' : '';
      const score=s.size==null?'Earlier evaluation with limited original input details':
        s.correct+' / '+s.checkedCount+' original manual checks · '+s.size+(s.size===1?' unique PDF':' unique PDFs');
      const body=element('div');
      const item=details(label+time(s.at)+' · '+score,body);
      item.ontoggle=async()=>{
        if (!item.open || body.childElementCount) return;
        try {
          const data=await api(endpoint+'/evaluations/'+encodeURIComponent(s.id));
          item.ontoggle=null;
          body.replaceChildren();
          if (!data.members.length) body.append(element('p','No eligible original results in this group. The revision check is preserved in activity.'));
          for (const m of data.members) body.append(button(short(m.id)+' · '+(m.check||'Unchecked'),()=>open(m.id,m.revision)));
          body.append(details('Inputs, rules and checks at this cutoff',data));
        } catch(error) {body.textContent=error.message;}
      };
      list.append(item);
    }
    if (!snapshots.length) list.append('No checks recorded yet.');
  }
  function workspace() {
    if (!enabled || !panel) return;
    const hash=location.hash;
    const external=['#comparison','#prompts','#workflows','#past','#needs'].includes(hash);
    if (external) {
      for (const id of ['intake','review','review-list','run-panel']) $(id).hidden=true;
      for (const a of $('workspace-tabs').querySelectorAll('a')) {
        if (hash===a.hash) a.setAttribute('aria-current','page');
        else a.removeAttribute('aria-current');
      }
    }
    $('batch-overview').hidden=$('overview-filters').hidden=hash!=='#needs';
    if (hash==='#needs') {
      $('review-list').hidden=false;
      $('list-heading').textContent='Review results';
    }
    if ((!hash || hash==='#results') && !activeBatch && !ui.current()) $('review-list').hidden=true;
    $('comparison-panel').hidden=hash!=='#comparison';
    if (hash==='#comparison' && window.comparison) {
      controller??=window.comparison.mount($('comparison-panel'),{
        open,save,submitTrial,currentBatch:()=>activeBatch,matchingIds:ui.matchingIds
      });
      Promise.resolve(controller.show()).catch(fail);
    } else controller?.hide();
    window.reviewWorkflows?.render(hash);
    if (hash==='#accuracy') evaluations().catch(fail);
    paint();
  }
  async function init(account,adapter) {
    ui=adapter;
    if (!enabled) return;
    panel=$('history-panel');dialog=$('history-dialog');body=$('history-detail');
    $('close-history').onclick=()=>dialog.close();
    $('all-batches').onclick=()=>{selectedBatches.clear();ui.refresh();};
    $('overview-status').onchange=event=>{overviewStatus=event.target.value;ui.refresh();};
    $('overview-search').oninput=event=>{overviewQuery=event.target.value.trim();ui.refresh();};
    $('refresh-overview').onclick=async()=>{
      $('refresh-overview').disabled=true;
      try {await sync();paint();poll();} catch(error) {fail(error);}
      finally {$('refresh-overview').disabled=false;}
    };
    $('workspace-tabs').querySelectorAll('a').forEach(a=>a.hidden=false);
    $('workspace-tabs').querySelector('[href="#results"]').textContent='New extraction';
    $('workspace-tabs').querySelector('[href="#past"]').onclick=()=>{batchView=null;paint();};
    $('storage-label').textContent='Saved in the shared account. Browser deletion does not remove these reviews.';
    $('score-snapshots').ontoggle=()=>{if ($('score-snapshots').open) evaluations().catch(fail);};
    readOnly=account.historyReadOnly;
    if (readOnly) {
      $('extract').disabled=true;
      ui.message('Shared history is read-only during recovery.');
    }
    await sync();
    if (window.reviewWorkflows) await window.reviewWorkflows.init({request:ui.request,submitTrial,watchTrial});
    const run=url.searchParams.get('run'),batch=url.searchParams.get('batch'),revision=url.searchParams.get('revision');
    if (run) {
      const found=runs.find(r=>r.id===run);
      if (!found) throw new Error('No such saved run in this account.');
      activeBatch=found.batch;
      if (found.head) await open(run,revision,{remember:false});
      else await activity(found);
    } else if (batch) {
      if (!runs.some(r=>r.batch===batch)) throw new Error('No such batch in this account.');
      viewBatch(batch);
    } else {
      const batches=new Set(runs.filter(pending).map(r=>r.batch));
      if (batches.size===1) [activeBatch]=batches;
    }
    workspace();
    poll();
  }
  return {enabled,init,workspace,open,apply,record,approve,aside,bar,submit,libraryIdentity,loadFile,fail,api,reviewPath,
    activeBatch:()=>activeBatch,inReviewScope,inOverview,updateOverview,held};
})();
