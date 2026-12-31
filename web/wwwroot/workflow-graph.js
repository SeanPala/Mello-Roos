// Keep the editable graph in the same form as WorkflowContent. Stages come from
// dependencies. Array order gives ready calls priority within the concurrency
// limit, with the built-in baseline always taking the first slot.
const workflowGraph = (() => {
  'use strict';
  const source = kind => ['independent','schedules','assessment','table'].includes(kind);
  const primaryKind = kind => ['independent','rates'].includes(kind);
  const full = kind => primaryKind(kind) || ['refinement','reconciliation','index'].includes(kind);
  const promptable = kind => primaryKind(kind) || ['refinement','reconciliation','fallback'].includes(kind);
  const joinable = kind => full(kind) || ['evidence','table'].includes(kind);
  const output = kind => joinable(kind) || kind==='schedules';
  const conditionKind = kind => ['refinement','index'].includes(kind) ? 'scoreBelow' :
    kind==='reconciliation' ? 'disagreement' : null;
  const accepts = (kind,parent) => {
    if (source(kind)) return false;
    if (kind==='rates') return parent==='schedules';
    if (kind==='fallback') return primaryKind(parent);
    return kind==='reconciliation' ? joinable(parent) : full(parent);
  };

  // Names are for people. Never rewrite a saved ID or an edge when naming
  // a step. Derive the same labels for old drafts and their frozen runs.
  function names(nodes) {
    const custom=n=>typeof n.label==='string'?n.label.trim():'';
    const defaults={
      schedules:'Schedule map',rates:'Staged extraction',
      independent:nodes.some(n=>n.id==='baseline')?'Alternate reader':'RMA reader',
      refinement:'Answer review',reconciliation:'Combined answer',index:'Index review',
      evidence:'Charge check',table:'Printed rows',assessment:'Evidence inventory',fallback:'Recovery'
    };
    const labels=new Map(), used=new Set();
    function assign(n,name) {
      let label=name;
      for (let i=2;used.has(label.toLowerCase());i++) label=name+' '+i;
      used.add(label.toLowerCase());
      labels.set(n.id,label);
    }
    // Break ties by stable identity, not by the order of cards in a lane.
    const sorted=[...nodes].sort((a,b)=>a.id.localeCompare(b.id,'en',{numeric:true}));
    const baseline=sorted.find(n=>n.id==='baseline');
    if (baseline) assign(baseline,custom(baseline) || 'Baseline');
    for (const n of sorted) if (!labels.has(n.id) && custom(n)) assign(n,custom(n));
    for (const n of sorted) if (!labels.has(n.id) && (source(n.kind) || primaryKind(n.kind))) assign(n,defaults[n.kind]);
    for (const n of sorted) {
      if (labels.has(n.id)) continue;
      const prefix={refinement:'Review of ',fallback:'Fallback for ',evidence:'Charge check for ',index:'Index review for '}[n.kind];
      const parent=nodes.find(p=>p.id===n.inputs?.[0]);
      const from=parent && (source(parent.kind) || primaryKind(parent.kind) || custom(parent)) && labels.get(parent.id);
      assign(n,prefix && from ? prefix+from : defaults[n.kind] || 'Step');
    }
    return labels;
  }

  // Prefer the run's frozen diagram. Older runs retain step kinds and
  // inputs on candidates or on the request event, even after a retry.
  function runNames(run) {
    const events=run.events || [];
    const diagram=run.diagram || events.find(e=>e.detail?.diagram)?.detail.diagram;
    const steps=new Map();
    for (const item of [...events.map(e=>e.detail),...(run.candidates || [])]) {
      if (!item?.step || !item.kind || item.step.includes('~')) continue;
      steps.set(item.step,{id:item.step,kind:item.kind,inputs:item.inputs || []});
    }
    const labels=names(diagram || [...steps.values()]);
    return id=>{
      const [key,prior]=id.split('~prior');
      const label=labels.get(key) || (key==='baseline'?'Baseline':'Step');
      return prior?label+' · prior attempt '+prior:label;
    };
  }

  function splitReader(flow,reader) {
    if (reader.kind!=='independent' || !flow.nodes.includes(reader) || flow.nodes.length>=32) return;
    const unique=kind=>{
      let i=1;
      while (flow.nodes.some(n=>n.id===kind+i)) i++;
      return kind+i;
    };
    const map={id:unique('schedules'),kind:'schedules',inputs:[],provider:'openai',
      model:reader.model,prompt:null,required:reader.required};
    const rates={...reader,kind:'rates',inputs:[map.id]};
    // The reserved baseline ID can only ever mean the original single call.
    if (reader.id==='baseline') {
      rates.id=unique('rates');
      for (const n of flow.nodes) n.inputs=n.inputs.map(id=>id===reader.id?rates.id:id);
      if (flow.primary===reader.id) flow.primary=rates.id;
      flow.parallelBaseline=false;
    }
    flow.nodes.splice(flow.nodes.indexOf(reader),1,map,rates);
    return map.id;
  }

  function layout(nodes) {
    const ranks=new Map();
    const remaining=new Set(nodes);
    const stages=[];
    // Do not draw an unfinished dependent as an independent source reader.
    // Cyclic or stale drafts are still inspectable and can be disconnected.
    for (let rank=1;remaining.size;rank++) {
      const ready=[...remaining].filter(n=>source(n.kind) ||
        (rank>1 && n.inputs.every(id=>ranks.has(id) || !nodes.some(other=>other.id===id))));
      if (!ready.length && rank>1) {
        stages.push([...remaining]);
        for (const n of remaining) ranks.set(n.id,rank);
        break;
      }
      stages.push(ready);
      for (const n of ready) {
        remaining.delete(n);
        ranks.set(n.id,rank);
      }
    }
    return {ranks,stages};
  }

  function blocked(nodes,from,to) {
    if (!from || !to || !accepts(to.kind,from.kind)) {
      if (to?.kind==='reconciliation') return 'Reconcile complete answers, charge checks or printed rows.';
      if (to?.kind==='rates') return 'Connect one Schedule map to extract Rates.';
      if (to?.kind==='fallback') return 'A fallback needs a combined or staged extraction.';
      if (source(to?.kind)) return 'This step reads the source directly.';
      return 'Connect a complete answer to this step.';
    }
    if (to.inputs.includes(from.id)) return 'These steps are already connected.';
    if (to.kind==='fallback' && nodes.some(n=>n!==to && n.kind==='fallback' && n.inputs.includes(from.id)))
      return 'This extraction already has a fallback.';
    // A new edge is legal even if the target currently appears earlier in
    // the drawing, provided the source does not depend on that target.
    const ancestors=new Set([from.id]);
    for (const id of ancestors) {
      if (id===to.id) return 'That connection would create a cycle.';
      for (const parent of nodes.find(n=>n.id===id)?.inputs || []) ancestors.add(parent);
    }
    return '';
  }

  function connect(nodes,from,to) {
    if (blocked(nodes,from,to)) return false;
    to.inputs=to.kind==='reconciliation'?[...to.inputs,from.id]:[from.id];
    return true;
  }

  // Palette shortcuts may suggest a peer. Once the user picks the other
  // inputs, use exactly that set or reject it, even if the set is empty.
  function plan(nodes,kind,parent,stage,others) {
    if (nodes.length>=32) return null;
    // The evidence scorer consumes one independent inventory per document.
    if (kind==='assessment' && nodes.some(n=>n.kind==='assessment')) return null;
    if (source(kind)) return !parent && (!stage || stage===1) ? [] : null;
    const {ranks}=layout(nodes);
    const available=nodes.filter(n=>(!stage || ranks.get(n.id)<stage) && accepts(kind,n.kind) &&
      (kind!=='fallback' || !nodes.some(other=>other.kind==='fallback' && other.inputs.includes(n.id))));
    const first=parent || available.findLast(n=>!stage || ranks.get(n.id)===stage-1);
    if (!first || !available.includes(first)) return null;
    const inputs=[first.id];
    if (kind==='reconciliation' && others) {
      if (!others.length || ![first,...others].some(n=>full(n.kind))) return null;
      for (const n of others) {
        if (!available.includes(n) || inputs.includes(n.id)) return null;
        inputs.push(n.id);
      }
    } else if (kind==='reconciliation') {
      // A new parallel reader should join its peer before any later result
      // that might already use that peer.
      const peers=available.filter(n=>n!==first && (full(first.kind)||full(n.kind)) &&
        (!stage || ranks.get(first.id)===stage-1 || ranks.get(n.id)===stage-1));
      const second=peers.find(n=>ranks.get(n.id)===ranks.get(first.id)) || peers.at(-1);
      if (!second) return null;
      inputs.push(second.id);
    }
    if (stage && Math.max(...inputs.map(id=>ranks.get(id)))!==stage-1) return null;
    return inputs;
  }

  function validProvider(n) {
    if (n.provider==='jev') return n.kind==='evidence' && ['jev-1.14.0','jev-1.16.0'].includes(n.model);
    if (n.provider==='clairic') return n.kind==='table' && n.model==='clairic';
    return n.provider==='openai' && (n.model==null || /^[a-z0-9][a-z0-9._:-]{0,199}$/i.test(n.model));
  }

  function problems(flow,prompts) {
    const errors=new Map();
    const seen=new Set();
    const fallbacks=new Set();
    const {nodes,primary}=flow;
    const inventories=nodes.filter(n=>n.kind==='assessment').length;
    if (!nodes.some(n=>primaryKind(n.kind) && n.id===primary))
      errors.set('','Choose a combined or staged extraction as the primary result.');
    if (flow.pages && (!Number.isInteger(flow.pages.ocrBelowChars) ||
        flow.pages.ocrBelowChars<1 || flow.pages.ocrBelowChars>5000))
      errors.set('@pages','Choose a threshold of 1–5,000 characters.');
    for (const n of nodes) {
      const fail=message=>errors.set(n.id,message);
      const parents=n.inputs.map(id=>nodes.find(other=>other.id===id));
      const condition=n.condition;
      if (n.id==='baseline' && (n.kind!=='independent' || n.model!=null || (n.prompt && n.prompt!=='baseline')))
        fail('Keep the original baseline unchanged.');
      else if (n.guidance!=null && (n.kind!=='schedules' || n.guidance.length>4000))
        fail('Use up to 4,000 characters of guidance on Schedule discovery only.');
      else if (!validProvider(n))
        fail('Check the provider and model name.');
      else if (n.prompt && n.prompt!=='baseline' && (!promptable(n.kind) || !prompts.has(n.prompt)))
        fail('Choose a published prompt.');
      else if (new Set(n.inputs).size!==parents.length ||
        parents.some(p=>!p || !seen.has(p.id) || !accepts(n.kind,p.kind)))
        fail('Disconnect invalid inputs and reconnect compatible steps.');
      else if (condition!=null && (!condition.kind || condition.kind!==conditionKind(n.kind)))
        fail('Choose a supported run condition for this step.');
      else if (condition?.kind==='disagreement' && condition.threshold!=null)
        fail('Remove the score threshold by choosing the disagreement condition again.');
      else if (condition?.kind==='disagreement' && parents.filter(p=>full(p.kind)).length<2)
        fail('Connect at least two complete answers to check for disagreement.');
      else if (condition?.kind==='scoreBelow' && (!Number.isFinite(condition.threshold) ||
          condition.threshold<0 || condition.threshold>100))
        fail('Set the evidence score threshold between 0 and 100.');
      else if (condition?.kind==='scoreBelow' && inventories!==1)
        fail('Include exactly one independent inventory to score this answer.');
      else if (n.kind==='reconciliation' && (parents.length<2 || !parents.some(p=>full(p.kind))))
        fail('Connect at least two inputs, including one complete answer.');
      else if (!source(n.kind) && n.kind!=='reconciliation' && parents.length!==1)
        fail(n.kind==='rates'?'Connect one Schedule map.':n.kind==='fallback'?'Connect one extraction.':'Connect one complete answer.');
      else if (n.kind==='fallback' && fallbacks.has(n.inputs[0]))
        fail('Only one fallback is allowed per extraction.');
      if (n.kind==='fallback') fallbacks.add(n.inputs[0]);
      seen.add(n.id);
    }
    return errors;
  }

  return {source,primaryKind,full,promptable,output,joinable,conditionKind,names,runNames,splitReader,layout,blocked,connect,plan,problems};
})();
if (typeof module!=='undefined') module.exports=workflowGraph;
