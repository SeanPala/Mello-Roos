// Pure comparison and grouping functions are also exercised directly by Node.
// Do not feed a human revision into a frozen automatic comparison.
const comparison = (() => {
  const outcomes = ['Improved', 'Regressed', 'Unchanged', 'Uncertain', 'Failed'];
  const distinct = items => [...new Set(items)];
  const lower = value => String(value ?? '').toLowerCase().trim().replace(/\s+/g, ' ');
  const short = value => String(value || '').slice(0, 8);
  const date = value => new Date(value).toLocaleDateString();
  const actual = value => value == null || value === '' ? '—' : String(value);
  const money = value => value == null ? 'Unknown' : '$' + Number(value).toFixed(4);
  const duration = ms => ms == null ? 'Unknown' : (ms / 1000).toFixed(1) + 's';
  const score = value => value == null ? 'Withheld' : value + '/100';
  const targetId = t => [t.document, t.column, t.fact].join('/');
  const same = (a,b) => JSON.stringify(a) === JSON.stringify(b);

  function pairedFacts(a, b) {
    const rows = new Map();
    for (const [side, output] of [['left', a], ['right', b]]) {
      (output.estimate?.facts || []).forEach((fact, index) => {
        // An additional row has no independent source assignment. Do not pair
        // two such rows by the order in which their extractors returned them.
        const key = fact.status === 'additional' ? side + '/' + index : fact.key;
        const row = rows.get(key) || {key, feature:fact.feature,scope:fact.scope,field:fact.field};
        row[side] = {...fact,index};
        rows.set(key,row);
      });
    }
    return [...rows.values()];
  }

  function classify(a, b, feature) {
    if ([a,b].some(o => ['failed','draft'].includes(o.status))) return 'Failed';
    if ([a,b].some(o => o.status !== 'complete')) return 'Uncertain';
    const pairs = pairedFacts(a,b).filter(row => !feature || row.feature === feature);
    if (!pairs.length || a.estimate?.score == null || b.estimate?.score == null) return 'Uncertain';
    let gained = false, lost = false, unclear = false;
    const extra = side => pairs.filter(pair=>pair[side]?.status === 'additional').length;
    gained = extra('right') < extra('left');
    lost = extra('right') > extra('left');
    for (const row of pairs) {
      if (!row.left || !row.right) { unclear = true; continue; }
      const oldState = row.left.status, nextState = row.right.status;
      if ([oldState,nextState].includes('unresolved')) { unclear = true; continue; }
      if (oldState === 'supported' && nextState !== 'supported') lost = true;
      else if (nextState === 'supported' && oldState !== 'supported') gained = true;
      else if (oldState !== nextState || (nextState !== 'supported' && row.left.actual !== row.right.actual)) unclear = true;
    }
    // A new error remains visible even when more errors were fixed.
    return lost ? 'Regressed' : gained ? 'Improved' : unclear ? 'Uncertain' : 'Unchanged';
  }

  function aggregate(outputs) {
    const covered = outputs.filter(o => o.status === 'complete' && o.estimate?.score != null);
    const sum = key => covered.reduce((n,o)=>n+o.estimate[key],0);
    const weight = sum('assessedWeight');
    const total = key => outputs.some(o=>o[key]==null) ? null : outputs.reduce((n,o)=>n+o[key],0);
    return {
      covered:covered.length,
      score:weight && covered.length === outputs.length ? Math.round(1000*sum('supportedWeight')/weight)/10 : null,
      cost:total('cost'),durationMs:total('durationMs'),
      concerns:outputs.reduce((n,o)=>n+(o.estimate?.materialConcerns||0),0)
    };
  }

  function humanStats(checks, mode) {
    // Checks arrive newest first. Repeated decisions on a target never add votes.
    const latest = new Map();
    let seconds = 0;
    for (const c of checks) if (c.mode === mode) {
      if (!latest.has(targetId(c.target))) latest.set(targetId(c.target),c.verdict);
      seconds += c.seconds||0;
    }
    const values = [...latest.values()];
    return { correct:values.filter(v=>v==='Correct').length,
      checked:values.filter(v=>v!=='Unsure').length, unsure:values.filter(v=>v==='Unsure').length, seconds };
  }

  function county(input) {
    const parts = (input.relativePath || '').split(/[\\/]/).filter(Boolean);
    const docs = parts.findIndex(p=>lower(p)==='docs');
    return (docs > 0 ? parts[docs-1] : parts.length > 1 ? parts[0] : 'Unassigned').replace(/ county$/i,'');
  }

  const names = new Map([
    [0,'No escalation'],[1,'Fixed percentage'],[5,'Fixed amount'],[10,'Index'],[11,'Index with floor'],
    [12,'Index with cap'],[13,'Index with floor and cap'],[14,'Index plus percentage'],
    [19,'Custom index'],[30,'ENR construction cost'],[31,'ENR construction cost with floor'],
    [32,'ENR construction cost with cap'],[33,'ENR construction cost with floor and cap'],[40,'Two-index average']
  ]);
  const percent = value => (Math.round(Number(value)*1000000)/10000)+'%';
  const amounts = ['escalation_rate','escalation_rate_min','escalation_rate_max'];
  const parameters = [...amounts,'escalation_series_id','escalation_index_year','escalation_index_period',
    'escalation_start_date','escalation_end_date'];
  const labels = ['Rate','Floor','Cap','Series','Reference year','Observation','From','Through'];

  function members(entries, scope, similarity) {
    const list = [];
    for (const doc of entries) {
      if (!doc.review) continue;
      const review = doc.review, context = review.review_context || {};
      for (const schedule of review.cfd_schedules) {
        const id = schedule.schedule_key;
        const rates = review.cfd_rates.filter(r=>r.schedule_key === id);
        const anchors = (context.evidence||[]).filter(a=>a.record_key===id && a.field_name?.startsWith('escalation'));
        const clauses = anchors.filter(a=>a.field_name==='escalation_type_id' && a.quote && a.page);
        const facts = (context.schedule_facts||[]).find(s=>s.schedule_key===id) || {};
        const kind = schedule.escalation_type_id;
        const method = names.get(kind) || facts.escalation_exception || 'Unresolved';
        const family = kind >= 10 ? 'Index' : method;
        const values = parameters.flatMap((key,index)=>{
          const value = schedule[key];
          if (value == null || value === '') return [];
          return [labels[index]+' '+(amounts.includes(key) && kind!==5 ? percent(value) : value)];
        });
        const rule = [method,...values].join(' · ');
        const text = lower([schedule.escalation_description,...clauses.map(a=>a.quote)].join(' '));
        const exceptions = [];
        if (facts.escalation_exception) exceptions.push(facts.escalation_exception);
        if (schedule.escalation_rate_min != null) exceptions.push('Floor');
        if (schedule.escalation_rate_max != null || /\b(?:maximum of|cap(?:ped)?|not (?:to )?exceed)\b/.test(text)) exceptions.push('Cap');
        if (/\b(?:undeveloped|vacant)\b/.test(text)) exceptions.push('Undeveloped land');
        if (/\b(?:unless|except|other than|notwithstanding)\b/.test(text)) exceptions.push('Exception clause');
        if (/\b(?:latest|most recent)\b/.test(text)) exceptions.push('Availability condition');
        if (schedule.escalation_end_date) exceptions.push('Ends early');
        const unverified = !clauses.length || method==='Unresolved' || kind===1 && schedule.escalation_rate==null ||
          kind>=10 && !schedule.escalation_series_id;
        if (!clauses.length) exceptions.push('Missing evidence');
        if (unverified) exceptions.push('Unresolved');
        const keys = [rule, facts.escalation_exception,...exceptions].filter(Boolean);
        const proposed = unverified ? 'Unresolved' : similarity==='related' ? family :
          similarity==='similar' ? method : keys.join(' · ');
        for (const rate of scope==='rate' ? rates : [null]) {
          const key = JSON.stringify([doc.id,doc.revision,id,rate?.rate_key || null]);
          const actions = (doc.actions||[]).filter(a=>a.target.schedule===id && a.target.rate===(rate?.rate_key||null));
          const latest = actions.find(a=>['flag','checked'].includes(a.action));
          let groups = new Set([proposed,...exceptions]);
          for (const a of [...actions].reverse()) {
            if (a.action==='restore') groups=new Set([proposed,...exceptions]);
            if (a.action==='add') groups.add(a.group);
            if (a.action==='move') groups=new Set([a.group]);
            if (a.action==='remove') a.group ? groups.delete(a.group) : groups.clear();
          }
          list.push({key,doc,schedule,rate,rates,id,anchors,clauses,actions,latest,method,family,rule,
            groups:[...groups],exceptions,unverified,proposed});
        }
      }
    }
    return list;
  }

  function trendCounts(list) {
    const documents = new Set(), schedules = new Set(), rates = new Set();
    for (const m of list) {
      documents.add(m.doc.id);
      schedules.add(m.doc.id+'/'+m.id);
      for (const r of m.rate ? [m.rate] : m.rates) rates.add(m.doc.id+'/'+r.rate_key);
    }
    return {documents:documents.size, schedules:schedules.size, rates:rates.size};
  }

  const scheduleEdits = ['escalation_type_id',...parameters,'escalation_description'];
  const rateEdits = ['max_tax_rate','max_tax_qty','max_tax_unit','max_tax_text','class_name','land_use'];
  function parseEdit(field, value) {
    value=value.trim();
    if (!scheduleEdits.includes(field) && !rateEdits.includes(field)) throw Error('Select a supported field.');
    if (!value) return null;
    if (field==='escalation_type_id' || field==='escalation_index_year') {
      if (!/^\d+$/.test(value)) throw Error('Use a whole number.');
      return Number(value);
    }
    if ([...amounts,'max_tax_rate','max_tax_qty'].includes(field) && !/^-?\d+(?:\.\d+)?$/.test(value))
      throw Error('Use a decimal without a currency or percentage symbol.');
    return value;
  }

  function planChanges(selected, field, value) {
    const changes=new Map(), skipped=[];
    for (const m of selected) {
      const onRate = rateEdits.includes(field);
      const row = onRate ? m.rate : m.schedule;
      const entity = onRate ? row?.rate_key : m.id;
      const key = [m.doc.id,field,entity].join('/');
      if (changes.has(key)) continue;
      const name = m.doc.input.name+' · '+(entity || m.id);
      if (m.doc.head!==m.doc.revision) {skipped.push(name+' has a newer saved revision.');continue;}
      if (!row) {skipped.push(name+' needs a Rate selection.');continue;}
      if (String(row[field]??'')===String(value??'')) {skipped.push(name+' already has this value.');continue;}
      changes.set(key,{key,member:m,name,field,entity,onRate,old:row[field],value,
        affected:(onRate?[row]:m.rates).map(r=>r.rate_key)});
    }
    return {changes:[...changes.values()],skipped};
  }

  function applyChanges(changes) {
    const result = new Map();
    for (const change of changes) {
      const doc = change.member.doc;
      if (!result.has(doc.id)) result.set(doc.id,{doc,review:structuredClone(doc.review),changes:[]});
      const pending = result.get(doc.id);
      const row = change.onRate ? pending.review.cfd_rates.find(r=>r.rate_key===change.entity)
        : pending.review.cfd_schedules.find(s=>s.schedule_key===change.entity);
      if (!row || !same(row[change.field],change.old)) throw Error('Review changed. Preview again.');
      row[change.field] = change.value;
      pending.changes.push(change);
    }
    return [...result.values()];
  }

  function diffRows(before,after) {
    const rows=[];
    for (const [table,key] of [['cfd_schedules','schedule_key'],['cfd_rates','rate_key']]) {
      const old = new Map((before[table]||[]).map(x=>[x[key],x]));
      const next = new Map((after[table]||[]).map(x=>[x[key],x]));
      for (const id of distinct([...old.keys(),...next.keys()])) {
        const a = old.get(id) || {}, b = next.get(id) || {};
        for (const field of distinct([...Object.keys(a),...Object.keys(b)]))
          if (!same(a[field]??null,b[field]??null))
            rows.push({id,field,before:a[field]??null,after:b[field]??null});
      }
    }
    return rows;
  }

  function findings(facts,individual=false) {
    const groups=new Map();
    for (const fact of facts) {
      if (fact.status==='supported') continue;
      const affected=individual && fact.affected.length ? fact.affected.map(id=>[id]) : [fact.affected];
      for (const rates of affected) {
        const key=JSON.stringify([fact.finding,rates]);
        if (!groups.has(key)) groups.set(key,{scope:fact.scope,rates,facts:[]});
        groups.get(key).facts.push(fact);
      }
    }
    return [...groups.values()];
  }

  function assess(id,revision) {
    const dialog=document.createElement('dialog');
    dialog.className='cmp-assessment';
    dialog.setAttribute('aria-label','Automated evidence assessment');
    document.body.append(dialog);
    const controller=mount(dialog,{});
    dialog.onclose=()=>{controller.hide();dialog.remove();};
    dialog.showModal();
    return controller.showAssessment(id,revision);
  }

  function mount(root,adapter) {
    // All document data enters text nodes, including model output, quotes and notes.
    const el = (tag, attrs = {}, ...children) => {
      const node = document.createElement(tag);
      for (const [key,value] of Object.entries(attrs)) {
        if (value==null) continue;
        if (key.startsWith('aria-') || key.startsWith('data-')) node.setAttribute(key,value);
        else node[key] = value;
      }
      node.append(...children.flat(Infinity).filter(x=>x!==null && x!==undefined && x!==false));
      return node;
    };
    const block = (...items) => el('div',{className:'cmp-block'},items);
    const row = (...items) => el('div',{className:'cmp-row'},items);
    const card = (...items) => el('section',{className:'card'},items);
    const heading = value => el('h3',{},value);
    const detail = (...items) => el('small',{},items);
    const text = (...items) => el('p',{},items);
    const label = (name,input) => {
      input.setAttribute('aria-label',name);
      return el('label',{},name,input);
    };
    const badge = text => el('span',{className:'cmp-tag cmp-'+lower(text).split(' ')[0]},text);
    const details = (title,...contents) => el('details',{},el('summary',{},title),contents);
    const message = el('p',{role:'status','aria-live':'polite',hidden:true});
    const main = el('div',{className:'cmp-body'});
    const nav = el('nav',{'aria-label':'Comparison views',className:'cmp-tabs'});
    root.classList.add('cmp');
    root.replaceChildren(nav,message,main);
    const notify = (value,error=false)=>{
      message.textContent = value||'';
      message.hidden = !value;
      message.className = error?'cmp-error':'cmp-notice';
    };
    const safely = async(fn,node)=>{
      if (node?.disabled) return;
      if (node) node.disabled = true;
      try { return await fn(); }
      catch(error) { notify(error.message,true);message.scrollIntoView({block:'nearest'}); }
      finally { if (node) node.disabled=false; }
    };
    const button = (name,fn,style='secondary')=>{
      const b = el('button',{type:'button',className:style},name);
      b.onclick = () => safely(fn,b);
      return b;
    };
    const choice = (items,select,onchange)=>{
      const input=el('select',{},items.map(([value,name])=>el('option',{value},name)));
      if (select!=null) input.value=select;
      if (onchange) input.onchange = () => safely(()=>onchange(input.value));
      return input;
    };
    const checkbox = (checked,onchange,title) => {
      const input=el('input',{type:'checkbox',checked,'aria-label':title});
      input.onchange = () => safely(()=>onchange(input.checked));
      return input;
    };
    const table = (titles,rows,name='')=>el('div',{className:'cmp-scroll','data-scroll':name},
      el('table',{},el('thead',{},el('tr',{},titles.map(s=>el('th',{scope:'col'},s)))),
        el('tbody',{},rows.map(cols=>el('tr',{},cols.map(cell=>el('td',{},cell)))))));
    const json = value => el('pre',{},JSON.stringify(value,null,2));
    const pdf = (id,page,title='Open PDF')=>el('a',{
      href:'/api/history/runs/'+encodeURIComponent(id)+'/pdf'+(page?'#page='+page:''),
      target:'_blank',rel:'noopener'},page?'Page '+page:title);
    const quote = (id,page,value)=>el('blockquote',{},pdf(id,page),' ',value||'Source passage unavailable');
    const request = async(path,body,url='/api/history/')=>{
      const response = await fetch(url+path,body===undefined?{cache:'no-store'}:{
        method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
      const data=await response.json().catch(()=>({}));
      if (!response.ok) throw Object.assign(Error(data.error || data.detail || 'Request failed ('+response.status+').'),{status:response.status});
      return data;
    };

    let mode = 'county', visible = false, generation = 0, runs = [], workflows = [], saved = [];
    let report = null, checks = [], setup = null, filter = {}, pendingView = null, scroll = null;
    let grouped = [], groupState = null, selection = new Set(), undo = new Map(), lastMember = null;
    let feedbackBatch = null;

    function assessmentCard(id,title,estimate,description) {
      const source=f=>quote(id,f.page,f.quote);
      const content=card(row(heading(title),badge(score(estimate.score))),
        detail(description),text(estimate.supportedWeight+' / '+estimate.assessedWeight+
          ' weighted points supported · '+estimate.materialConcerns+' potential material concerns'),
        estimate.gaps.length>0 && block(heading('Coverage gaps'),estimate.gaps.map(gap=>detail(gap))));
      const issues=el('div');
      const draw=individual=>{
        const entries=findings(estimate.facts,individual);
        issues.replaceChildren(entries.length?table(['Review scope','Question','Evidence'],entries.map(item=>[
          block(item.scope,item.rates.length>0 && detail('Affected Rates · '+item.rates.join(', '))),
          block(...item.facts.map(f=>block(row(f.field,badge(f.status)),detail(f.reason),
            text('Saved '+actual(f.actual)+' · Source reading '+actual(f.expected))))),
          block(...item.facts.map(source))
        ]),'findings'):detail(estimate.facts.length?'No disputed values among the assessed facts.':'No individual facts could be checked.'));
      };
      draw(false);
      const all=estimate.facts;
      if (all.some(f=>f.status!=='supported' && f.affected.length>1))
        content.append(row(label('Show one finding per Rate',checkbox(false,draw,'Show one finding per Rate'))));
      content.append(issues);
      if (all.length) content.append(details('All assessed facts ('+all.length+')',
        table(['Scope','Field','Saved','Source reading','Support','Weight'],all.map(f=>[
          block(f.scope,f.affected.length>0 && detail('Rates '+f.affected.join(', '))),f.field,actual(f.actual),
          block(actual(f.expected),source(f)),block(badge(f.status),detail(f.reason)),f.weight
        ]),'facts')));
      return content;
    }

    async function showAssessment(id,revision) {
      nav.replaceChildren(heading('Automated evidence assessment'),button('Close',()=>root.close()));
      main.replaceChildren(text('Reading saved evidence…'));
      await safely(async()=>{
        const data=await request('runs/'+encodeURIComponent(id)+'/assessment'+
          (revision?'?revision='+encodeURIComponent(revision):''));
        main.replaceChildren(block(row(el('h2',{},data.input.name),pdf(id)),
          text('This estimate measures source support for saved values. Unsaved changes and human checks are separate.'),
          detail('Critical facts count 5, significant 3 and minor 1. Scores require a reliable inventory. Use Findings in the review to record a decision.')));
        if (data.flag) main.append(el('p',{className:'cmp-error'},'Prepared text flagged · '+data.flag.reason+
          '. Earlier estimates used the original reading.'));
        for (const problem of data.problems) main.append(text(problem));
        if (data.current) main.append(assessmentCard(id,'Saved review · '+short(data.revision),data.current,
          'Rechecked with '+data.version+' against this document’s prepared text.'));
        const stepName=workflowGraph.runNames(runs.find(r=>r.id===id) || await request('runs/'+encodeURIComponent(id)+'/workflow')
          .then(w=>({diagram:w.nodes})).catch(()=>({candidates:data.estimates})));
        for (const item of data.estimates) {
          const capture=item.captured;
          const summary=[stepName(item.step),item.model,score(capture.estimate.score),item.revision && 'Revision '+short(item.revision)]
            .filter(Boolean).join(' · ');
          main.append(details('Original automatic estimate · '+summary,
            assessmentCard(id,stepName(item.step),capture.estimate,[new Date(capture.at).toLocaleString(),capture.version,
              capture.model?'Independent inventory · '+capture.model:'Local passage scan'].join(' · '))));
        }
      });
    }
    function remember() {
      scroll={y:window.scrollY, areas:[...main.querySelectorAll('[data-scroll]')].map(box=>
        ({key:box.dataset.scroll,x:box.scrollLeft,y:box.scrollTop}))};
    }
    function restore() {
      if (!scroll) return;
      const loc = scroll;
      scroll=null;
      requestAnimationFrame(()=>{
        if (!visible) return;
        window.scrollTo(0,loc.y);
        for (const box of main.querySelectorAll('[data-scroll]')) {
          const at = loc.areas.find(a=>a.key===box.dataset.scroll);
          if (at) box.scrollTo(at.x,at.y);
        }
      });
    }
    function openReview(id,revision) {
      remember();
      return adapter.open(id,revision||undefined);
    }

    function tabs() {
      const sections = [['county','County comparisons'],['grouped','Grouped review'],['feedback','Batch feedback']];
      nav.replaceChildren(...sections.map(([key,title])=>{
        const tab = button(title,()=>{ scroll=null;return show(key); },'cmp-tab');
        tab.setAttribute('aria-pressed',String(mode===key));
        return tab;
      }));
    }

    async function show(view) {
      if (view) mode=view;
      visible=true;
      const ticket=++generation;
      tabs();
      notify('');
      main.replaceChildren(card(text('Loading saved extractions…')));
      await safely(async()=>{
        const [available,index,published]=await Promise.all([
          request('runs'),request('comparisons'),request('workflows').catch(()=>({versions:[]}))
        ]);
        if (!visible || ticket!==generation) return;
        runs=available;
        saved=index;
        workflows=published.versions.filter(v=>v.kind==='workflow');
        if (mode==='feedback') {
          feedbackBatch??=adapter.currentBatch?.() || runs[0]?.batch || '';
          await refreshFeedback(ticket);
        } else if (mode==='grouped') {
          if (!groupState) groupState={
            batch:adapter.currentBatch?.() || runs[0]?.batch || '',scope:'document',view:'table',
            similarity:'similar',group:'',query:'',original:false,start:'',end:'',facets:false
          };
          await refreshGroups(ticket);
        } else if (setup || !saved.length) {
          buildSelection();
        } else await loadReport(report?.id || saved[0].id,ticket);
        restore();
      });
    }
    function hide() { if (visible && !scroll) remember(); visible=false;generation++; }
    const batchNames = () => {
      const grouped = new Map();
      for (const run of runs) {
        if (!grouped.has(run.batch)) grouped.set(run.batch,[]);
        grouped.get(run.batch).push(run);
      }
      return [...grouped].map(([id,list])=>[id,date(list[0].created)+' · '+short(id)+' · '+list.length+
        ' PDFs · '+distinct(list.map(r=>r.model)).join(', ')]);
    };

    async function refreshFeedback(ticket=++generation) {
      if (!feedbackBatch) {
        main.replaceChildren(card(heading('Batch feedback'),text('Submit a batch before configuring rechecks.')));
        return;
      }
      const url='batches/'+encodeURIComponent(feedbackBatch)+'/feedback';
      const data=await request(url);
      if (!visible || ticket!==generation) return;
      const {rules}=data;
      const batch=choice(batchNames(),feedbackBatch,id=>{feedbackBatch=id;return refreshFeedback();});
      const modeInput=choice([['Off','Off'],['Suggest','Suggest'],['Automatic','Automatic']],rules.mode);
      const fields=['Escalation','Rate','Applicability'].map(name=>[name,checkbox(rules.fields.includes(name),()=>{},name)]);
      const model=choice([['','First available inventory'],...data.models.map(m=>[m,m])],rules.model||'');
      const agent=choice([['inventory','Independent inventory with passage fallback'],['passages','Explicit source passages only']],
        rules.agent,value=>{model.disabled=value!=='inventory';});
      model.disabled=rules.agent!=='inventory';
      const settings=card(row(el('h2',{},'Batch feedback'),button('Refresh',()=>show())),
        text('A saved correction can prompt a check of similar provisions in other RMAs. Each check reads the target document’s own evidence and leaves the review unchanged.'),
        row(label('Feedback batch',batch),label('Recheck mode',modeInput)),
        detail('Off keeps edits local. Suggest waits for your request. Automatic checks after each relevant save. Only saved text and inventories are used. No new model calls.'),
        row(...fields.map(([key,input])=>label(key,input))),
        row(label('Recheck method',agent),label('Saved assessment model',model)),
        detail('Save these settings before making corrections. Each recheck keeps the settings in effect when the correction was saved.'),
        row(button('Save settings',async()=>{
          const selected=fields.filter(([,input])=>input.checked).map(([name])=>name);
          if (!selected.length) throw Error('Select at least one field group.');
          await request(url,{version:rules.version,mode:modeInput.value,fields:selected,
            agent:agent.value,model:model.disabled?null:model.value||null});
          if (ticket!==generation) return;
          await refreshFeedback();
          notify('Saved batch feedback settings.');
        },''),badge('Active · '+rules.mode)),
        detail(data.frozen+' runs eligible. Freeze a comparison with at least two different PDFs in this batch before using feedback. Only the latest eligible comparison for each run participates.'));
      const actions=card(heading('Corrections and assisted checks'),
        detail('Each result is kept separately from the blind comparison and all human revisions. A correction provides a cue to recheck a field. Its value is never copied to another RMA.'));
      if (!data.reviews.length) actions.append(text('No eligible corrections yet.'));
      for (const trigger of data.reviews) {
        const source=runs.find(r=>r.id===trigger.source);
        const link=url+'/'+encodeURIComponent(trigger.revision);
        const result=el('div');
        const view=button(trigger.assisted?'Open assisted result':'Recheck similar provisions',async()=>{
          const report=await request(link+(trigger.assisted?'':'/recheck'),trigger.assisted?undefined:{});
          if (!visible || ticket!==generation) return;
          if (!trigger.assisted) {
            trigger.assisted=true;
            view.textContent='Open assisted result';
            state.textContent='Assisted result';
          }
          result.replaceChildren(heading('Assisted result'),detail([new Date(report.at).toLocaleString(),report.by,report.version].join(' · ')));
          for (const gap of report.gaps||[]) result.append(detail((gap.document||short(gap.run))+' · '+gap.reason));
          if (report.checks.length) result.append(table(['Target revision','Scope','Saved','Target evidence','Outcome'],
            report.checks.map(c=>[
              block(c.document,button('Review '+short(c.revision),()=>openReview(c.run,c.revision),'cmp-link')),
              block(c.scope+' · '+c.field,detail('Affected Rates · '+c.affected.join(', '))),
              actual(c.actual),block(el('strong',{},actual(c.expected)),quote(c.run,c.page,c.citation)),
              block(badge(c.outcome),detail(c.reason))
            ]),'assisted'));
          else result.append(text('No applicable fields could be checked.'));
          result.scrollIntoView({block:'nearest'});
        });
        const state=badge(trigger.assisted?'Assisted result':'Pending recheck');
        const item=block(row(heading(source?.input.name||short(trigger.source)),state,
          button('Correction '+short(trigger.revision),()=>openReview(trigger.source,trigger.revision),'cmp-link')),
          detail([new Date(trigger.at).toLocaleString(),trigger.rules.mode,trigger.rules.agent,
            trigger.rules.model,'Comparison '+short(trigger.comparison),trigger.targets.length+' other PDFs'].filter(Boolean).join(' · ')),
          table(['Scope','Field','Before','After','Source'],trigger.changes.map(c=>[
            c.scope,c.field,actual(c.from),actual(c.to),quote(trigger.source,c.page,c.citation)])),
          trigger.assisted || rules.mode!=='Off' ? row(view) : detail('Feedback is off. Pending checks are paused.'),
          result);
        actions.append(item);
      }
      main.replaceChildren(settings,actions);
    }

    const stepNames = list => {
      const map = new Map([['@original','First automatic review'],['baseline','Baseline · original reader']]);
      for (const run of list) {
        const stepName=workflowGraph.runNames(run);
        for (const c of run.candidates) if (!['assessment','fallback','assisted'].includes(c.kind))
          map.set(c.step,stepName(c.step)+' · '+c.model);
        for (const event of run.events || []) if (event.kind==='Step failed' && event.detail?.step && !map.has(event.detail.step))
          map.set(event.detail.step,stepName(event.detail.step)+' · failed');
      }
      return [...map];
    };

    function reportSelector() {
      const select = choice([['','New comparison'],...saved.map(c=>[c.id,c.title+' · '+date(c.at)+' · '+c.documents+' PDFs'])],
        setup ? '' : report?.id,async id=>{
          if (!id) {setup=null;buildSelection();return;}
          setup=null; filter={};pendingView=null;await loadReport(id,++generation);
        });
      return row(label('Saved comparisons',select),button('New comparison',()=>{
        setup=null;buildSelection();
      }),button('Refresh',()=>show()));
    }

    function buildSelection() {
      const counties = distinct(runs.map(r=>county(r.input))).sort();
      const batches = batchNames();
      if (!setup) {
        const initial = counties.find(c=>lower(c)==='san diego') || '';
        setup={county:initial,batch:'',scope:'workflow',title:'',step:'baseline',selected:null,
          alternatives:[{batch:'',step:'@original',label:''}]};
      }
      const state = setup;
      const subset=runs.filter(r=>(!state.batch || r.batch===state.batch) &&
        (!state.county || county(r.input)===state.county));
      if (!state.selected) state.selected = new Set(subset.map(r=>r.id));
      const selected=()=>subset.filter(r=>state.selected.has(r.id));
      const unique=()=>[...new Map(selected().filter(r=>r.pdf).reverse().map(r=>[r.pdf,r])).values()].reverse();
      const changed = field => value => {state[field]=value;state.selected=null;buildSelection();};
      const summary=el('strong');
      function tally() {
        const list=selected();
        const n=unique().length, missing=list.filter(r=>!r.pdf).length;
        summary.textContent=n+' distinct PDFs · '+(list.length-n-missing)+' repeats · '+missing+' without PDF identity';
      }
      tally();
      const countySelect = choice([['','All saved counties'],...counties.map(c=>[c,c])],state.county,changed('county'));
      const batchSelect = choice([['','Across batches'],...batches],state.batch,changed('batch'));
      const title = el('input',{value:state.title,maxLength:140,placeholder:(state.county||'County')+' trial',oninput:e=>state.title=e.target.value});
      const inventory = details('Select individual runs',
        row(button('Select all',()=>{state.selected=null;buildSelection();}),button('Clear',()=>{state.selected=new Set();buildSelection();})),
        table(['Include','Source','Run','Outcome','Model'],subset.map(r=>[
          checkbox(state.selected.has(r.id),value=>{if(value) state.selected.add(r.id);else state.selected.delete(r.id);tally();},
            'Include '+r.input.name),
          block(r.input.name,detail(r.input.relativePath||county(r.input))),short(r.id),r.status,r.model
        ]),'cohort'));
      const scope=choice([['workflow','Whole workflow'],['stage','Single stage'],['partial','Partial task only']],state.scope,
        value=>{state.scope=value;buildSelection();});
      const feature=choice([['','Inspect saved step outputs'],...['Amount','Charge basis','Timing','Schedule','Backup','Escalation','Applicability']
        .map(f=>[f,f])],state.feature||'',value=>state.feature=value);
      const baseline=choice(stepNames(subset),state.step,v=>state.step=v);
      const add = button('Add alternative',()=>{
        if (state.alternatives.length>=12) throw Error('Compare up to twelve alternatives at a time.');
        state.alternatives.push({batch:'',step:'@original',label:''});buildSelection();
      });
      const variants = state.alternatives.map((alt,index)=>{
        const list=alt.batch ? runs.filter(r=>r.batch===alt.batch) : subset;
        const name=el('input',{maxLength:100,placeholder:'Alternative '+(index+1),value:alt.label,oninput:e=>alt.label=e.target.value});
        return row(label('Label',name),
          label('Alternative batch',choice([['','Same runs'],...batches],alt.batch,v=>{alt.batch=v;alt.step='@original';buildSelection();})),
          label('Automatic output',choice(stepNames(list),alt.step,v=>alt.step=v)),
          state.alternatives.length>1 && button('Remove',()=>{state.alternatives.splice(index,1);buildSelection();}));
      });
      const freeze = button('Freeze and compare',async()=>{
        if (!unique().length) throw Error('Choose at least one PDF with a saved identity.');
        if (baseline.value==='') throw Error('Choose a baseline step.');
        const alternatives = state.alternatives.map((a,i)=>{
          const sources=a.batch?runs.filter(r=>r.batch===a.batch):subset;
          const entry=stepNames(sources).find(([step])=>step===a.step);
          const label=a.step==='@original'?'Automatic '+(i+1):entry?.[1].split(' · ')[0] || 'Alternative '+(i+1);
          return {batch:a.batch||null,step:a.step,label:a.label.trim() || (a.batch?short(a.batch)+' · ':'')+label};
        });
        if (alternatives.some(a=>!a.batch && a.step===baseline.value))
          throw Error('Choose a different step or batch for each alternative.');
        const body = {title:state.title.trim() || (state.county||'County')+' trial · '+date(Date.now()),
          county:state.county||null,scope:state.scope,feature:state.scope==='partial' && feature.value || null,
          runIds:selected().map(r=>r.id),baselineStep:baseline.value,alternatives};
        if (!same(state.last?.body,body)) state.last={body,requestId:crypto.randomUUID()};
        const result=await request('comparisons',{requestId:state.last.requestId,...body});
        saved=[result,...saved.filter(c=>c.id!==result.id)];
        setup=null;filter={};pendingView=null;await loadReport(result.id,++generation);
      },'');
      const savedRuns = card(el('h2',{},'Match the same county PDFs'),reportSelector(),
        text('Include completed work, drafts and failures. The newest selected run per PDF supplies the baseline. Later edits and reruns leave a frozen comparison intact.'),
        row(label('County',countySelect),label('Baseline batch',batchSelect),label('Comparison name',title)),
        summary,inventory);
      const inputs=card(heading('Select saved automatic outputs'),
        row(label('Scope',scope),state.scope==='partial' && label('Partial task',feature),label('Baseline output',baseline)),...variants,
        state.scope==='partial' && detail('Choose a field group to score only those facts in normalized extractions. Schedule maps, printed rows and evidence checks are partial results. Inspect their cited rows side by side.'),
        row(add,freeze),detail('This comparison reads saved answers only. Add a source inventory step to assess full coverage. Estimates remain separate from verified checks.'));
      const launch = details('Run a new trial on the selected PDFs',text('A new submission creates a separate batch and may incur provider charges.'));
      if (adapter.submitTrial) {
        const workflow=choice([['baseline','Try baseline'],...workflows.map(v=>[v.id,v.name+' · '+short(v.id)])]);
        const model=el('input',{value:document.getElementById('model')?.value || 'gpt-6-luna',maxLength:200});
        launch.append(row(label('Published workflow',workflow),label('Model',model),button('Review trial request',async()=>{
          const runIds=unique().map(r=>r.id);
          if (!runIds.length) throw Error('Choose at least one PDF.');
          if (!confirm('Submit '+runIds.length+' saved PDFs with '+workflow.selectedOptions[0].textContent+
            ' and model '+model.value+'? This creates a new batch and may incur charges.')) return;
          const submitted = await adapter.submitTrial({runIds,workflow:workflow.value,model:model.value});
          if (!submitted?.batch) return;
          state.alternatives.push({batch:submitted.batch,step:'@original',label:workflow.selectedOptions[0].textContent});
          runs=[...submitted.runs,...runs];
          buildSelection();
          notify('Submitted batch '+short(submitted.batch)+'. Refresh after the runs finish, then freeze the comparison.');
        })));
      }
      main.replaceChildren(savedRuns,inputs,card(launch));
      if (!runs.length) notify('No saved extractions yet. Submit a batch or import browser history first.');
    }


    async function loadReport(id,ticket) {
      const data = await request('comparisons/'+id);
      if (!visible || ticket!==generation) return;
      report=data.set;checks=data.checks;
      renderReport();
    }
    function renderReport() {
      notify('');
      const n = report.documents.length;
      const head = card(reportSelector(),row(el('h2',{},report.title),badge(report.scope),report.feature && badge(report.feature)),
        report.scope==='partial' && text(report.feature?'Scores cover only '+report.feature+' facts. They cannot establish complete extraction quality.':
          'Inspect the saved answers by task. Whole-document scoring is unavailable for this comparison.'),
        detail([report.county || 'All counties',date(report.at),n+' distinct PDFs',report.repeats+' repeat runs excluded',
          report.unidentified+' without PDF identity excluded',report.assessor].join(' · ')));
      const slots=report.labels.map((_,index)=>index);
      const columns=slots.map(i=>report.documents.map(doc=>doc.outputs[i]));
      const variants=slots.slice(1);
      const documents=report.documents.map((doc,i)=>({doc,i}));
      const classifier=(entry,col,feature)=>classify(entry.doc.outputs[0],entry.doc.outputs[col],feature);
      const active=filter.column||1;
      const features=distinct(report.documents.flatMap(d=>d.outputs.flatMap(o=>(o.estimate?.facts || [])
        .map(f=>f.feature)))).sort();
      const byFeature=(feature,name)=>{
        const matching=documents.filter(({doc})=>!feature || [doc.outputs[0],doc.outputs[active]].some(o=>
          o.estimate?.facts.some(f=>f.feature===feature)));
        return [name,...outcomes.map(result=>{
          const count=matching.filter(entry=>classifier(entry,active,feature)===result).length;
          if (!count) return '0';
          const pick=button(String(count),()=>{
            filter={column:active,result,feature};renderReport();
          },'cmp-link');
          pick.setAttribute('aria-label',name+' · '+result+' '+count+' of '+matching.length);
          pick.setAttribute('aria-pressed',String(result===filter.result && feature===filter.feature));
          return pick;
        }),matching.length];
      };
      const totals=card(heading('Automated evidence'),table(['Output','Score','Coverage','Material concerns','Run time','Cost'],
        columns.map((outputs,c)=>{
          const group=aggregate(outputs);
          return [report.labels[c],score(group.score),group.covered+' / '+n,group.concerns,duration(group.durationMs),money(group.cost)];
        })),
        detail('Weighted support out of 100. Critical facts count 5, significant 3, minor 1. An unreliable inventory withholds the overall score. A material concern requires a source check.'));
      const billed = new Map(), prep = new Map();
      for (const doc of report.documents) for (const o of doc.outputs) {
        if (o.run) billed.set(o.run,o);
        if (o.preparation && o.preparation.ownerRun===o.run) prep.set(o.preparation.id,o.preparation.durationMs);
      }
      const all = aggregate([...billed.values()]);
      totals.append(detail('Run totals include recorded retries. Shared runs appear in each applicable column. Across '+billed.size+
        ' unique runs, step time is '+duration(all.durationMs)+', preparation incurred once is '+
        duration([...prep.values()].reduce((n,v)=>n+v,0))+' and cost is '+money(all.cost)+'. Unpriced calls stay unknown.'));
      const summary = card(row(heading('Feature breakdown'),label('Against baseline',choice(
        variants.map(v=>[String(v),report.labels[v]]),String(active),v=>{filter={column:Number(v)};renderReport();}))),
        table(['Feature',...outcomes,'PDFs'],[byFeature(null,'All results'),...features.map(f=>byFeature(f,f))]),
        detail('Select a count to filter the county table. Regressions include cases with both gains and new errors. Uncertain includes missing or incomparable results.'));
      const visibleRows=documents.filter(entry=>{
        if (!filter.result) return true;
        if (filter.feature && ![entry.doc.outputs[0],entry.doc.outputs[active]].some(o=>o.estimate?.facts.some(f=>f.feature===filter.feature)))
          return false;
        return classifier(entry,active,filter.feature)===filter.result;
      });
      const countyRows=visibleRows.map(entry=>{
        const {doc,i}=entry;
        const checked=checks.filter(c=>c.target.document===i);
        const effort=checked.reduce((n,c)=>n+(c.seconds||0),0);
        return [block(doc.input.name,detail(doc.input.relativePath||county(doc.input)),
          detail(short(doc.pdf)+' · '+(checked.length?checked.length+' checks · '+effort+'s':'No human checks'))),
          block(score(doc.outputs[0].estimate?.score),detail(doc.outputs[0].status)),
          ...variants.map(col=>{
            const o=doc.outputs[col],state=classifier(entry,col);
            return block(button(state,()=>{pendingView={document:i,column:col};renderPair(true);},'cmp-outcome cmp-'+lower(state)),
              detail(score(o.estimate?.score)+' · '+o.status));
          })];
      });
      const countyTable = card(row(heading('County table'),text(visibleRows.length+' of '+n+' PDFs'),
          filter.result && badge([filter.result,filter.feature].filter(Boolean).join(' · ')),
          filter.result && button('Clear filter',()=>{filter={column:active};renderReport();})),
        countyRows.length ? table(['Document',...report.labels],countyRows,'county') : text('No matching PDFs.'));
      const manual=card(row(heading('Human checks'),button('Draw a random fact',async()=>{
        const sample=await request('comparisons/'+report.id+'/sample',{});
        inspectFact(sample.target,sample.id);
      })),
        table(['Selection','Correct / definitive','Unsure','Recorded effort'],['random','targeted'].map(mode=>{
          const stats=humanStats(checks,mode);
          return [mode,stats.correct+' / '+stats.checked,stats.unsure,stats.seconds+'s'];
        })),detail('Each latest decision counts for one inspected fact. Targeted and random checks never change the frozen estimates or grant approval.'));
      if (checks.length) manual.append(details('View check history',table(['Document','Output','Field','Selection','Decision','Account','When','Note'],
        checks.map(c=>{
          const doc=report.documents[c.target.document],out=doc.outputs[c.target.column];
          return [doc.input.name,report.labels[c.target.column],out.estimate?.facts[c.target.fact]?.field,
            c.mode,c.verdict,c.by,new Date(c.at).toLocaleString(),c.note||'—'];
        }))));
      const pair=el('div',{className:'cmp-pair'});
      main.replaceChildren(head,summary,countyTable,pair,totals,manual);
      renderPair(false);
    }

    function renderPair(focus) {
      if (!pendingView) return;
      const {document:i,column:c}=pendingView;
      const doc=report.documents[i], a=doc.outputs[0], b=doc.outputs[c];
      const target=main.querySelector('.cmp-pair');
      const panel=card(row(heading(doc.input.name),badge(classify(a,b)),button('Close details',()=>{
        pendingView=null;target.replaceChildren();
      })),text(report.labels[0]+' vs '+report.labels[c]),
        detail('Source '+short(doc.pdf)+' · '+(doc.inventory?
          'Inventory '+short(doc.inventory)+' · '+doc.inventoryModel+' · Run '+short(doc.inventoryRun):
          'Offline passage scan only')));
      const side=(o,col)=>{
        const stepName=workflowGraph.runNames(runs.find(r=>r.id===o.run) || o);
        const content=block(heading(report.labels[col]),row(badge(o.status),score(o.estimate?.score)),
          detail([o.model,o.step && stepName(o.step),o.run && 'Run '+short(o.run)].filter(Boolean).join(' · ')),
          o.error && text(o.error));
        if (!o.run) return content;
        content.append(row(pdf(o.run),o.revision && button('Open review',()=>openReview(o.run,o.revision)),
          button('Latest review',()=>openReview(o.run))));
        for (const gap of o.estimate?.gaps||[]) content.append(detail(gap));
        content.append(details('Execution and costs',
          text('Recorded steps '+duration(o.durationMs)+' · Cost '+money(o.cost)),
          detail('Engine '+o.engine),detail('Workflow '+(o.configuration||'baseline')),
          o.preparation && detail('Reading '+short(o.preparation.id)+' · '+(o.preparation.ownerRun===o.run?'Prepared here':'Reused')+
            ' · Prior duration '+duration(o.preparation.durationMs)),json(o.attempts)));
        const load=el('div');
        const nodes=o.candidates.map((candidate,step)=>button(stepName(candidate.step),async()=>{
          const answer = await request('comparisons/'+report.id+'/drill/'+i+'/'+col+'/'+step);
          load.replaceChildren(heading(stepName(candidate.step)),detail(candidate.model+' · '+duration(candidate.durationMs)),
            details('First output',json(answer.raw)),details('After validation',json(answer.validated)));
        }));
        if (nodes.length) content.append(details('Intermediate and final outputs',row(nodes),load));
        if (o.status==='partial') {
          const step=o.candidates.findIndex(candidate=>candidate.step===o.step);
          const values=block(detail('Reading saved step output…'));
          content.append(values);
          request('comparisons/'+report.id+'/drill/'+i+'/'+col+'/'+step)
            .then(data=>renderTask(o.run,data,values))
            .catch(error=>values.replaceChildren(text(error.message)));
        }
        return content;
      };
      panel.append(el('div',{className:'cmp-grid'},side(a,0),side(b,c)));
      const pairs=pairedFacts(a,b);
      const factCell=(f,col)=>{
        if (!f) return '—';
        return block(actual(f.actual),badge(f.status),detail(f.reason),f.affected.length>0 && detail('Rates '+f.affected.join(', ')),
          button('Check fact',()=>inspectFact({document:i,column:col,fact:f.index}),'cmp-link'));
      };
      if (pairs.length) panel.append(table(['Scope','Source reading',report.labels[0],report.labels[c]],
        pairs.map(({scope,field,left,right})=>{
          const f=left||right;
          return [block(scope,detail(field)),block(actual(f.expected),
            quote(doc.inventoryRun||a.run||b.run,f.page,f.quote)),factCell(left,0),factCell(right,c)];
        }),'facts'));
      else if (report.scope!=='partial') panel.append(text('No comparable source facts. Open the step outputs to inspect differences and evidence.'));
      target.replaceChildren(panel);
      if (focus) panel.scrollIntoView({block:'start'});
    }

    function renderTask(id,{raw,validated},target) {
      target.replaceChildren(heading('Saved task output'));
      for (const warning of raw?.warnings||[]) target.append(detail(warning));
      if (Array.isArray(raw?.rows)) {
        target.append(detail('Table coverage · '+(raw.coverage||'Unverified')),
          table(['Scope','Amount and basis','Evidence'],raw.rows.map(r=>[
            block([r.area,r.zone,r.property_class,r.selector].filter(Boolean).join(' · '),detail(r.year,r.footnote)),
            block(el('strong',{},actual(r.amount)),detail(actual(r.basis))),quote(id,r.page,r.quote)])));
      } else if (Array.isArray(raw?.checks)) {
        target.append(table(['Rate','Judgment','Evidence'],raw.checks.map(c=>{
          const input=raw.proposals?.find(p=>p.rate===c.rate);
          return [block(c.rate,detail(input?.basis)),block(badge(c.outcome),detail(c.reason)),
            quote(id,input?.page,input?.quote)];
        })));
      } else target.append(json(validated||raw));
    }

    function inspectFact(t,sample=null) {
      const doc=report.documents[t.document],output=doc.outputs[t.column],fact=output.estimate.facts[t.fact];
      const dialog=el('dialog',{className:'cmp-dialog','aria-label':'Check one fact'});
      const note=el('textarea',{rows:3,maxLength:3000});
      const verdict=choice([['','Choose a verdict'],['Correct','Correct'],['Incorrect','Incorrect'],['Unsure','Unsure']]);
      const error=el('p',{role:'alert',className:'cmp-error',hidden:true});
      const start=Date.now();
      let payload;
      const confirm=button('Save check',async()=>{
        if (!verdict.value || verdict.value==='Incorrect' && !note.value.trim()) {
          error.textContent='Choose a verdict and explain an incorrect answer.';error.hidden=false;return;
        }
        if (!payload || payload.verdict!==verdict.value || payload.note!==note.value.trim())
          payload={requestId:crypto.randomUUID(),target:t,sample,verdict:verdict.value,note:note.value.trim(),
            seconds:Math.min(86400,Math.round((Date.now()-start)/1000))};
        try {
          const savedCheck=await request('comparisons/'+report.id+'/checks',payload);
          checks=[savedCheck,...checks.filter(c=>c.id!==savedCheck.id)];
          dialog.close();remember();renderReport();restore();
        } catch(e) { error.textContent=e.message;error.hidden=false; }
      },'');
      dialog.append(block(heading(sample?'Check a randomly selected fact':'Targeted source check'),
        text(doc.input.name+' · '+fact.scope),text(fact.field+' · '+actual(fact.actual)),
        quote(output.run,fact.page,fact.quote),
        detail('Inspect the source before deciding. This decision covers only this field.'),
        label('Verdict',verdict),label('Correction or note',note),error,
        row(button('Cancel',()=>dialog.close()),confirm)));
      dialog.onclose=()=>dialog.remove();
      root.append(dialog);
      dialog.showModal();
    }


    async function refreshGroups(ticket = ++generation) {
      if (!groupState) return;
      const s = groupState;
      const params=new URLSearchParams({original:String(s.original)});
      if (s.batch) params.set('batch',s.batch);
      if (s.start) params.set('start',new Date(s.start+'T00:00:00').toISOString());
      if (s.end) {
        const until=new Date(s.end+'T00:00:00');
        until.setDate(until.getDate()+1);
        params.set('end',until.toISOString());
      }
      const data=await request('groups?'+params);
      if (ticket!==generation || !visible) return;
      grouped=data;
      renderGroups();
    }

    function renderGroups() {
      const s=groupState;
      const ids=s.facets ? adapter.matchingIds?.() : null;
      const filtered=ids ? new Set(ids) : null;
      const include=grouped.filter(d=>!filtered || filtered.has(d.id));
      const all=members(include,s.scope,s.similarity);
      const trends=trendCounts(all);
      const groupMap=new Map();
      for (const m of all) {
        for (const group of m.groups)
          if (!groupMap.has(group)) groupMap.set(group,[m]);else groupMap.get(group).push(m);
      }
      const match=m=>{
        const source=m.doc.input;
        const query=lower(s.query);
        return (!s.group || m.groups.includes(s.group)) && (!query ||
          lower([source.name,source.relativePath,source.debtId,m.rule,m.schedule.cfd_area,
            m.schedule.escalation_description,...m.anchors.map(a=>a.quote),
            ...(m.rate?[m.rate]:m.rates).flatMap(r=>[r.class_name,r.land_use,r.max_tax_unit])].join(' ')).includes(query));
      };
      const docs=new Set(all.filter(match).map(m=>m.doc.id));
      const shown=all.filter(m=>s.scope==='document' ? docs.has(m.doc.id) : match(m));
      selection=new Set(shown.filter(m=>selection.has(m.key)).map(m=>m.key));
      const chosen=()=>shown.filter(m=>selection.has(m.key));
      const set=(name,fetch=false)=>async value=>{
        s[name]=value;
        selection.clear();
        if (['batch','scope','similarity','original','start','end'].includes(name)) s.group='';
        if (fetch) await refreshGroups();else renderGroups();
      };
      const fieldDate=name=>el('input',{type:'date',value:s[name],onchange:e=>safely(()=>set(name,true)(e.target.value))});
      const search=el('input',{type:'search',placeholder:'Document, Debt ID, clause or class',value:s.query});
      const applyQuery=()=>set('query')(search.value);
      search.onkeydown=e=>{if(e.key==='Enter') safely(applyQuery);};
      const filters=card(row(el('h2',{},'Grouped escalation review'),button('Refresh',()=>refreshGroups())),
        text('Compare the same provision across RMAs. Each correction applies only to the selected values.'),
        row(label('Extraction batch',choice([['','All saved extractions'],...batchNames()],s.batch,set('batch',true))),
          label('From',fieldDate('start')),label('Through',fieldDate('end')),
          label('Answers',choice([['latest','Latest saved reviews'],['original','Original predictions']],s.original?'original':'latest',
            value=>set('original',true)(value==='original')))),
        row(label('Filter scope',choice([['document','Document'],['schedule','Schedule'],['rate','Rate']],s.scope,set('scope'))),
          label('Similarity',choice([['similar','Same mechanism'],['exact','Same mechanism and parameters'],['related','Related methods']],
            s.similarity,set('similarity'))),
          label('Layout',choice([['table','Comparison table'],['exceptions','Exception groups']],s.view,set('view'))),
          label('Find',search),button('Search',applyQuery)),
        row(label('Group',choice([['','All members'],...([...groupMap.keys()].sort().map(g=>[g,g]))],s.group,set('group'))),
          adapter.matchingIds && label('Use Results filters',checkbox(s.facets,set('facets'),'Use Results filters')),
          button('Clear',()=>{s.group='';s.query='';s.facets=false;renderGroups();})),
        detail('Latest run per PDF after date and batch filters. '+trends.documents+' documents · '+trends.schedules+
          ' Schedules · '+trends.rates+' Rates. Exceptions can overlap. Frequency alone does not verify a rule.'));
      const unavailable=include.filter(d=>d.error);
      if (unavailable.length) filters.append(details('Unavailable for grouped review ('+unavailable.length+')',
        ...unavailable.map(d=>row(d.input.name,detail(d.error),d.revision && button('Review',()=>openReview(d.id,d.revision))))));
      const submitted=el('div',{className:'cmp-results'});
      if (undo.size) renderUndo(submitted);
      const selectedCount=el('strong');
      const action=choice([['checked','Mark this provision checked'],['flag','Flag for individual review'],
        ['add','Also include in group'],['move','Move to group'],['remove','Remove from selected group'],
        ['restore','Restore proposed groups']]);
      const groupName=el('input',{maxLength:100,placeholder:'New or existing group'});
      const note=el('input',{maxLength:3000,placeholder:'Optional note'});
      const apply=button('Record decision',async()=>{
        const selected=chosen();
        if (!selected.length) throw Error('Select at least one row.');
        if (action.value==='remove' && !s.group) throw Error('Select the group to remove these members from.');
        const group=action.value==='remove' ? s.group :
          ['move','add'].includes(action.value) ? groupName.value.trim() : null;
        if (['move','add'].includes(action.value) && !group) throw Error('Name the destination group.');
        const payload={requestId:crypto.randomUUID(),action:action.value,note:note.value.trim(),group,
          members:selected.map(m=>({run:m.doc.id,revision:m.doc.revision,schedule:m.id,
            rate:m.rate?.rate_key||null,count:m.actions.length}))};
        const result=await request('groups/actions',payload);
        selection.clear();remember();await refreshGroups();restore();
        const changed=result.filter(r=>r.saved).length, issues=result.filter(r=>!r.saved);
        notify('Recorded decisions on '+changed+' documents. '+issues.map(r=>short(r.run)+' · '+r.error).join(' '),issues.length>0);
      });
      const field = choice([...scheduleEdits,...(s.scope==='rate'?rateEdits:[])].map(key=>[key,key]));
      const value=el('input',{maxLength:2000,placeholder:'Value, e.g. 0.02 for 2%'});
      const preview=el('div');
      function invalidate() {
        selectedCount.textContent=selection.size+' selected';
        preview.replaceChildren();
      }
      field.onchange=value.oninput=invalidate;
      const previewButton=button('Preview changes',()=>{
        if (!selection.size) throw Error('Select at least one row.');
        const proposal=planChanges(chosen(),field.value,parseEdit(field.value,value.value));
        previewChanges(proposal,preview);
      });
      const actions=card(row(selectedCount,button('Select matches',()=>{
        selection=new Set(shown.filter(m=>match(m) && m.doc.head===m.doc.revision).map(m=>m.key));renderGroups();
      }),button('Clear selection',()=>{selection.clear();renderGroups();})),
        detail('A scoped decision marks the provision only. Group changes preserve the extracted values.'),
        row(label('Action',action),label('Destination',groupName),label('Reason',note),apply),
        details('Correct selected values',
          text('A Schedule rule changes every linked Rate, including Rates outside this selection. Clear the value to propose a blank.'),
          row(label('Field',field),label('New value',value),previewButton),preview));
      invalidate();
      const groups=card(heading('Exceptions and recurring patterns'),
        ...[...groupMap].sort((a,b)=>b[1].length-a[1].length).map(([name,list])=>{
          const counts=trendCounts(list);
          return row(button(name,()=>{s.group=name;s.view='table';renderGroups();},'cmp-link'),
            detail(counts.documents+' documents · '+counts.schedules+' Schedules · '+counts.rates+' Rates'),
            counts.documents===1 && badge('One document'));
        }));
      const items = shown.map(m=>{
        const doc=m.doc;
        const selected=checkbox(selection.has(m.key),checked=>{
          if (checked) selection.add(m.key); else selection.delete(m.key);
          invalidate();
        },'Select '+doc.input.name+' '+(m.rate?.rate_key||m.id));
        const contextOnly = !match(m);
        selected.disabled = contextOnly || doc.head!==doc.revision;
        const source=block(m.doc.input.name,detail([m.doc.input.relativePath,short(doc.id),date(doc.created)].filter(Boolean).join(' · ')),
          row(button('Review',()=>{lastMember={id:doc.id,revision:doc.revision};return openReview(doc.id,doc.revision);},'cmp-link'),
            doc.pdf && pdf(doc.id)));
        const rates=m.rate?[m.rate]:m.rates;
        const scope=block(m.id+' · '+(m.schedule.cfd_area || 'Area unspecified'),
          detail('Levy '+actual(m.schedule.rate_type_id)+' · '+rates.length+' Rates'),
          details('Affected Rates',...rates.map(r=>text([r.rate_key,r.class_name,r.land_use,r.min_sqft!=null &&
            (r.min_sqft+'–'+(r.max_sqft??'∞')+' ft²'),r.max_tax_rate,r.max_tax_unit].filter(v=>v!==false && v!=null).join(' · ')))),
          m.rate && detail([m.rate.rate_key,m.rate.class_name,m.rate.land_use,m.rate.max_tax_unit].filter(Boolean).join(' · ')));
        const decision = block(m.latest ? badge('Partially reviewed') : badge('Unchecked'),
          m.latest && detail(m.latest.action==='flag'?'Flagged':'Provision checked'),m.latest?.note && detail(m.latest.note),
          doc.head!==doc.revision && detail('Switch to latest before editing.'),
          m.actions.length>0 && details('Scope history',...m.actions.map(a=>text(
            [a.action,a.group,a.note,a.by,new Date(a.at).toLocaleString()].filter(Boolean).join(' · ')))));
        return [selected,source,scope,
          block(m.rule,m.schedule.escalation_description && detail(m.schedule.escalation_description),
            m.unverified && badge('Unresolved'),contextOnly && detail('Document context'),
            detail(m.groups.join(' · ')||'Removed from groups')),
          block(...m.anchors.filter(a=>a.quote).map(a=>quote(doc.id,a.page,a.quote)),
            !m.clauses.length && detail('Missing governing clause. Verify the source.')),decision];
      });
      const tableArea=card(heading('Selected provisions'),detail(shown.length+' rows · '+shown.filter(m=>!m.latest).length+
        ' unchecked · '+shown.filter(m=>!m.clauses.length).length+' missing evidence'),
        shown.length?table(['Select','Document','Scope','Rule and exceptions','Source','Review'],items,'members'):
          text('No matching provisions. Try a different batch or filter.'));
      main.replaceChildren(filters,...(s.view==='exceptions'?[groups]:[]),tableArea,actions,submitted);
      if (lastMember) {
        if (!shown.some(m=>m.doc.id===lastMember.id)) notify('The opened document no longer matches these filters. Other matches remain in place.');
        lastMember=null;
      }
    }

    function previewChanges(proposal,container) {
      const included=new Set(proposal.changes.map(c=>c.key));
      const validation=el('div');
      const rows=proposal.changes.map(c=>[
        checkbox(true,checked=>{
          if (checked) included.add(c.key);else included.delete(c.key);
          validation.replaceChildren();
        },'Include '+c.name),
        block(c.name,detail(c.member.doc.input.relativePath||short(c.member.doc.id))),c.field,actual(c.old),actual(c.value),
        c.affected.join(', ')||'—',
        c.member.clauses.length?block(...c.member.clauses.map(a=>quote(c.member.doc.id,a.page,a.quote))):detail('Evidence unavailable')
      ]);
      const validate=button('Validate selected changes',async()=>{
        const changes=proposal.changes.filter(c=>included.has(c.key));
        if (!changes.length) throw Error('Keep at least one change.');
        // Keep this preview in its own revision of the DOM. If exclusions
        // change while validation runs, no stale confirmation survives.
        const result=block(text('Validating before confirmation…'));
        validation.replaceChildren(result);
        const ready=[],skipped=[],rows=[];
        for (const pending of applyChanges(changes)) {
          const doc=pending.doc;
          try {
            const normalized=await request('cfd-review/validate',{reviewJson:JSON.stringify(pending.review)},'/api/');
            const diffs=diffRows(doc.review,normalized.rawReview);
            if (!diffs.length) throw Error('Validation produced no change.');
            for (const d of diffs) rows.push([doc.input.name,d.id,d.field,actual(d.before),actual(d.after)]);
            ready.push(pending);
          } catch (error) {skipped.push(doc.input.name+' · '+error.message);}
        }
        const confirm=button('Confirm '+ready.length+' document changes',async()=>{
          await commitChanges(ready);
        },'');
        result.replaceChildren(heading('After validation'),...skipped.map(s=>text('Skipped · '+s)));
        if (ready.length) result.append(table(['Document','Row','Field','Before','After'],rows),
          detail('Confirm only after checking the source on each document. Existing holds and unrelated review decisions remain separate.'),confirm);
      });
      container.replaceChildren(heading('Review before applying'),...proposal.skipped.map(s=>text('Skipped · '+s)));
      if (rows.length) container.append(table(['Include','Document','Field','Before','After','Rates','Source'],rows),validate,validation);
      container.scrollIntoView({block:'nearest'});
    }

    async function commitChanges(items) {
      const changes=[];
      for (const pending of items) {
        const doc=pending.doc;
        try {
          const saved=await adapter.save(doc.id,doc.revision,pending.review,
            'Grouped correction · '+pending.changes.map(c=>c.entity+' '+c.field).join(', '));
          if (!saved?.version?.id) throw Error('Save was not confirmed. Reload this document before retrying.');
          undo.set(doc.id,{doc,expected:saved.version.id});
          changes.push([doc.input.name,'Saved',short(saved.version.id)]);
        } catch(error) {
          let reason=error.message;
          try {
            const newer=await request('runs/'+doc.id+'/review');
            if (newer.version.id!==doc.revision) {
              const diffs=diffRows(doc.review,newer.data.rawReview);
              reason=block('Latest review '+short(newer.version.id)+' changed. Preview again.',
                table(['Row','Field','Original','Latest'],diffs.map(d=>[d.id,d.field,actual(d.before),actual(d.after)])));
            }
          } catch { /* retain the original save failure */ }
          changes.push([doc.input.name,'Skipped',reason]);
        }
      }
      selection.clear();
      await refreshGroups();
      const summary=main.querySelector('.cmp-results');
      if (summary) {
        summary.prepend(card(heading('Save results'),table(['Document','Outcome','Details'],changes)));
        summary.scrollIntoView({block:'nearest'});
      }
    }

    function renderUndo(view) {
      const area=card(heading('Undo a grouped correction'),detail('Undo validates the earlier values as a new revision. It stops if another reviewer has saved since.'));
      for (const [id,item] of undo) area.append(row(item.doc.input.name,detail(short(item.expected)),button('Undo',async()=>{
        if (!confirm('Restore the values before this correction as a new revision of '+item.doc.input.name+'?')) return;
        const saved=await adapter.save(id,item.expected,item.doc.review,'Undo grouped correction · '+item.expected);
        if (!saved?.version?.id) throw Error('Undo was not confirmed.');
        undo.delete(id);await refreshGroups();notify('Restored '+item.doc.input.name+' as revision '+short(saved.version.id)+'.');
      })));
      view.append(area);
    }
    return {show,hide,showAssessment};
  }

  return {mount,assess,findings,pairedFacts,classify,aggregate,humanStats,county,members,trendCounts,parseEdit,planChanges,applyChanges,diffRows};
})();
if (typeof window!=='undefined') window.comparison=comparison;
if (typeof module!=='undefined') module.exports=comparison;
