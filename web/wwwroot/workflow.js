// Shared drafts and immutable versions are separate. All instructions, source
// passages, model answers and differences are inserted as text, never HTML.
window.reviewWorkflows = (() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const root = '/api/history';
  const endpoint = root + '/workflows';
  // One vocabulary for the diagram, inspector, picker and drag palette.
  const operations={
    schedules:['Identify Schedules','Map each levy, Area and escalation rule. Save coverage and a supporting quote for each Schedule.',
      'M4 5h16v14H4z M4 10h16 M9 10v9'],
    rates:['Extract Rates','Assign Rates using a Schedule map and all prepared pages. Check missing Schedules and return a complete answer.',
      'M4 6h16 M4 12h16 M4 18h16 M15 4v16'],
    independent:['Schedules + Rates','Read the prepared pages and extract Schedules and Rates together in one call.',
      'M6 3h8l4 4v14H6z M9 11h6 M9 15h6'],
    assessment:['Evidence inventory','Read prepared pages independently for scoring. One inventory serves every score condition.',
      'M8 5h12v15H4V5h4 M9 3h6v4H9z M8 13l3 3 5-6'],
    table:['Read printed rows','Read rows from the original PDF. Reconcile them with a complete answer.',
      'M3 5h18v14H3z M3 10h18 M3 15h18 M12 5v14'],
    reconciliation:['Reconcile inputs','Combine answers or checks. Include at least one complete answer.',
      'M5 4v3q0 5 7 5t7-5V4 M12 12v8m-4-4 4 4 4-4'],
    refinement:['Review one answer','Check the answer against the prepared pages and propose corrections.',
      'M5 12l4 4L19 6'],
    index:['Refine index rules','Check escalation rules against the available index catalog.',
      'M4 4v16h16 M8 15l4-5 3 2 5-7'],
    evidence:['Check charge basis','Verify the unit each Rate applies to. Reconcile findings with a complete answer.',
      'M16 10a6 6 0 1 1-12 0 6 6 0 1 1 12 0 M15 15l5 5'],
    fallback:['Fallback on failure','Extract Schedules and Rates together only if the selected extraction returns no answer.',
      'M4 10h10a5 5 0 0 1 0 10h-3 M9 5l-5 5 5 5']
  };
  const kinds=Object.fromEntries(Object.entries(operations).map(([kind,[label]])=>[kind,label]));
  const pagesId='@pages';
  const defaultPages={forceOcr:false,ocrBelowChars:300,reuse:true};
  const external = {jev: 'TypeSafe Jev',clairic: 'Cloudflare Clairic'};
  const doc = id => root + '/runs/' + encodeURIComponent(id);
  const clone = value => structuredClone(value);
  const short = id => id?.slice(0,8);
  const pretty = value => typeof value === 'string' ? value : JSON.stringify(value,null,2);
  const same = (a,b) => JSON.stringify(a) === JSON.stringify(b);
  const title = item => item ? item.name+' · '+short(item.id) : 'Original baseline';
  const itemById = id => config.versions.find(item=>item.id===id);
  const model = () => $('model').value.trim() || $('model').defaultValue;
  const post = (action,value,options={}) => request(endpoint+'/'+action,{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(value),...options});
  const node = (tag,text,cls) => {
    const element = document.createElement(tag);
    if (text != null) element.textContent=text;
    if (cls) element.className=cls;
    return element;
  };
  function box(cls,...children) {
    const block=node('div',null,cls); block.append(...children); return block;
  }
  const row = (...children) => box('row wf-row',...children);
  function details(name,...children) {
    const disclosure=node('details');
    disclosure.append(node('summary',name),...children);
    return disclosure;
  }
  function field(name,control) {
    const label=node('label',name); label.append(control); return label;
  }
  function button(text,action,primary=false) {
    const b=node('button',text,primary?'':'secondary');
    b.type='button';
    b.onclick=async()=>{
      b.disabled=true;
      try {await action(b);} catch(error){report(error.message,true);}
      finally {
        b.disabled=false;
        if (b.id==='wf-publish' || b.id==='wf-test') editors.workflow.validate();
      }
    };
    return b;
  }
  function options(select,items,selected) {
    select.replaceChildren(...items.map(([id,name])=>new Option(name,id)));
    if (items.some(([id])=>id===selected)) select.value=selected;
  }
  function choose(label,items,value,change) {
    const select=node('select');
    select.setAttribute('aria-label',label);
    options(select,items,value);
    select.onchange=()=>Promise.resolve(change(select.value)).catch(e=>report(e.message,true));
    return select;
  }
  const input = (value,change) => {
    const control=node('input'); control.value=value;
    control.oninput=()=>change(control.value);
    return control;
  };
  function anchor(text,href) {
    const a=node('a',text); a.href=href; return a;
  }
  function report(text,error=false,kind=active) {
    const local=$('wf-trial-message');
    if (kind==='workflow' && local && local.closest('dialog').open && error) {
      local.textContent=text;
      return;
    }
    const status=$('wf-'+kind+'-status') || $('progress');
    status.textContent=text;
    status.className=error?'error':'muted';
  }
  let request,submitTrial,watchTrial,config,runs=[],active,previewTimer,previewTicket=0,previewController,chosenRun;
  const editors={};
  const slots=['prompt','workflow'];
  const scoreCondition=()=>({kind:'scoreBelow',threshold:90});
  const blankNode=(id,kind,inputs=[],provider='openai')=>({
    id,kind,inputs,provider,model:provider==='jev'?'jev-1.16.0':provider==='clairic'?'clairic':null,
    prompt:id==='baseline' || !workflowGraph.promptable(kind)?null:config.defaults.prompt,required:id==='baseline'
  });
  function preset(key) {
    const primary=blankNode('baseline','independent');
    const nodes=[primary];
    const add=(id,kind,inputs,provider)=>{
      const step=blankNode(id,kind,inputs,provider);
      nodes.push(step);
      return step;
    };
    if (key==='staged' || key==='compare') {
      if (key==='staged') nodes.length=0;
      const map=add('map','schedules',[]), rates=add('prices','rates',[map.id]);
      rates.prompt=null;
      return {primary:rates.id,nodes,concurrency:2,parallelBaseline:key==='compare'};
    }
    if (key==='custom')
      return {primary:'independent1',nodes:[blankNode('independent1','independent')],concurrency:2};
    if (key==='fallback') {
      add('backup','fallback',['baseline']);
    } else if (key==='score') {
      add('source','assessment',[]);
      add('review','refinement',['baseline']).condition=scoreCondition();
    } else if (key==='disagree') {
      add('second','independent',[]);
      add('join','reconciliation',['baseline','second']).condition={kind:'disagreement'};
    } else if (key==='pair') {
      add('second','independent',[]);
      add('join','reconciliation',['baseline','second']);
      add('source','assessment',[]);
    } else if (key==='reviews') {
      add('review_a','refinement',['baseline']);
      add('review_b','refinement',['baseline']);
      add('join','reconciliation',['review_a','review_b']);
    } else if (key==='specialists') {
      add('printed','table',[]);
      add('refine_index','index',['baseline']);
      add('charge','evidence',['baseline']);
      add('join','reconciliation',['baseline','printed','refine_index','charge']);
    } else if (key==='evidence') {
      add('charge','evidence',['baseline']);
      add('jev','evidence',['baseline'],'jev');
    } else if (key==='table') {
      add('printed','table',[],'clairic');
      add('vision','table',[]);
      add('join','reconciliation',['baseline','printed','vision']);
    } else if (key==='index') {
      add('refine_index','index',['baseline']);
      add('source','assessment',[]);
    }
    return {primary:primary.id,nodes,concurrency:2,parallelBaseline:nodes.some(n=>n.id!=='baseline' && workflowGraph.source(n.kind))};
  }

  function editable(kind,value) {
    if (kind==='prompt') return typeof value?.prompt?.instructions==='string' && typeof value.prompt.rules==='string';
    return Array.isArray(value?.nodes) && value.nodes.length<=32 &&
      value.nodes.every(n=>typeof n?.id==='string' && /^[a-z][a-z0-9_-]{0,39}$/.test(n.id) &&
        Object.hasOwn(kinds,n.kind) && Array.isArray(n.inputs) && n.inputs.every(id=>typeof id==='string')) &&
      new Set(value.nodes.map(n=>n.id)).size===value.nodes.length;
  }
  function studio(kind) {
    const draft=config.drafts[kind];
    const unreadable=draft && !editable(kind,draft.content) ? draft : null;
    const published=itemById(config.defaults[kind]);
    const content=draft && !unreadable ? draft : editable(kind,published?.content) ? published : null;
    return {
      kind, value:clone(content?.content || (kind==='prompt'?{prompt:config.original}:preset('base'))),
      name:content?.name || (kind==='prompt'?'Extraction instructions':'My workflow'),
      summary:content?.summary || '', origin:content?.origin || 'reviewer', basedOn:content?.basedOn || null,
      expected:config.drafts[kind]?.id || null,expectedDefault:config.defaults[kind],
      dirty:false, timer:0, saving:null, conflict:null, unreadable
    };
  }

  async function init(api) {
    if ($('wf-prompt')) return;
    ({request,submitTrial,watchTrial}=api);
    config=await request(endpoint);
    $('settings-tab').after(anchor('Prompts','#prompts'));
    for (const kind of slots) {
      const section=node('section',null,'wf-studio');
      section.id='wf-'+kind;
      section.hidden=true;
      document.querySelector('main.cfd-page').append(section);
      editors[kind]=studio(kind);
    }
    const pick=choose('Workflow for the next batch',[],null,()=>labelSelection());
    pick.id='wf-next';
    const batch=$('orchestration');
    batch.classList.add('wf-settings');
    $('run-settings').prepend(field('Workflow for the next batch',pick));
    const caption=node('span');caption.id='wf-batch-caption';
    const settings=details('Next extraction',$('run-settings'),batch.querySelector('p.muted'));
    settings.id='wf-batch-settings';
    settings.querySelector('summary').append(caption);
    batch.replaceChildren(settings,$('back-to-extraction'));
    const link=anchor('','#workflows'); link.id='wf-selection';
    $('selected-model').after(link);
    for (const control of [link,$('selected-model')]) control.addEventListener('click',()=>{settings.open=true;});
    const refresh=()=>{labelSelection();editors.workflow.refreshModels();};
    $('model').addEventListener('input',refresh);
    $('reset-model').addEventListener('click',refresh);
    updateSelection(true);
    for (const kind of slots) build(kind);
    window.addEventListener('beforeunload',event=>{
      if (!Object.values(editors).some(e=>e.dirty || e.saving)) return;
      event.preventDefault(); event.returnValue='';
    });
    render(location.hash);
  }

  function labelSelection() {
    const version=title(itemById(selected()));
    $('wf-selection').textContent='Workflow · '+version;
    $('wf-batch-caption').textContent=version+' · '+model();
  }
  function updateSelection(reset=false) {
    const pick=$('wf-next');
    options(pick,[['baseline','Original baseline'],...config.versions.filter(v=>v.kind==='workflow')
      .map(v=>[v.id,title(v)+(config.defaults.workflow===v.id?' · default':'')])],
      reset ? config.defaults.workflow || 'baseline' : pick.value);
    labelSelection();
  }
  const selected = () => $('wf-next')?.value || 'baseline';

  async function confirmProviders(selection) {
    if (!selection || selection==='baseline' || selection.startsWith('prompt:')) return true;
    let workflow;
    if (selection.startsWith('saved:')) workflow=await request(doc(selection.slice(6))+'/workflow');
    else {
      // Bind the prompt to the selected version. The server checks the same
      // immutable identifier again when it freezes the submission.
      const state=await request(endpoint);
      const version=selection.startsWith('draft:') ?
        [state.drafts.workflow].find(v=>v?.id===selection.slice(6)) :
        state.versions.find(v=>v.kind==='workflow' && v.id===selection);
      if (!version) throw new Error('Workflow changed. Review the selected version before running.');
      workflow=version.content;
    }
    const names=[...new Set(workflow.nodes.map(n=>n.provider).filter(p=>p!=='openai'))];
    if (!names.length) return true;
    return confirm('Authorize this submission to '+names.map(p=>external[p]).join(' and ')+
      '? Jev receives cited page text and charge proposals. Clairic receives original PDFs. '+
      'Only selected providers are called. External usage may be billed.');
  }

  function render(hash) {
    if (!$('wf-prompt')) return;
    const prior=active;
    active=hash==='#prompts'?'prompt':hash==='#workflows'?'workflow':null;
    if (prior==='workflow' && active!==prior) editors.workflow.leave();
    for (const kind of slots) $('wf-'+kind).hidden=active!==kind;
    if (!active || prior===active) return;
    if (active==='prompt') preview();
    else editors.workflow.refreshModels();
    updateInputs().catch(e=>report(e.message,true));
  }

  function build(kind) {
    const editor=editors[kind];
    editor.stopTrial?.();
    editor.trial=null;
    const section=$('wf-'+kind);
    const prompt=kind==='prompt';
    const header=node('section',null,'card wf-toolbar');
    const name=input(editor.name,v=>{editor.name=v;touch(editor);});
    name.id='wf-'+kind+'-name'; name.maxLength=120;
    const summary=input(editor.summary,v=>{editor.summary=v;touch(editor);});
    summary.placeholder='What changed and why'; summary.maxLength=1000;
    const status=node('span','Editing a shared draft. Saved work stays separate from published versions.','muted');
    status.id='wf-'+kind+'-status'; status.setAttribute('role','status');
    const label=node('span',null,'wf-default'); label.id='wf-'+kind+'-default';
    const save=button('Save draft',()=>saveDraft(editor,true));
    const publish=button('Publish',()=>publishDraft(editor),true);
    if (!prompt) publish.id='wf-publish';
    const heading=row(node('h2',prompt?'Prompt playground':'Workflow editor'),label);
    header.append(heading,row(field('Draft name',name),field('Change summary',summary),save,publish));
    if (prompt) header.append(status);
    else {
      status.textContent=editor.expected?'Draft saved':'Unpublished edits autosave';
      const meta=box('wf-meta',field('Change summary',summary),save,label);
      meta.hidden=true;
      const edit=button('Details',()=>{
        meta.hidden=!meta.hidden;
        edit.setAttribute('aria-expanded',String(!meta.hidden));
        if (!meta.hidden) summary.focus();
      });
      edit.setAttribute('aria-expanded','false');
      const versions=button('Versions',()=>$('wf-workflow-versions').showModal());
      const test=button('Test draft',async()=>{
        $('wf-trial-message').textContent='';
        $('wf-workflow-trial').showModal();
        await updateInputs();
      });
      test.id='wf-open-test';
      header.replaceChildren(box('wf-head',field('Shared draft',name),status,edit,versions,test,publish),meta);
    }
    if (editor.unreadable) header.append(box('wf-notice',
      node('strong','The shared draft could not be opened.'),
      node('p','A working copy is open. Autosave is paused. Use Save draft to explicitly replace the unreadable version.'),
      details('Inspect saved draft',node('pre',pretty(editor.unreadable)))));
    const conflict=node('div',null,'wf-conflict'); conflict.id='wf-'+kind+'-conflict';
    const body=node('section',null,'card'); body.id='wf-'+kind+'-body';
    const panel=()=>prompt?node('section',null,'card'):node('dialog',null,'wf-panel');
    const versions=panel(); versions.id='wf-'+kind+'-versions';
    const trial=panel(); trial.id='wf-'+kind+'-trial';
    section.replaceChildren(header,conflict,body,trial,versions);
    buildTrial(trial,editor);
    if (prompt) buildPrompt(body,editor); else buildGraph(body,editor);
    renderVersions(editor);
  }

  function touch(editor) {
    editor.dirty=true;
    if (editor.trial?.warning) editor.trial.warning.hidden=false;
    clearTimeout(editor.timer);
    report('Unsaved changes',false,editor.kind);
    if (!editor.unreadable)
      editor.timer=setTimeout(()=>saveDraft(editor).catch(e=>report(e.message,true,editor.kind)),850);
    if (editor.kind==='prompt' && active==='prompt') preview();
  }
  async function saveDraft(editor,explicit=false) {
    if (editor.conflict) throw new Error('Resolve the shared draft conflict first.');
    if (editor.unreadable && !explicit) throw new Error('Use Save draft to replace the unreadable draft first.');
    if (editor.unreadable && !confirm('Replace the unreadable shared draft with this working copy?')) return;
    clearTimeout(editor.timer);
    if (editor.saving) await editor.saving;
    if (!explicit && !editor.dirty && editor.expected) return editor.expected;
    if (!editor.name.trim()) throw new Error('Name this draft before saving.');
    const current=clone({kind:editor.kind,name:editor.name,summary:editor.summary,origin:editor.origin,
      content:editor.value,basedOn:editor.basedOn,expected:editor.expected,expectedDefault:editor.expectedDefault});
    editor.dirty=false;
    editor.saving=(async()=>{
      try {
        const result=await post('draft',current);
        editor.expected=result.id;
        config.drafts[editor.kind]=result;
        if (editor.unreadable) {
          editor.unreadable=null;
          $('wf-'+editor.kind).querySelector('.wf-toolbar .wf-notice')?.remove();
        }
        report(editor.dirty?'Unsaved changes':editor.kind==='workflow'?'Draft saved':'Draft saved · '+short(result.id),false,editor.kind);
      } catch (error) {
        editor.dirty=true;
        if (error.status===409 || error.message.includes('Another session')) await conflicts(editor);
        throw error;
      } finally {editor.saving=null;}
    })();
    await editor.saving;
    return editor.expected;
  }
  async function publishDraft(editor) {
    if (editor.kind==='workflow' && problems(editor.value).size)
      throw new Error('Resolve the errors in the diagram before publishing.');
    const id=await saveDraft(editor);
    if (editor.dirty) throw new Error('The draft changed. Review it again.');
    const effect=editor.kind==='prompt'?
      'This sets the default for new steps. Existing workflows keep their pinned prompts until you edit and publish them.':
      'New batches use this workflow. Existing batches keep their frozen versions.';
    if (!confirm('Publish '+editor.name+'? '+effect)) return;
    await switchDefault(editor,'publish',id);
  }
  async function switchDefault(editor,action,id) {
    try {
      const version=await post(action,{kind:editor.kind,id,expectedDefault:editor.expectedDefault});
      config.defaults[editor.kind]=editor.expectedDefault=version.id;
      if (!itemById(version.id)) config.versions.unshift(version);
      const state=await request(endpoint);
      config.audit=state.audit;
      if (editor.kind==='workflow') updateSelection(true);
      else editors.workflow.refreshModels();
      renderVersions(editor);
      report((action==='publish'?'Published ':'Restored ')+title(version),false,editor.kind);
    } catch (e) {
      if (e.status===409 || e.message.includes('changed')) await conflicts(editor);
      throw e;
    }
  }

  function renderVersions(editor) {
    const kind=editor.kind;
    $('wf-'+kind+'-default').textContent='Default · '+title(itemById(config.defaults[kind]));
    const panel=$('wf-'+kind+'-versions');
    const versions=config.versions.filter(v=>v.kind===kind);
    const list=details('Permanent versions ('+versions.length+')');
    if (!versions.length) list.append(node('p','Publish your first version to enable restore.','muted'));
    for (const version of versions) {
      const copy=button('Copy to draft',()=>{
        if (!confirm('Replace the current shared draft with a copy of this version?')) return;
        editor.value=clone(version.content);
        editor.name=version.name+' copy';editor.basedOn=version.id;
        editor.summary='Based on '+title(version);
        editor.origin='reviewer';build(kind);touch(editor);
      });
      const restore=button('Restore',()=>switchDefault(editor,'restore',version.id));
      restore.disabled=version.id===config.defaults[kind];
      const history=details('Inspect '+title(version),node('pre',pretty(version.content)));
      list.append(box('wf-version',row(node('strong',title(version)),copy,restore),
        node('span',new Date(version.at).toLocaleString()+' · '+(version.by||'local')+' · '+version.origin,'muted'),
        node('p',version.summary),history));
    }
    const audit=details('Default changes');
    for (const change of config.audit.filter(a=>a.kind===kind))
      audit.append(node('p',new Date(change.at).toLocaleString()+' · '+(change.by||'local')+
        ' · '+change.action+' · '+title(itemById(change.previous))+' → '+title(itemById(change.current))));
    panel.replaceChildren(list,audit);
    if (kind==='workflow') {
      list.open=true;
      panel.prepend(panelHeading(panel,'Workflow versions'),
        node('p','Default · '+title(itemById(config.defaults.workflow)),'wf-default'));
    }
  }

  function panelHeading(panel,text) {
    panel.setAttribute('aria-label',text);
    return row(node('h2',text),button('Close',()=>panel.close()));
  }

  // The stage chooser can be open inside the expanded editor.
  function closeDialogs(studio) {
    for (const panel of [...studio.querySelectorAll('dialog[open]')].reverse()) panel.close();
  }

  async function conflicts(editor) {
    const latest=await request(endpoint);
    const kind=editor.kind;
    const current=latest.drafts[kind];
    editor.conflict=latest;
    const panel=$('wf-'+kind+'-conflict');
    // The choices below refer to the captured objects. Replacing the graph
    // (preset, undo, version copy) would otherwise bypass a teammate's edits.
    const studio=$('wf-'+kind);
    closeDialogs(studio);
    for (const child of studio.children) child.inert=child!==panel;
    const pending=editor.value;
    const keys=kind==='prompt'?['instructions','rules']:['nodes','primary','concurrency','parallelBaseline','pages'];
    const invalid=current && !editable(kind,current.content);
    const incoming=invalid?null:kind==='prompt'?current?.content.prompt:current?.content;
    const mine=kind==='prompt'?pending.prompt:pending;
    const picks=[];
    panel.replaceChildren(node('h3','Shared work changed'),
      node('p','Choose your edits to reapply over the newer draft. Leave a box clear to keep the server version.'),
      node('p','Latest default · '+title(latest.versions.find(v=>v.id===latest.defaults[kind]))));
    function compareFields(local,remote,fields) {
      if (!remote) return;
      for (const key of fields) {
        if (same(local[key],remote[key])) continue;
        const check=node('input');check.type='checkbox';picks.push({check,key,local,remote});
        panel.append(row(field('Use my '+key,check)),
          box('wf-split',details('Latest',node('pre',pretty(remote[key]))),details('Mine',node('pre',pretty(local[key])))));
      }
    }
    compareFields(editor,current,['name','summary','origin','basedOn']);
    compareFields(mine,incoming,keys);
    panel.append(button('Reapply to the latest draft',()=>{
      for (const {check,key,local,remote} of picks) if (!check.checked) local[key]=clone(remote[key]);
      config.versions=latest.versions;config.defaults[kind]=editor.expectedDefault=latest.defaults[kind];
      config.drafts[kind]=current;
      editor.expected=current?.id||null;editor.conflict=null;editor.unreadable=invalid?current:null;
      build(kind);touch(editor);
    }));
    panel.scrollIntoView({block:'nearest'});
  }


  function buildPrompt(body,editor) {
    const value=editor.value.prompt;
    const instructions=node('textarea'); instructions.value=value.instructions; instructions.id='wf-instructions';
    instructions.spellcheck=false;
    const rules=node('textarea'); rules.id='wf-rules';rules.spellcheck=false;
    const previewText=node('pre','Preparing the read-only preview…','wf-preview');
    previewText.id='wf-rendered';
    const chapters=value.rules.split(/\n\n(?=[A-Z][^\n]{2,65}\n-\s)/);
    const section=choose('Rules section',chapters.map((chunk,i)=>[String(i),chunk.split('\n')[0]||'Section '+(i+1)]),
      '0',refreshRule);
    const mode=choose('Edit mode',[['section','By section'],['full','Full instructions']],'section',refreshRule);
    const fieldSection=field('Section',section);
    function refreshRule() {
      fieldSection.hidden=mode.value==='full';
      rules.value=mode.value==='full'?value.rules:chapters[Number(section.value)] || '';
    }
    refreshRule();
    instructions.oninput=()=>{value.instructions=instructions.value;touch(editor);};
    rules.oninput=()=>{
      if (mode.value==='full') {
        value.rules=rules.value;
        chapters.splice(0,chapters.length,...value.rules.split(/\n\n(?=[A-Z][^\n]{2,65}\n-\s)/));
        options(section,chapters.map((chunk,i)=>[String(i),chunk.split('\n')[0]||'Section '+(i+1)]),section.value);
      } else {
        chapters[Number(section.value)]=rules.value;
        value.rules=chapters.join('\n\n');
      }
      touch(editor);
    };
    const source=choose('Source for preview',[['','No RMA · placeholder']],'',async id=>{
      chosenRun=id || null; preview(); await showExample();
    });
    source.id='wf-example';
    const promptDetails=box('wf-edit',row(field('Mode',mode),fieldSection),
      field('Instructions',instructions),field('Domain rules',rules));
    const previewPane=box('wf-edit',node('h3','Complete prompt'),field('Protected source',source),
      node('span','Local render · Generated schema, template and source are read-only.','muted'),previewText);
    const example=box('wf-example');example.id='wf-correction';
    const suggestion=node('textarea'); suggestion.id='wf-suggestion';
    suggestion.placeholder='Describe the general behavior to improve, such as checking each class against its own charge basis.';
    const proposals=node('div');proposals.id='wf-proposals';
    const ask=button('Request proposed edits',async()=>{
      if (!suggestion.value.trim()) throw new Error('Describe a change first.');
      if (!confirm('Send this draft, request and selected example to '+model()+' using the server key? This is a paid model call.')) return;
      const response=await post('suggest',{prompt:value,request:suggestion.value,model:model(),confirm:true,runId:chosenRun});
      proposals.replaceChildren(node('p','Inspect the suggestions before applying them.','muted'));
      if (!response.suggestions.length) proposals.append(node('p','No change suggested.'));
      for (const proposal of response.suggestions) {
        const change=node('textarea'); change.value=proposal.after;
        const item=box('wf-version',node('strong',proposal.reason),node('p',proposal.example),
          node('pre',proposal.before),field('Proposed '+proposal.section,change));
        item.append(row(button('Apply to draft',()=>{
          const {section,before}=proposal;
          if (!['instructions','rules'].includes(section) || !before || value[section].split(before).length!==2)
            throw new Error('This suggestion no longer matches one unique place. Compare the current draft first.');
          value[section]=value[section].replace(before,()=>change.value);
          editor.origin='agent';
          const pending=[...proposals.children].filter(child=>child!==item);
          buildPrompt(body,editor);$('wf-proposals').append(...pending);touch(editor);
        }),button('Dismiss',()=>item.remove())));
        proposals.append(item);
      }
      proposals.append(details('Usage',node('pre',pretty(response.usage))));
    });
    const panel=details('Suggest an improvement',field('Desired change',suggestion),ask,proposals);
    panel.id='wf-suggestions';
    body.replaceChildren(example,panel,box('wf-split',promptDetails,previewPane));
    if (active==='prompt') {updateInputs().catch(e=>report(e.message,true));preview();}
  }

  function preview() {
    clearTimeout(previewTimer);
    previewController?.abort();
    const ticket=++previewTicket;
    const output=$('wf-rendered');
    output.textContent='Rendering the current draft locally…';
    previewTimer=setTimeout(async()=>{
      const controller=new AbortController();
      previewController=controller;
      try {
        const result=await post('preview',{prompt:editors.prompt.value.prompt,runId:chosenRun},
          {signal:controller.signal});
        if (ticket===previewTicket) output.textContent=result.rendered;
      } catch (error) {
        if (ticket===previewTicket) output.textContent=error.message;
      }
    },450);
  }

  async function showExample() {
    const panel=$('wf-correction');
    panel.replaceChildren();
    const id=chosenRun;
    if (!id) return;
    const [saved,configuration]=await Promise.all([request(doc(id)+'/review'),request(doc(id)+'/workflow')]);
    if (chosenRun!==id) return;
    const first=saved.original.rawReview, latest=saved.data.rawReview;
    const evidence=first.review_context?.evidence?.filter(a=>a.quote) || [];
    const changed=diffFields(first,latest);
    const pin=configuration.nodes.find(n=>n.id===configuration.primary)?.prompt || 'baseline';
    const original=configuration.prompts[pin];
    panel.append(node('h3','Change review · '+saved.run.input.name),
      node('p','Original configuration · '+configuration.name+' · '+short(configuration.id)),
      node('p',changed.length?changed.length+' changed values in the latest saved revision.':'No saved correction on this run.','muted'));
    const firstChange=changed[0];
    const anchor=firstChange ? evidence.find(e=>e.record_key===firstChange.record &&
      e.field_name===firstChange.field) : evidence[0];
    if (anchor) panel.append(node('blockquote','Page '+anchor.page+' · '+anchor.quote));
    else if (firstChange) panel.append(node('p','No citation for this changed value. Check the source before proposing a change.','muted'));
    if (firstChange) panel.append(node('strong',firstChange.path+' · '+pretty(firstChange.before)+' → '+pretty(firstChange.after)));
    panel.append(details('Original and corrections',node('pre',pretty(changed.length?changed:first))));
    if (original && !same(original,editors.prompt.value.prompt)) {
      panel.append(details('This run used a different prompt. Compare before editing.',
        box('wf-split',box('wf-edit',node('h4','Run prompt'),node('pre',pretty(original))),
          box('wf-edit',node('h4','Current draft'),node('pre',pretty(editors.prompt.value.prompt))))));
    }
  }

  function diffFields(before,after) {
    const changes=[];
    for (const [table,key] of [['cfd_schedules','schedule_key'],['cfd_rates','rate_key']]) {
      const old=before?.[table] || [], next=after?.[table] || [];
      const keys=new Set([...old,...next].map(r=>r[key]));
      for (const id of keys) {
        const a=old.find(r=>r[key]===id), b=next.find(r=>r[key]===id);
        if (!a || !b) {changes.push({record:id,path:table+'.'+id,before:a??null,after:b??null});continue;}
        for (const field of new Set([...Object.keys(a),...Object.keys(b)])) {
          if (!same(a[field],b[field])) changes.push({record:id,field,path:id+'.'+field,before:a[field],after:b[field]});
        }
      }
    }
    return changes;
  }

  // Generated keys are useful within one review, never across independent
  // readings. Pair the governing Schedules first, then their Rate assignments.
  function trialDifferences(before,after) {
    const changes=[];
    const normalize=value=>String(value??'').trim().toLowerCase().replace(/\s+/g,' ');
    const scope=(row,fields)=>fields.map(key=>normalize(row[key]));
    const scheduleFields=['rate_type_id','cfd_area'];
    const rateFields=['class_name','land_use','min_sqft','max_sqft'];
    const quotes=(review,key)=>new Set((review.review_context?.evidence||[])
      .filter(e=>e.record_key===key && e.page && normalize(e.quote))
      .map(e=>JSON.stringify([e.page,normalize(e.quote)])));
    const rows=(review,list,fields,key)=>list.map(row=>{
      const values=scope(row,fields);
      return {row,identity:JSON.stringify(values),
        label:fields.flatMap((name,i)=>values[i]?[name+' '+values[i]]:[]).join(' · '),
        citations:quotes(review,row[key])};
    });
    const cites=(a,b)=>[...a.citations].some(q=>b.citations.has(q));
    function pair(left,right,parent,visit) {
      const groups=new Map();
      for (const [side,items] of [[0,left],[1,right]]) for (const item of items) {
        if (!groups.has(item.identity)) groups.set(item.identity,[[],[]]);
        groups.get(item.identity)[side].push(item);
      }
      for (const [a,b] of groups.values()) {
        const label=parent+' · '+((a[0]||b[0]).label||'No selector');
        const paired=new Set();
        const single=a.length===1 && b.length===1 && a[0].label;
        for (const source of a) {
          const options=single ? b : b.filter(candidate=>cites(source,candidate));
          if (options.length!==1 || !single && a.filter(other=>cites(other,options[0])).length!==1) continue;
          const target=options[0];
          paired.add(target);
          for (const field of new Set([...Object.keys(source.row),...Object.keys(target.row)])) {
            if (['schedule_key','rate_key','cfd_schedule_id','cfd_rate_id','class_id','debt_id','display_order'].includes(field)) continue;
            const oldValue=source.row[field]??null, newValue=target.row[field]??null;
            if (!same(oldValue,newValue)) changes.push({scope:label,field,before:oldValue,after:newValue});
          }
          if (visit) visit(source.row,target.row,label);
        }
        if (paired.size<a.length || paired.size<b.length) changes.push({
          scope:label,review:'No unique source match. Inspect the governing clause or selector.',
          unmatchedBefore:a.length-paired.size,unmatchedAfter:b.length-paired.size
        });
      }
    }
    if (![before,after].every(r=>Array.isArray(r.cfd_schedules) && Array.isArray(r.cfd_rates)))
      return [{review:'Source alignment requires two Schedule and Rate reviews.'}];
    const schedules=r=>rows(r,r.cfd_schedules,scheduleFields,'schedule_key');
    const rates=(r,s)=>rows(r,r.cfd_rates.filter(x=>x.schedule_key===s.schedule_key),rateFields,'rate_key');
    pair(schedules(before),schedules(after),'Schedule',(a,b,label)=>{
      pair(rates(before,a),rates(after,b),label+' · Rate');
    });
    return changes;
  }

  async function openPrompt(runId) {
    chosenRun=runId;
    location.hash='prompts';
    await updateInputs();
    await showExample();
    $('wf-suggestions').open=true;
    $('wf-suggestion').focus();
    preview();
  }


  const graph=workflowGraph;
  const problems=flow=>graph.problems(flow,new Set(config.versions.filter(v=>v.kind==='prompt').map(v=>v.id)));

  function buildGraph(body,editor) {
    let flow=editor.value, selected=flow.primary, layout, wiring, drag, labels;
    const name=id=>id===pagesId?'Read pages':labels.get(id) || 'Missing step';
    const stageNumber=rank=>rank+1;
    const undo=[],redo=[];
    const get=id=>flow.nodes.find(n=>n.id===id);
    const current=()=>get(selected);
    const tile=id=>id===pagesId?art.querySelector('.wf-root'):$('wf-step-'+id);
    const action=(label,run,cls='')=>{
      const control=node('button',label,cls);
      control.type='button';
      control.onclick=run;
      return control;
    };
    const hint=node('span',null,'wf-hint');
    hint.setAttribute('role','status');
    const cancel=action('Cancel',()=>startWire(null));
    const instructions=box('wf-instructions',hint,cancel);
    const canvas=box('wf-canvas');canvas.id='wf-canvas';
    canvas.tabIndex=0;canvas.setAttribute('aria-label','Workflow diagram');
    const art=box('wf-art');canvas.append(art);
    const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
    svg.setAttribute('aria-hidden','true');
    const inspector=node('aside',null,'wf-inspector');inspector.id='wf-inspector';
    inspector.setAttribute('aria-label','Step settings');
    const issues=box('wf-issues');issues.setAttribute('aria-live','polite');
    const live=box('wf-live');live.id='wf-live';
    const controls=box('wf-controls'), palette=box('wf-palette');
    const settingsBar=box('wf-settings-bar');
    settingsBar.hidden=palette.hidden=true;
    const board=box('wf-board',controls,settingsBar,palette,instructions,issues,box('wf-workspace',canvas,inspector));
    body.replaceChildren(board,live);

    function remember() {
      undo.push(clone(flow));
      if (undo.length>50) undo.shift();
      redo.length=0;
    }
    function revise(change,focusId) {
      remember();
      change();
      // Keep the worker's earlier-input invariant after moving a branch.
      flow.nodes=graph.layout(flow.nodes).stages.flat();
      if (focusId) selected=focusId;
      commit(focusId);
    }
    function restore(stack,other) {
      other.push(flow);
      flow=stack.pop();
      commit();
    }
    function commit(focusId) {
      editor.value=flow;
      if (selected!==pagesId && !current()) selected=flow.primary;
      touch(editor);
      paint();
      if (focusId) {
        const target=focusId===pagesId?tile(pagesId):tile(focusId)?.querySelector('.wf-select');
        target?.focus({preventScroll:true});
        target?.scrollIntoView({block:'nearest',inline:'nearest'});
      }
    }

    function toolbar() {
      const shelf=choose('Preset',[['','Presets'],['base','Original baseline · 1 call'],
        ['staged','Staged baseline · 2 calls'],['compare','Compare original and staged · 3 calls'],
        ['custom','Custom extraction'],
        ['score','Review if score is low'],['disagree','Reconcile on disagreement'],
        ['fallback','Extraction with fallback'],['pair','Two readers with reconciliation'],
        ['reviews','Parallel reviews and reconciliation'],['index','Index refinement and inventory'],
        ['specialists','Combined specialist checks'],['evidence','Jev and OpenAI · charge basis'],
        ['table','Clairic and vision · printed rows']], '',key=>{
        if (!key || !confirm('Replace these draft steps with this preset?')) {shelf.value='';return;}
        revise(()=>{
          flow=preset(key);
          selected=flow.nodes.find(n=>n.condition)?.id || flow.primary;
        });
      });
      const primary=choose('Primary output',flow.nodes.filter(n=>graph.primaryKind(n.kind)).map(n=>[n.id,name(n.id)]),
        flow.primary,id=>revise(()=>{flow.primary=id;},id));
      if (!graph.primaryKind(get(flow.primary)?.kind)) {
        primary.prepend(new Option('Choose extraction',''));primary.value='';
      }
      const concurrent=choose('Concurrent calls',['1','2','3','4'].map(n=>[n,n]),String(flow.concurrency),
        v=>revise(()=>{flow.concurrency=Number(v);}));
      const back=action('Undo',()=>restore(undo,redo)), forward=action('Redo',()=>restore(redo,undo));
      back.disabled=!undo.length;forward.disabled=!redo.length;
      function toggle(label,panel) {
        const b=action(label,()=>{
          panel.hidden=!panel.hidden;
          if (panel===palette && panel.hidden && wiring) startWire(null);
          b.setAttribute('aria-expanded',String(!panel.hidden));
        });
        b.setAttribute('aria-label',label);
        b.setAttribute('aria-expanded',String(!panel.hidden));
        return b;
      }
      const calls=flow.nodes.length;
      const count=node('span','Up to '+calls+(calls===1?' call':' calls')+' per PDF','wf-count');
      count.title='Includes all conditional steps and the inventory. Retries may add calls.';
      controls.replaceChildren(toggle('Add step',palette),shelf,toggle('Settings',settingsBar),count);
      settingsBar.replaceChildren(field('Primary result',primary),field('Concurrent calls',concurrent));
      if (get('baseline') && flow.nodes.some(n=>n.id!=='baseline' && graph.source(n.kind))) {
        const overlap=node('input');overlap.type='checkbox';
        overlap.disabled=flow.concurrency===1;
        overlap.checked=!overlap.disabled && !!flow.parallelBaseline;
        overlap.onchange=()=>revise(()=>{flow.parallelBaseline=overlap.checked;});
        const label=node('label',null,'inline');label.append(overlap,'Allow calls alongside baseline');
        label.title='Leave off to finish the baseline before starting other calls.';
        settingsBar.append(label);
      }
      settingsBar.append(node('p','The primary answer or its fallback starts the review. Other answers stay available as proposals.','muted'));
      const expand=action(board.closest('dialog')?'Exit expanded view':'Expand',toggleView);
      controls.append(box('wf-tools',back,forward,expand));
    }

    function toggleView() {
      const open=board.closest('dialog');
      if (open) {open.close();return;}
      const dialog=node('dialog',null,'wf-dialog');
      dialog.setAttribute('aria-label','Workflow editor');
      body.append(dialog);dialog.append(board);
      dialog.onclose=()=>{
        body.prepend(board);dialog.remove();toolbar();
        if (active==='workflow' && !editor.conflict) controls.querySelector('.wf-tools button:last-child').focus();
      };
      toolbar();dialog.showModal();
    }

    function proposal(kind,parent,stage,others) {
      return graph.plan(flow.nodes,kind,parent,stage,others);
    }
    function add(kind,inputs,copy,focusId) {
      if (!inputs || flow.nodes.length>=32) return;
      let i=1;
      while (get(kind+i)) i++;
      const step=blankNode(kind+i,kind,[...inputs]);
      if (copy) {
        step.provider=copy.provider;
        step.model=copy.model;
        step.prompt=copy.prompt;
        if (copy.condition) step.condition=clone(copy.condition);
        if (copy.guidance) step.guidance=copy.guidance;
      }
      if (copy && flow.concurrency===1 && !confirm('Allow two concurrent calls to run this branch in parallel?')) return;
      revise(()=>{
        if (copy) flow.concurrency=Math.max(2,flow.concurrency);
        if (get('baseline') && graph.source(kind) &&
          (copy || flow.nodes.filter(n=>graph.source(n.kind)).length===1)) flow.parallelBaseline=true;
        // The worker reserves a slot for baseline. Put its new competing
        // reader ahead of other ready work such as an independent inventory.
        if (copy?.id==='baseline') flow.nodes.splice(flow.nodes[0]===copy?1:0,0,step);
        else if (copy) flow.nodes.splice(flow.nodes.indexOf(copy)+1,0,step);
        else flow.nodes.push(step);
        if (graph.primaryKind(kind) && !graph.primaryKind(get(flow.primary)?.kind)) flow.primary=step.id;
      },focusId || step.id);
    }

    function parallelCall(steps,rank) {
      const choices=steps.filter(n=>!['fallback','assessment'].includes(n.kind) && !errors.has(n.id));
      if (!choices.length) return;
      const copy=choices.find(n=>n.id===selected) || (choices.length===1?choices[0]:null);
      const parallel=action('+ Parallel call',()=>{
        if (copy) add(copy.kind,copy.inputs,copy);
        else chooseStage(rank,null,{copies:choices});
      },'wf-parallel');
      parallel.setAttribute('aria-label','Add parallel call to stage '+stageNumber(rank));
      parallel.disabled=flow.nodes.length>=32;
      parallel.title=copy?'Copy '+name(copy.id)+' with the same inputs and settings.':'Choose a step to copy.';
      return parallel;
    }

    function stageChoice(kind,inputs,pickMore,run,copy=null) {
      const item=action('',run,'wf-choice');
      item.dataset.kind=kind;
      const [label,help,path]=operations[kind];
      if (path) {
        const icon=document.createElementNS(svg.namespaceURI,'svg');
        const line=document.createElementNS(svg.namespaceURI,'path');
        line.setAttribute('d',path);
        icon.setAttribute('viewBox','0 0 24 24');
        icon.setAttribute('aria-hidden','true');
        icon.append(line);
        item.append(icon);
      }
      const text=copy?label+' · '+modelText(copy):
        kind==='reconciliation' && !pickMore?'Combine '+inputs.map(name).join(' and ')+'.':help;
      const mark=node('span',pickMore?'›':'+');
      mark.setAttribute('aria-hidden','true');
      item.append(caption(copy?name(copy.id):label,node('span',text)),mark);
      return item;
    }
    function caption(title,detail) {
      const text=node('span',null,'wf-caption');
      text.append(node('strong',title),detail);
      return text;
    }
    function stageOptions(rank,kind) {
      const stages=layout.stages.slice(0,rank?rank-1:undefined).reverse().map(stage=>stage.filter(n=>graph.output(n.kind)));
      const parents=(rank?stages[0] || []:stages.flat()).filter(n=>
        (kind?[kind]:Object.keys(operations)).some(task=>proposal(task,n,rank)));
      return {stages,parents,canChoosePeers:stages.flat().filter(n=>graph.joinable(n.kind)).length>2};
    }
    function chooseStage(rank,onlyKind,options=stageOptions(rank,onlyKind),from=null) {
      const {stages,parents=[],canChoosePeers,copies}=options;
      let parent=from || (parents.includes(current())?current():parents.length===1?parents[0]:null);
      const dialog=node('dialog',null,'wf-stage-picker');
      const heading=node('h3',copies?'Copy a parallel call':!rank?'Add step':
        (rank>layout.stages.length?'Add stage ':'Add to stage ')+stageNumber(rank));
      heading.id='wf-stage-heading';
      dialog.setAttribute('aria-labelledby',heading.id);
      dialog.setAttribute('closedby','any');
      const dismiss=action('Cancel',()=>dialog.close(),'wf-cancel');
      const sources=box('wf-sources'), choices=box('wf-choices');
      sources.id='wf-stage-sources';
      dialog.append(box('wf-picker-head',heading,dismiss),sources,choices);
      board.append(dialog);
      dialog.onclose=()=>dialog.remove();

      function finish(kind,inputs) {
        dialog.close();
        add(kind,inputs);
      }
      function describe(step) {
        const detail=node('span',kinds[step.kind]+(step.condition?' · '+conditionText(step.condition):''));
        if (step.model) {
          const model=node('span',step.model,'wf-source-model');
          model.title=step.model;
          detail.append(model);
        }
        return detail;
      }
      function option(step,type) {
        const control=node('input');
        control.type=type;
        control.name='stage-'+type;
        control.value=step.id;
        const label=node('label');
        label.append(control,caption(name(step.id),describe(step)));
        return label;
      }
      function joinInputs() {
        const list=box('wf-other-inputs');
        const status=node('p',null,'wf-input-hint');
        status.setAttribute('role','status');
        const checks=new Map();
        const submit=action('Add reconciliation',()=>finish('reconciliation',inputs),'wf-confirm');
        const back=action('Back',()=>{
          sources.hidden=false;
          showActions();
          choices.querySelector('[data-kind=reconciliation]').focus();
        });
        let inputs;
        function update() {
          const others=[...checks].filter(([,control])=>control.checked).map(([step])=>step);
          inputs=proposal('reconciliation',parent,rank,others);
          submit.disabled=!inputs;
          status.textContent=!inputs ? (graph.full(parent.kind)?'Choose at least one more input.':'Include a complete answer.') :
            inputs.length+' inputs'+([parent,...others].some(n=>n.condition)?' · Skips if a selected input is skipped.':'');
        }
        for (const stage of stages) {
          const candidates=stage.filter(n=>n!==parent && graph.joinable(n.kind));
          if (!candidates.length) continue;
          list.append(node('strong','Stage '+stageNumber(layout.ranks.get(candidates[0].id)),'wf-kicker'));
          for (const step of candidates) {
            const label=option(step,'checkbox');
            const check=label.firstChild;
            check.onchange=update;
            checks.set(step,check);
            list.append(label);
          }
        }
        sources.hidden=true;
        const prompt='Choose inputs to combine with '+name(parent.id);
        list.setAttribute('role','group');
        list.setAttribute('aria-label',prompt);
        choices.replaceChildren(node('strong',prompt),list,status,box('wf-picker-foot',back,submit));
        update();
        list.querySelector('input').focus();
      }
      function showActions() {
        choices.replaceChildren();
        if (copies) {
          for (const step of copies) choices.append(stageChoice(step.kind,step.inputs,false,()=>{
            dialog.close();add(step.kind,step.inputs,step);
          },step));
          return;
        }
        if (rank!==1 && !parent) {
          choices.append(node('p','Choose an output to see the available steps.','wf-input-hint'));
          return;
        }
        if (parent?.condition) choices.append(node('p','If '+name(parent.id)+' is skipped, this step will be skipped too.','wf-input-hint'));
        const kindsToShow=onlyKind?[onlyKind]:Object.keys(operations);
        for (const kind of kindsToShow) {
          const inputs=proposal(kind,parent,rank);
          if (!inputs) continue;
          const pickMore=kind==='reconciliation' && canChoosePeers;
          const run=pickMore?joinInputs:()=>finish(kind,inputs);
          choices.append(stageChoice(kind,inputs,pickMore,run));
        }
      }
      if (copies) sources.append(node('p','Choose the step whose inputs and settings to copy.'));
      else if (rank!==1) {
        const fromLabel=rank?'From stage '+rank:'Choose an input';
        sources.append(node('span',fromLabel,'wf-kicker'));
        if (parents.length===1) {
          sources.append(box('wf-single-source',node('strong',name(parent.id)),describe(parent)));
          dialog.setAttribute('aria-describedby',sources.id);
        } else {
          const group=box('wf-parent-list');
          group.setAttribute('role','radiogroup');
          group.setAttribute('aria-label',fromLabel);
          for (const step of parents) {
            const label=option(step,'radio');
            label.firstChild.checked=parent===step;
            label.firstChild.onchange=()=>{parent=step;showActions();};
            group.append(label);
          }
          sources.append(group);
        }
        if (!onlyKind && current() && !parents.includes(current())) {
          const message=graph.output(current().kind) ? 'To continue directly from '+name(selected)+', use Add step.' :
            current().kind==='assessment'?'The inventory is for scoring only.':'A fallback cannot feed another step.';
          sources.append(node('p',message,'wf-input-hint'));
        }
      }
      if (from && onlyKind==='reconciliation' && canChoosePeers) joinInputs();
      else showActions();
      const focus=sources.hidden?choices.querySelector('input'):
        sources.querySelector(':checked') || sources.querySelector('input') || choices.querySelector('button');
      if (focus) focus.autofocus=true;
      dialog.showModal();
    }

    function connect(from,to) {
      const reason=graph.blocked(flow.nodes,from,to);
      if (reason) {hint.textContent=reason;return;}
      revise(()=>graph.connect(flow.nodes,from,to),to.id);
    }
    function disconnect(step,id) {
      revise(()=>{step.inputs=step.inputs.filter(input=>input!==id);},step.id);
    }
    function remove(step) {
      const children=flow.nodes.filter(n=>n.inputs.includes(step.id) ||
        (step.kind==='assessment' && n.condition?.kind==='scoreBelow'));
      if (children.length && !confirm('Remove '+name(step.id)+' and disconnect it from '+children.map(n=>name(n.id)).join(', ')+
        '? Reconnect any unfinished steps before publishing.')) return;
      revise(()=>{
        flow.nodes=flow.nodes.filter(n=>n!==step);
        for (const n of children) n.inputs=n.inputs.filter(id=>id!==step.id);
        if (flow.primary===step.id) flow.primary=flow.nodes.find(n=>graph.primaryKind(n.kind))?.id || '';
      },children[0]?.id || flow.nodes.find(n=>n!==step)?.id);
    }
    function move(step,peer) {
      revise(()=>{
        const position=flow.nodes.indexOf(peer);
        flow.nodes.splice(flow.nodes.indexOf(step),1);
        flow.nodes.splice(position,0,step);
      },step.id);
    }

    function validate() {
      errors=problems(flow);
      issues.replaceChildren();
      for (const [id,message] of errors) {
        const issue=node('p',null,'error');
        if (id) issue.append(action(name(id),()=>id===pagesId?selectPages():selectStep(get(id),true)));
        issue.append(message);issues.append(issue);
      }
      $('wf-publish').disabled=errors.size>0;
      $('wf-test').disabled=errors.size>0;
      for (const n of flow.nodes) tile(n.id)?.classList.toggle('wf-incomplete',errors.has(n.id));
      for (const provider of new Set(flow.nodes.map(n=>n.provider))) {
        if (!external[provider]) continue;
        const limit=provider==='clairic'?'Original PDFs up to 32 pages and 4 MiB.':
          'Only matched page excerpts and charge proposals. Broad input sets may require a smaller trial.';
        issues.append(node('p',external[provider]+' · '+limit+' '+
          (config.connectors[provider]?'Requires confirmation for each submission.':'Disabled on this host. Save the draft to configure it later.'),'wf-notice'));
        if (!config.connectors[provider]) $('wf-test').disabled=$('wf-publish').disabled=true;
      }
      if (flow.nodes.some(n=>n.kind==='index') && !config.connectors.catalog)
        issues.append(node('p','No index catalog configured. Rule review is available. New series IDs cannot be assigned.','wf-notice'));
      if (flow.nodes.length>=32) issues.append(node('p','32 steps reached. Remove a step to add another.','wf-notice'));
      $('wf-open-test').disabled=$('wf-test').disabled;
    }
    function modelText(step) {
      return (external[step.provider]?external[step.provider]+' · ':'')+(step.model||model());
    }
    function conditionText(condition) {
      if (condition.kind==='scoreBelow')
        return condition.threshold==null ? 'Set score threshold' : 'Score < '+condition.threshold;
      return condition.kind==='disagreement' ? 'If answers disagree' : 'Check condition';
    }

    function routing(step) {
      const kind=graph.conditionKind(step.kind);
      const condition=step.condition;
      if (!kind && !condition) return;
      const choices=[['','Always']];
      if (kind) choices.push([kind,kind==='scoreBelow'?'Evidence score is below':'Answers disagree']);
      const invalid=condition && (!kind || condition.kind!==kind ||
        (kind==='disagreement' && condition.threshold!=null));
      if (invalid) choices.push(['invalid','Unsupported condition']);
      const mode=choose('Run when',choices,invalid?'invalid':condition?.kind || '',v=>{
        if (v==='invalid') return;
        revise(()=>{step.condition=!v ? null : v==='scoreBelow' ? scoreCondition() : {kind:v};});
        const target=inspector.querySelector('.wf-routing input') || inspector.querySelector('.wf-routing select');
        target?.focus({preventScroll:true});
      });
      const panel=box('wf-routing',field('Run when',mode));
      inspector.append(panel);
      if (invalid || !condition) return;
      if (kind==='disagreement') {
        panel.append(node('p','Compare Schedules and Rates from at least two complete answers. Printed rows and charge checks supply context only.'));
        return;
      }
      const limit=node('input');
      limit.type='number';limit.min='0';limit.max='100';limit.step='any';limit.required=true;
      limit.value=condition.threshold ?? '';
      limit.setAttribute('aria-label','Evidence score threshold');
      let first=true;
      limit.oninput=()=>{
        if (first) {remember();toolbar();first=false;}
        condition.threshold=Number.isFinite(limit.valueAsNumber)?limit.valueAsNumber:null;
        touch(editor);
        tile(step.id).querySelector('.wf-condition').textContent=conditionText(condition);
        const wasInvalid=errors.has(step.id);
        validate();
        if (wasInvalid!==errors.has(step.id)) markSelection();
      };
      limit.onblur=()=>{first=true;};
      panel.append(field('Threshold (0–100)',limit),
        node('p','Skip if the input score is equal, higher or unavailable.'));
      const inventory=flow.nodes.find(n=>n.kind==='assessment');
      if (inventory) {
        panel.append(node('p','Scored with '+name(inventory.id)+' · one independent inventory call per PDF.'));
      } else {
        const addInventory=action('Add inventory',()=>add('assessment',[],null,step.id));
        addInventory.disabled=flow.nodes.length>=32;
        panel.append(node('p','Scoring needs one additional model call per PDF. All steps share it.'),addInventory);
      }
    }

    function backTo(id) {
      return action('Back to diagram',()=>{
        const card=tile(id);
        (id===pagesId?card:card.querySelector('.wf-select')).focus({preventScroll:true});
        card.scrollIntoView({block:'center',inline:'center'});
      },'wf-back');
    }
    function pageSummary() {
      const p=flow.pages || defaultPages;
      return (p.forceOcr?'OCR every page':'OCR below '+p.ocrBelowChars+' characters')+
        (p.reuse?' · Reuse matching text':' · Read afresh');
    }
    function selectPages() {
      if (wiring) return;
      selected=pagesId;
      settings();
      markSelection();
      if (matchMedia('(max-width: 760px)').matches) inspector.scrollIntoView({block:'start'});
    }
    function pageSettings() {
      const p=flow.pages || defaultPages;
      const update=patch=>revise(()=>{flow.pages={...defaultPages,...flow.pages,...patch};});
      inspector.append(backTo(pagesId),node('span','Stage 1 · Local processing','wf-kicker'),node('h3','Read pages'),
        node('p','Create one page-labelled source for all text readers. Printed row readers use the original PDF.','muted'),
        field('Text source',choose('Text source',[['auto','PDF text with OCR as needed'],['all','OCR every page']],
          p.forceOcr?'all':'auto',v=>update({forceOcr:v==='all'}))));
      if (!p.forceOcr) {
        const limit=node('input');
        limit.type='number';limit.min=1;limit.max=5000;limit.required=true;limit.value=p.ocrBelowChars;
        let first=true;
        limit.oninput=()=>{
          if (!limit.validity.valid) return;
          if (first) {remember();toolbar();first=false;}
          flow.pages={...p,ocrBelowChars:limit.valueAsNumber};
          tile(pagesId).querySelector('.wf-reading').textContent=pageSummary();
          touch(editor);validate();drawEdges();
        };
        limit.onblur=()=>{
          first=true;
          if (!limit.validity.valid) limit.value=(flow.pages || defaultPages).ocrBelowChars;
        };
        inspector.append(field('Use OCR below this many characters',limit),
          node('p','Count non-space characters on each page. The default is 300.','muted'));
      }
      inspector.append(field('Matching PDF and reading settings',choose('Reading reuse',
        [['reuse','Reuse verified text'],['fresh','Always read afresh']],p.reuse?'reuse':'fresh',
        v=>update({reuse:v==='reuse'}))),
        node('p','Missing text pauses extraction for confirmation. Retrying a step keeps its saved reading.','wf-fixed'),
        action('Restore reading defaults',()=>revise(()=>{delete flow.pages;})));
    }
    function textSetting(control,change) {
      let first=true;
      control.oninput=()=>{
        if (first) {remember();first=false;}
        change(control.value);
        touch(editor);
        if (current()?.kind==='schedules') describeCard(current());
        toolbar();validate();markSelection();drawEdges();
      };
      control.onblur=()=>{first=true;};
    }
    function settings(step) {
      inspector.replaceChildren();
      if (selected===pagesId) return pageSettings();
      if (!step) {inspector.append(node('p','Select a step or add an extraction.'));return;}
      const id=step.id, pinned=id==='baseline', rank=layout.ranks.get(id);
      const stage=layout.stages[rank-1];
      const rename=node('input');
      rename.maxLength=60;rename.value=step.label || '';
      rename.setAttribute('aria-label','Step name');
      const automatic=graph.names(flow.nodes.map(n=>n===step?{...n,label:null}:n)).get(id);
      rename.placeholder=automatic;
      textSetting(rename,value=>{
        if (value.trim()) step.label=value.trim();
        else delete step.label;
        labels=graph.names(flow.nodes);
        for (const n of flow.nodes) describeCard(n);
        for (const field of inspector.querySelectorAll('[data-for-step]'))
          field.setAttribute('aria-label',field.dataset.forStep+name(id));
      });
      const forStep=(prefix,control)=>{
        control.dataset.forStep=prefix;
        control.setAttribute('aria-label',prefix+name(id));
        return control;
      };
      inspector.append(backTo(id),node('span','Stage '+stageNumber(rank)+' · '+kinds[step.kind],'wf-kicker'),
        field('Step name',rename));
      if (!graph.conditionKind(step.kind)) inspector.append(node('p',operations[step.kind][1],'muted'));
      routing(step);
      if (step.kind==='independent') {
        const split=action('Split into two steps',()=>{
          remember();
          const map=graph.splitReader(flow,step);
          flow.nodes=graph.layout(flow.nodes).stages.flat();
          selected=map;commit(map);
        },'wf-split-reader');
        split.disabled=flow.nodes.length>=32;
        inspector.append(box('wf-split-option',split,
          node('p','Identify Schedules first, then extract Rates. Adds one call per PDF and keeps downstream connections.')));
      }
      if (pinned) {
        inspector.append(node('p','The original baseline uses the next extraction model and original prompt. Copy it in parallel to change either.','wf-fixed'));
      } else {
        if (step.kind==='evidence' || step.kind==='table') {
          const provider=step.kind==='evidence'?'jev':'clairic';
          inspector.append(field('Provider',forStep('Provider for ',choose('Provider',[['openai','OpenAI'],[provider,external[provider]]],
            step.provider,v=>revise(()=>{
              step.provider=v;step.model=v==='jev'?'jev-1.16.0':v==='clairic'?'clairic':null;
            })))));
        }
        if (step.provider==='openai') {
          let first=true;
          const override=input(step.model || '',v=>{
            if (first) {remember();toolbar();first=false;}
            step.model=v.trim() || null;
            touch(editor);
            tile(id).querySelector('.wf-model').textContent=modelText(step);
            const wasInvalid=errors.has(id);
            validate();
            if (wasInvalid!==errors.has(id)) markSelection();
          });
          override.onblur=()=>{first=true;};
          override.maxLength=200;override.spellcheck=false;
          override.placeholder='Inherit '+model();
          forStep('Model for ',override);
          inspector.append(field('Model',override));
        } else if (step.provider==='jev') {
          inspector.append(field('Model',choose('Jev release',['jev-1.16.0','jev-1.14.0'].map(v=>[v,v]),
            step.model,v=>revise(()=>{step.model=v;}))));
        }
        if (step.kind==='schedules') {
          const guidance=node('textarea');
          guidance.rows=3;guidance.maxLength=4000;
          guidance.placeholder='For example, trace separate service levies in the appendix.';
          guidance.value=step.guidance || '';
          textSetting(guidance,value=>{step.guidance=value || null;});
          inspector.append(field('Schedule guidance (optional)',guidance));
        }
        if (graph.promptable(step.kind)) {
          const pins=[['baseline','Original baseline'],...config.versions.filter(v=>v.kind==='prompt').map(v=>[v.id,title(v)])];
          if (step.prompt && !pins.some(([pin])=>pin===step.prompt)) pins.push([step.prompt,'Missing prompt']);
          inspector.append(field('Pinned prompt',forStep('Prompt for ',choose('Prompt',pins,step.prompt || 'baseline',
            v=>revise(()=>{step.prompt=v;})))));
        }
      }
      const inputs=box('wf-inputs',node('strong',graph.source(step.kind)?'Source':step.kind==='fallback'?'On failure of':'Inputs'));
      if (graph.source(step.kind) || step.kind==='rates') inputs.append(node('span',step.kind==='table'?'Original PDF':'Prepared pages'));
      for (const parent of new Set(step.inputs)) {
        const cut=action('×',()=>disconnect(step,parent));
        cut.setAttribute('aria-label','Disconnect '+name(parent));
        cut.title='Disconnect '+name(parent);
        inputs.append(box('wf-link',node('span',name(parent)+' · '+(kinds[get(parent)?.kind] || 'Missing')),cut));
      }
      if (!graph.source(step.kind)) {
        const available=flow.nodes.filter(n=>!graph.blocked(flow.nodes,n,step));
        const verb=step.inputs.length && step.kind!=='reconciliation'?'Replace':'Add';
        const list=choose('Input',[['',available.length?verb+' input…':'No other compatible inputs'],
          ...available.map(n=>[n.id,name(n.id)+' · '+kinds[n.kind]])],'',v=>{if (v) connect(get(v),step);});
        list.disabled=!available.length;
        inputs.append(forStep('Input for ',list));
      }
      inspector.append(inputs);
      if (graph.full(step.kind)) inspector.append(node('p','Automatic checks verify the output format and citations before review.','wf-auto'));
      if (id!==flow.primary && !get(flow.primary)?.inputs.includes(id) && step.kind!=='fallback') {
        const advanced=details('Failure handling',field('If this step fails',choose('Requirement',
          [['optional','Optional'],['required','Required']],step.required?'required':'optional',
          v=>revise(()=>{step.required=v==='required';}))));
        advanced.className='wf-advanced';
        forStep('Requirement for ',advanced.querySelector('select'));
        inspector.append(advanced);
      }
      const tools=box('wf-step-tools');
      if (stage.length>1) {
        const at=stage.indexOf(step);
        for (const [delta,caption] of [[-1,'←'],[1,'→']]) {
          const peer=stage[at+delta];
          const control=action(caption,()=>move(step,peer));
          control.disabled=!peer;
          control.title='Move '+name(id)+(delta<0?' left':' right');
          control.setAttribute('aria-label',control.title);
          tools.append(control);
        }
      }
      const del=action('Remove step',()=>remove(step),'wf-delete');
      del.disabled=graph.primaryKind(step.kind) && flow.nodes.filter(n=>graph.primaryKind(n.kind)).length===1;
      if (del.disabled) del.title='Keep at least one extraction to start the review.';
      tools.append(del);
      inspector.append(tools);
    }

    function startWire(step) {
      wiring=step;
      if (step) {
        palette.hidden=false;
        controls.firstChild.setAttribute('aria-expanded','true');
        selected=step.id;
        settings(step);
      }
      markSelection();
    }
    function selectStep(step,focus=false) {
      if (wiring && wiring!==step && !focus) return connect(wiring,step);
      selected=step.id;
      wiring=null;
      settings(step);
      markSelection();
      if (focus) tile(step.id).querySelector('.wf-select').focus();
      else if (matchMedia('(max-width: 760px)').matches)
        inspector.scrollIntoView({block:'start'});
    }
    function markSelection() {
      cancel.hidden=!wiring;
      hint.textContent=wiring?'From '+name(wiring.id)+' · Choose a highlighted card or add a step.':
        'Click to add, or drag a step onto its input. Use the dots to connect existing steps.';
      tile(pagesId).setAttribute('aria-pressed',String(selected===pagesId));
      for (const n of flow.nodes) {
        const card=tile(n.id);
        card.querySelector('.wf-select').setAttribute('aria-pressed',String(selected===n.id));
        card.classList.toggle('wf-chosen',selected===n.id);
        card.classList.toggle('wf-target',!!wiring && !graph.blocked(flow.nodes,wiring,n));
        const out=card.querySelector('.wf-out');
        out?.setAttribute('aria-pressed',String(wiring===n));
      }
      for (const line of svg.children)
        line.classList.toggle('wf-highlight',line.dataset.from===selected || line.dataset.to===selected);
      for (const [i,steps] of layout.stages.entries()) {
        const label=art.querySelector('[data-stage="'+(i+1)+'"] .wf-stage-label');
        label.querySelector('button')?.remove();
        const parallel=parallelCall(steps,i+1);
        if (parallel) label.append(parallel);
      }
      palette.replaceChildren();
      const from=current();
      function group(header,source) {
        const tasks=box('wf-task-list');
        const section=box('wf-task-group',header,tasks);
        for (const kind of Object.keys(operations)) {
          if (graph.source(kind)!==source) continue;
          const inputs=source?proposal(kind):from && proposal(kind,from);
          if (!inputs && !source) continue;
          const options=kind==='reconciliation' && stageOptions(null,kind);
          const more=options && options.canChoosePeers;
          const item=stageChoice(kind,inputs,more,()=>{
            if (more) chooseStage(null,kind,options,from);
            else add(kind,inputs);
          });
          item.classList.add('wf-add');
          item.dataset.add=kind;
          item.disabled=!inputs;
          item.title=kind==='assessment' && !inputs?'The scorer uses one inventory per PDF.':item.querySelector('.wf-caption span').textContent;
          draggable(item,{kind});
          tasks.append(item);
        }
        if (!tasks.childElementCount)
          tasks.append(node('span','Select a step with an output to continue.','muted'));
        palette.append(section);
      }
      if (!wiring) group(node('strong','From the PDF','wf-kicker'),true);
      const choices=flow.nodes.filter(n=>graph.output(n.kind)).map(n=>[n.id,name(n.id)]);
      if (choices.length) {
        if (!from || !graph.output(from.kind)) choices.unshift(['','Choose an output…']);
        const fromControl=choose('From step',choices,selected,id=>{
          if (!id) return;
          wiring=null;
          selectStep(get(id),true);
          palette.querySelector('select').focus({preventScroll:true});
        });
        fromControl.disabled=!!wiring;
        group(field('From',fromControl),false);
      }
    }

    function draggable(control,payload) {
      control.draggable=!control.disabled;
      control.ondragstart=e=>{
        drag=payload;
        e.dataTransfer.effectAllowed=payload.kind?'copy':'move';
        e.dataTransfer.setData('application/x-melloroos-step',payload.kind || payload.from?.id || payload.step.id);
        hint.textContent=payload.kind?'Drop on a highlighted stage or input.':payload.from?
          'Drop on a highlighted step to connect.':'Drop beside a peer to reorder, or on a new parent to change the input.';
        for (const step of flow.nodes)
          tile(step.id).classList.toggle('wf-drop',!!dropPlan(step));
        for (const lane of art.querySelectorAll('.wf-stage'))
          lane.classList.toggle('wf-drop-stage',!!dropPlan(null,Number(lane.dataset.stage)));
      };
      control.ondragend=()=>{if (drag) endDrag();};
    }
    function dropPlan(target,stage) {
      if (drag.kind) {
        const kind=drag.kind;
        const inputs=proposal(kind,graph.source(kind) && layout.ranks.get(target?.id)===1?null:target,stage);
        if (inputs && target && kind==='reconciliation' && stageOptions(null,kind).canChoosePeers)
          return ()=>chooseStage(null,kind,stageOptions(null,kind),target);
        if (inputs && !target && stage>1) {
          const options=stageOptions(stage,kind);
          if (options.parents.length>1 || kind==='reconciliation' && options.canChoosePeers)
            return ()=>chooseStage(stage,kind,options);
        }
        if (inputs) return ()=>add(kind,inputs);
      } else if (drag.from) {
        const from=drag.from;
        if (target && !graph.blocked(flow.nodes,from,target)) return ()=>connect(from,target);
      } else {
        const step=drag.step;
        if (target===step) return;
        if (target && layout.ranks.get(target.id)===layout.ranks.get(step.id)) return ()=>move(step,target);
        if (target && !graph.blocked(flow.nodes,target,step)) return ()=>connect(target,step);
        if (!target && stage && stage!==layout.ranks.get(step.id) && step.kind!=='reconciliation') {
          const parents=(layout.stages[stage-2] || []).filter(n=>!graph.blocked(flow.nodes,n,step));
          if (parents.length===1) return ()=>connect(parents[0],step);
        }
      }
    }
    function endDrag() {
      drag=null;
      svg.querySelector('.wf-wire')?.remove();
      for (const el of art.querySelectorAll('.wf-drop,.wf-drop-stage,.wf-over'))
        el.classList.remove('wf-drop','wf-drop-stage','wf-over');
      markSelection();
    }
    canvas.ondragover=canvas.ondrop=e=>{
      if (!drag) return;
      e.preventDefault();
      const card=e.target.closest('.wf-tile');
      const lane=e.target.closest('[data-stage]');
      const step=get(card?.dataset.id);
      const plan=card?dropPlan(step,card.classList.contains('wf-root')?1:null):
        lane && dropPlan(null,Number(lane.dataset.stage));
      if (e.type==='drop') {
        endDrag();
        if (plan) plan();
        else hint.textContent='Incompatible drop. Choose a highlighted input or stage.';
      } else {
        art.querySelector('.wf-over')?.classList.remove('wf-over');
        if (plan) (card || lane).classList.add('wf-over');
        if (drag.from) {
          const line=svg.querySelector('.wf-wire') || document.createElementNS(svg.namespaceURI,'line');
          const rect=art.getBoundingClientRect(), origin=tile(drag.from.id).getBoundingClientRect();
          line.classList.add('wf-wire');
          line.setAttribute('x1',origin.left+origin.width/2-rect.left);
          line.setAttribute('y1',origin.bottom-rect.top);
          line.setAttribute('x2',e.clientX-rect.left);
          line.setAttribute('y2',e.clientY-rect.top);
          svg.append(line);
        }
        e.dataTransfer.dropEffect=plan?(drag.kind?'copy':'move'):'none';
      }
    };
    board.onkeydown=e=>{
      if (e.key!=='Escape' || e.target.closest('.wf-stage-picker')) return;
      if (wiring || !palette.hidden) {
        e.preventDefault();
        palette.hidden=true;startWire(null);
        controls.firstChild.setAttribute('aria-expanded','false');
        controls.firstChild.focus();
      }
    };

    function stepCard(step) {
      const id=step.id;
      const card=box('wf-tile');
      card.dataset.id=id;card.dataset.kind=step.kind;card.id='wf-step-'+id;
      const select=action('',()=>selectStep(step),'wf-select');
      const feedsPrimary=get(flow.primary)?.inputs.includes(id);
      const role=id===flow.primary?'Primary':step.kind==='fallback'?'On failure':step.required || feedsPrimary?'Required':'Optional';
      const subtitle=box('wf-subtitle',node('span',kinds[step.kind]),node('span',role,'wf-role'));
      select.append(subtitle,node('strong',name(id)),node('span',modelText(step),'wf-model'));
      if (graph.promptable(step.kind)) {
        const pin=itemById(step.prompt);
        select.append(node('span',pin?'Prompt · '+title(pin):'Original prompt','wf-pin'));
      }
      if (step.kind==='schedules') select.append(node('span',step.guidance?'Custom guidance':'Levy · Area · Escalation','wf-pin'));
      if (step.inputs.length) select.append(node('span',null,'wf-from'));
      if (step.condition) select.append(node('span',conditionText(step.condition),'wf-condition'));
      draggable(select,{step});card.append(select);
      if (id===flow.primary) card.classList.add('wf-primary');
      if (!graph.source(step.kind)) {
        const inputPort=action('',()=>{
          if (wiring) connect(wiring,step);
          else {selectStep(step);inspector.querySelector('.wf-inputs select')?.focus();}
        },'wf-port wf-in');
        card.append(inputPort);
      }
      if (graph.output(step.kind)) {
        const out=action('',()=>startWire(wiring===step?null:step),'wf-port wf-out');
        draggable(out,{from:step});card.append(out);
      }
      return card;
    }

    function describeCard(step) {
      const card=tile(step.id);
      const select=card.querySelector('.wf-select');
      const label=name(step.id);
      select.title='Configure '+label;
      select.querySelector('strong').textContent=label;
      const from=select.querySelector('.wf-from');
      if (from) from.title=from.textContent='From '+step.inputs.map(name).join(' + ');
      const pin=select.querySelector('.wf-pin');
      if (pin && step.kind==='schedules') pin.textContent=step.guidance?'Custom guidance':'Levy · Area · Escalation';
      for (const port of card.querySelectorAll('.wf-port')) {
        port.title=(port.classList.contains('wf-in')?'Connect to ':'Connect from ')+label;
        port.setAttribute('aria-label',port.title);
      }
    }

    function paint() {
      drag=wiring=null;
      labels=graph.names(flow.nodes);
      layout=graph.layout(flow.nodes);
      toolbar();
      validate();
      const source=action('',selectPages,'wf-tile wf-root');
      source.setAttribute('aria-label','Configure page reading');
      source.append(node('strong','Read pages'),node('span',pageSummary(),'wf-reading'),node('span','Edit','wf-edit-link'));
      const start=box('wf-stage-label',node('strong','Stage 1'),node('span','Local · PDF'));
      art.replaceChildren(svg,box('wf-origin',start,source));
      for (const [i,steps] of layout.stages.entries()) {
        const rank=i+1;
        const conditional=steps.some(n=>n.condition || n.kind==='fallback');
        const label=box('wf-stage-label',node('strong','Stage '+stageNumber(rank)),
          node('span',(conditional?'Up to ':'')+steps.length+(steps.length===1?' call':' calls')));
        const lane=box('wf-stage',label,box('wf-strip',...steps.map(stepCard)));
        lane.dataset.stage=rank;
        art.append(lane);
        for (const step of steps) {
          describeCard(step);
          tile(step.id).classList.toggle('wf-incomplete',errors.has(step.id));
        }
      }
      const next=layout.stages.length+1;
      const valid=Object.keys(operations).filter(kind=>proposal(kind,null,next));
      if (valid.length) {
        const pick=action('Add stage '+stageNumber(next),()=>chooseStage(next),'wf-stage-trigger');
        pick.setAttribute('aria-haspopup','dialog');
        pick.setAttribute('aria-label','Add stage '+stageNumber(next));
        const lane=box('wf-stage wf-next-stage',pick);
        lane.dataset.stage=next;
        art.append(lane);
      }
      settings(current());markSelection();drawEdges();
    }

    function drawEdges() {
      if (!art.offsetWidth) return;
      const root=art.querySelector('.wf-root');
      const rect=art.getBoundingClientRect();
      const fragment=document.createDocumentFragment();
      function draw(parent,step) {
        const from=parent?tile(parent.id):root;
        const to=tile(step.id);
        const a=from.getBoundingClientRect(), b=to.getBoundingClientRect();
        const x=a.left+a.width/2-rect.left, y=a.bottom-rect.top;
        const u=b.left+b.width/2-rect.left, v=b.top-rect.top;
        if (v<=y) return;
        const edge=document.createElementNS(svg.namespaceURI,'path');
        const mid=(y+v)/2;
        // Long links take the outside gutter to avoid drawing through cards.
        const skip=parent && layout.ranks.get(step.id)-layout.ranks.get(parent.id)>1;
        const gutter=rect.width-14;
        edge.setAttribute('d',skip?
          'M '+x+' '+y+' Q '+x+' '+(y+20)+' '+(x+16)+' '+(y+20)+' H '+(gutter-8)+
          ' q 8 0 8 8 V '+(v-28)+' q 0 8 -8 8 H '+(u+16)+' Q '+u+' '+(v-20)+' '+u+' '+v:
          'M '+x+' '+y+' C '+x+' '+mid+' '+u+' '+mid+' '+u+' '+v);
        if (parent) edge.dataset.from=parent.id;
        edge.dataset.to=step.id;
        if (step.kind==='fallback' || step.condition) edge.classList.add('wf-conditional');
        if (parent?.kind==='assessment') {
          edge.classList.add('wf-scoring');
          const title=document.createElementNS(svg.namespaceURI,'title');
          title.textContent='Inventory for scoring only';
          edge.append(title);
        }
        edge.classList.toggle('wf-highlight',parent?.id===selected || step.id===selected);
        edge.onclick=()=>selectStep(step,true);
        fragment.append(edge);
      }
      const inventory=flow.nodes.find(n=>n.kind==='assessment');
      for (const step of flow.nodes) {
        if (graph.source(step.kind)) draw(null,step);
        else for (const id of step.inputs) if (get(id)) draw(get(id),step);
        if (inventory && step.condition?.kind==='scoreBelow') draw(inventory,step);
      }
      svg.replaceChildren(fragment);
    }
    let errors;
    editor.resize?.disconnect();
    editor.resize=new ResizeObserver(drawEdges);
    editor.resize.observe(art);
    editor.leave=()=>{
      closeDialogs(body.parentElement);
      if (drag) endDrag();
      if (wiring) startWire(null);
    };
    editor.refreshModels=()=>{
      for (const step of flow.nodes) tile(step.id).querySelector('.wf-model').textContent=modelText(step);
      settings(current());validate();drawEdges();
    };
    editor.validate=validate;
    paint();
  }

  function routingDecision(detail,stepName=id=>id) {
    // A decision authorizes an attempt. The model may still fail or abstain.
    return box('wf-decision'+(detail.run?' wf-run':''),
      node('strong',(detail.run?'Run ':'Skip ')+stepName(detail.step)),node('span',detail.reason));
  }

  function buildTrial(section,editor) {
    const kind=editor.kind;
    const isFlow=kind==='workflow';
    const select=choose('Saved trial input',[['','Select a run or batch']],'',()=>{});
    select.id='wf-'+kind+'-source';
    const output=box('wf-output');output.id='wf-'+kind+'-output';
    const start=baseline=>{
      if (isFlow) $('wf-trial-message').textContent='';
      return startTrial(editor,select.value,baseline);
    };
    const trial=button(isFlow?'Run test':'Test draft',()=>start(false),true);
    if (isFlow) trial.id='wf-test';
    const baseline=button('Try baseline',()=>start(true));
    const actions=row(field('Saved source',select),trial,baseline,button('Refresh sources',updateInputs));
    if (kind==='prompt') actions.append(button('Parse saved answer',async()=>{
      const run=runs.find(r=>r.id===select.value);
      const first=run?.candidates.find(c=>graph.primaryKind(c.kind) && c.result);
      if (!first) throw new Error('Select an individual run containing an original model answer.');
      const parsed=await post('replay',{runId:run.id,step:first.step});
      output.replaceChildren(node('strong','Saved answer parsed locally with the current schema.'),
        node('p','This checks parsing only. The draft instructions have not been tested.','muted'),
        details('Parsed output',node('pre',pretty(parsed))));
    }));
    if (isFlow) {
      const alert=node('p','','error');alert.id='wf-trial-message';alert.setAttribute('role','alert');
      section.replaceChildren(panelHeading(section,'Test on saved work'),
        node('p','Run this draft without publishing. Tests start new extractions and may incur charges.','muted'),
        actions,alert,output);
    } else section.replaceChildren(node('h3','Test on saved work'),actions,
      node('p','Preview and parsing are local. Test draft and Try baseline start new extractions and may incur charges.','muted'),output);
  }

  async function updateInputs() {
    runs=(await request(root+'/runs')).filter(r=>!r.outputGroup || r.outputGroup===r.id);
    const available=runs.filter(r=>r.pdf);
    const documents=available.map(r=>[r.id,r.input.name+' · '+new Date(r.created).toLocaleString()+' · '+short(r.id)]);
    const batches=[...Map.groupBy(runs,r=>r.batch)].filter(([,items])=>items.length>1 && items.every(r=>r.pdf))
      .map(([id,items])=>['batch:'+id,'Batch '+short(id)+' · '+items.length+' PDFs · '+items[0].input.name]);
    for (const kind of slots) {
      const pick=$('wf-'+kind+'-source');
      if (pick) options(pick,[['','Select a run or batch'],...documents,...batches],pick.value || chosenRun);
    }
    options($('wf-example'),[['','No RMA · placeholder'],...available.filter(r=>r.snapshot && r.head)
      .map(r=>[r.id,r.input.name+' · '+short(r.id)])],chosenRun || '');
    const live=$('wf-live');
    const pending=runs.filter(r=>['queued','running','paused','partial'].includes(r.status));
    live.hidden=!pending.length;
    const submitted=details('Active or interrupted runs ('+pending.length+')');
    live.replaceChildren(submitted);
    for (const run of pending.slice(0,20)) {
      const bubble=details(run.input.name+' · '+short(run.id)+' · '+run.status);
      bubble.ontoggle=async()=>{
        if (!bubble.open || bubble.childElementCount>1) return;
        try {
          const snapshot=await request(doc(run.id)+'/workflow');
          bubble.append(node('strong',snapshot.name+' · '+short(snapshot.id)),
            node('pre',pretty(snapshot.nodes)),anchor('Open run','/cfd-review.html?run='+run.id));
        } catch(e) {report(e.message,true);}
      };
      submitted.append(bubble);
    }
  }

  async function startTrial(editor,source,baseline) {
    const batch=source.startsWith('batch:')?source.slice(6):null;
    const selected=runs.filter(r=>batch?r.batch===batch:r.id===source).sort((a,b)=>a.position-b.position);
    if (!selected.length || selected.some(r=>!r.pdf)) throw new Error('Choose saved work with all original PDFs available.');
    let workflow='baseline';
    if (!baseline) {
      if (editor.kind==='workflow' && problems(editor.value).size)
        throw new Error('Resolve the input errors in the diagram before testing.');
      const id=await saveDraft(editor);
      workflow=(editor.kind==='prompt'?'prompt:':'draft:')+id;
      if (editor.dirty) throw new Error('Draft changed. Check the latest version first.');
    }
    const calls=baseline || editor.kind==='prompt'?1:editor.value.nodes.length;
    const message='Start a fresh '+(baseline?'baseline':'draft')+' extraction on '+selected.length+
      ' PDF(s) using '+model()+' and any configured model overrides? Up to '+(calls*selected.length)+' model calls. Model usage may be billed.';
    if (!confirm(message)) return;
    const result=await submitTrial({runIds:selected.map(r=>r.id),workflow,model:model()});
    const target=$('wf-'+editor.kind+'-output');
    const sources=new Map(selected.map(run=>[run.id,run]));
    editor.stopTrial?.();
    const state=editor.trial={ticket:0};
    async function compare() {
      const ticket=++state.ticket;
      const response=await request(root+'/batches/'+encodeURIComponent(result.batch));
      if (editor.trial!==state || ticket!==state.ticket) return;
      target.replaceChildren(row(node('strong','Trial '+short(result.batch)+' · '+(baseline?'Baseline':'Draft '+short(workflow.split(':')[1]))),
        button('Refresh results',compare),anchor('Open comparison','#comparison')));
      if (!baseline) {
        state.warning=node('p','These results used an earlier draft. Save and test again to evaluate your changes.','wf-notice');
        state.warning.hidden=!editor.dirty && !editor.saving && workflow.endsWith(':'+editor.expected);
        target.append(state.warning);
      }
      for (const trial of response.runs) {
        if (trial.outputGroup && trial.outputGroup!==trial.id) continue;
        if (editor.trial!==state || ticket!==state.ticket) return;
        const prior=sources.get(trial.input.fromRun);
        const panel=box('wf-version');
        panel.append(node('strong',trial.input.name+' · '+trial.status));
        if (trial.error) panel.append(node('p',trial.error,'error'));
        if (!prior || trial.pdf && (prior.pdf!==trial.pdf || prior.input.debtId!==trial.input.debtId)) {
          panel.append(node('p','The original PDF or Debt context changed. Compare the runs individually.','error'));
          target.append(panel);
          continue;
        }
        const pair=box('wf-split');
        const summaries=[];
        for (const [run,label] of [[prior,'Saved source'],[trial,'Trial']]) {
          const column=box('wf-edit');
          column.append(anchor(label+' · '+short(run.id),'/cfd-review.html?run='+run.id));
          const summary=box('wf-estimate');
          const stepName=graph.runNames(run);
          summaries.push({run,summary,stepName});
          for (const event of run.events) {
            if (event.kind==='Routing decision' && event.detail) column.append(routingDecision(event.detail,stepName));
          }
          column.append(summary);
          for (const candidate of run.candidates) {
            const block=details(stepName(candidate.step)+' · '+candidate.durationMs+' ms · '+candidate.model);
            block.ontoggle=async()=>{
              if (!block.open || block.childElementCount>1) return;
              try {
                const data=await request(doc(run.id)+'/candidates/'+encodeURIComponent(candidate.step));
                block.append(node('pre',pretty(data.result?.rawReview || data.raw)));
              } catch(e) {report(e.message,true);}
            };
            column.append(block);
          }
          column.append(details('Attempts, evidence and costs',node('pre',pretty(run.events))));
          pair.append(column);
        }
        panel.append(pair);
        const load=async()=>{
          const [before,after]=await Promise.all(summaries.map(async ({run,summary,stepName})=>{
            if (!run.head) {summary.replaceChildren(node('p','No saved review yet.'));return;}
            try {
              const answer=await request(doc(run.id)+'/workflow-result');
              summary.replaceChildren(node('strong','Saved automated evidence'));
              if (answer.flag) summary.append(node('p','Prepared text flagged · '+answer.flag.reason,'error'));
              for (const estimate of answer.estimates) {
                const score=estimate.score==null?'Withheld':estimate.score+'/100';
                summary.append(node('p',stepName(estimate.step)+' · '+score+' · '+estimate.facts+' facts · '+
                  estimate.materialConcerns+' material concerns'));
                for (const gap of estimate.gaps) summary.append(node('p',gap,'muted'));
              }
              for (const step of answer.unavailable) summary.append(node('p','Estimate unavailable · '+stepName(step),'error'));
              if (!answer.estimates.length) summary.append(node('p','No saved score available.','muted'));
              return answer.original;
            } catch (error) {summary.replaceChildren(node('p',error.message,'error'));}
          }));
          if (before && after) {
            const changes=trialDifferences(before,after);
            panel.append(details('Automatic answers · source alignment',
              node('pre',changes.length?pretty(changes):'No changed values in matched Schedules or Rates.')));
          } else if (prior.head && trial.head)
            panel.append(node('p','Field comparison needs two complete primary extractions.','muted'));
        }
        target.append(panel);
        if (response.runs.length<=10) await load();
        else panel.append(button('Load saved evidence and differences',async control=>{
          await load();control.remove();
        }));
      }
    }
    if (editor.kind==='workflow') editor.stopTrial=watchTrial(result.batch,()=>{
      compare().catch(()=>{if (editor.trial===state) $('wf-trial-message').textContent='Could not update this trial. Refresh results to retry.';});
    });
    await compare();
  }

  return {init,render,selected,confirmProviders,openPrompt,routingDecision};
})();
