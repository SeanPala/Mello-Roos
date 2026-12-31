const {test}=require('node:test')
const assert=require('node:assert/strict')
const graph=require('../web/wwwroot/workflow-graph.js')
const step=(id,kind='independent',...inputs)=>({id,kind,inputs,provider:'openai'})
const check=nodes=>graph.problems({nodes,primary:'a'},new Set())

test('Readable step names follow inputs and overrides without changing identity or depending on lane order',()=>{
  const baseline=step('baseline'), other=step('independent1')
  const first=step('refinement1','refinement','baseline'), second=step('refinement2','refinement','independent1')
  const third=step('refinement3','refinement','baseline')
  const nodes=[baseline,other,first,second,third]
  const before=structuredClone(nodes)
  const labels=graph.names(nodes)
  assert.deepEqual(nodes,before)
  assert.equal(labels.get(first.id),'Review of Baseline')
  assert.equal(labels.get(second.id),'Review of Alternate reader')
  assert.equal(labels.get(third.id),'Review of Baseline 2')
  assert.deepEqual(graph.names([other,baseline,third,first,second]),labels)
  other.label='  Vision reader  '
  first.label='Check exceptions'
  assert.equal(graph.names(nodes).get(second.id),'Review of Vision reader')
  assert.equal(graph.names(nodes).get(first.id),'Check exceptions')
  assert.deepEqual(first.inputs,['baseline'])
  assert.equal(graph.names([step('orphan','refinement','missing')]).get('orphan'),'Answer review')
})

test('Palette, drop and connector rules agree for source, complete and partial results',()=>{
  const a=step('a'), b=step('b'), table=step('rows','table'), inventory=step('facts','assessment')
  const charge=step('charge','evidence','a'), backup=step('backup','fallback','a')
  const review=step('review','refinement','a'), index=step('index','index','b')
  const join=step('join','reconciliation','review','rows','charge')
  const nodes=[a,b,inventory,table,charge,backup,review,index,join]
  assert.equal(check(nodes).size,0)
  for (const parent of nodes) {
    for (const [kind,valid] of Object.entries({
      independent:[],table:[],assessment:[],fallback:[b],
      refinement:[a,b,review,index,join],index:[a,b,review,index,join],
      evidence:[a,b,review,index,join],reconciliation:[a,b,review,index,join,charge,table]
    })) {
      const allowed=valid.includes(parent)
      const inputs=graph.plan(nodes,kind,parent)
      assert.equal(!!inputs,allowed,parent.id+' → '+kind)
      assert.equal(!graph.blocked(nodes,parent,step('child',kind)),allowed)
      if (inputs) {
        assert(inputs.includes(parent.id))
        assert.equal(check([...nodes,step('child',kind,...inputs)]).size,0)
      }
    }
  }
  assert.equal(graph.plan([table,charge],'reconciliation'),null)
  assert.equal(graph.plan(nodes,'assessment'),null)
  assert.deepEqual(graph.plan(nodes,'reconciliation',b),['b','a'])
  assert.equal(graph.plan(nodes,'table',null,2),null)
  assert.equal(graph.plan(nodes,'index',a,3),null)
  assert.deepEqual(graph.plan(nodes,'index',join,4),['join'])
  assert(check([...nodes,step('extra','fallback','a')]).has('extra'))
  assert(check([...nodes,step('bad','reconciliation','a','a')]).has('bad'))
  assert(check([...nodes,step('bad','reconciliation','rows','charge')]).has('bad'))
})

test('Stage reconciliation keeps the exact chosen inputs and requires a complete answer and a preceding-stage output',()=>{
  const a=step('a'), b=step('b'), c=step('c'), facts=step('facts','assessment')
  const rows=step('rows','table'), charge=step('charge','evidence','a'), backup=step('backup','fallback','a')
  const review=step('review','refinement','b'), later=step('later','index','review')
  const nodes=[a,b,c,facts,rows,charge,backup,review,later]
  const join=(first,others,stage=3)=>graph.plan(nodes,'reconciliation',first,stage,others)
  assert.deepEqual(join(c,[b,a],2),['c','b','a'])
  assert.deepEqual(join(charge,[rows,c,a]),['charge','rows','c','a'])
  assert.deepEqual(join(review,[rows]),['review','rows'])
  assert.deepEqual(join(a,[charge]),['a','charge'])
  for (const others of [[],[rows],[a,a],[charge,a],[facts,a],[backup,a],[later],[step('b')]])
    assert.equal(join(charge,others),null)
  assert.equal(join(a,[b,c]),null)
  assert.equal(join(facts,[a],2),null)
  assert.equal(join(backup,[b]),null)
  assert.equal(graph.plan(nodes,'fallback',a,2),null)
  assert.deepEqual(graph.plan(nodes,'fallback',b,2),['b'])
})

test('Rewiring moves a whole branch but cannot create a cycle or change a rejected target',()=>{
  const a=step('a'), b=step('b'), one=step('one','refinement','a')
  const child=step('child','index','one'), two=step('two','refinement','b')
  const join=step('join','reconciliation','child','two')
  const nodes=[a,b,one,child,two,join]
  assert(graph.connect(nodes,two,one))
  const {stages}=graph.layout(nodes)
  assert.deepEqual(stages,[[a,b],[two],[one],[child],[join]])
  assert.equal(check(stages.flat()).size,0)
  assert(!graph.connect(nodes,join,two))
  assert(!graph.connect(nodes,two,two))
  assert(!graph.connect(nodes,child,join))
  assert.deepEqual(two.inputs,['b'])
  assert(graph.connect(nodes,a,join))
  assert.deepEqual(join.inputs,['child','two','a'])
})

test('Incomplete or older invalid drafts remain visible for repair, with publication blocked',()=>{
  const a=step('a'), b=step('b','index','c'), c=step('c','refinement','b')
  const orphan=step('orphan','evidence'), unknown=step('unknown','reconciliation','missing','a')
  const nodes=[a,b,c,orphan,unknown]
  const {stages}=graph.layout(nodes)
  assert.deepEqual(stages,[[a],[orphan,unknown],[b,c]])
  assert.deepEqual([...check(nodes).keys()],['b','orphan','unknown'])
  assert(graph.connect(nodes,a,b))
  assert(graph.connect(nodes,c,orphan))
  unknown.inputs=['a']
  assert(graph.connect(nodes,orphan,unknown))
  assert.equal(check(graph.layout(nodes).stages.flat()).size,0)
  assert.equal(graph.plan(Array.from({length:32},(_,i)=>step('n'+i)),'independent'),null)
})

test('Only supported provider, prompt and model combinations can run',()=>{
  const a=step('a')
  const invalid=[
    {...step('baseline'),model:'override'}, {...step('b'),model:'bad name'},
    {...step('c'),prompt:'unpublished'}, {...step('d'),provider:'jev',model:'jev-1.16.0'},
    {...step('e','evidence','a'),provider:'clairic',model:'clairic'},
    {...step('f','index','a'),prompt:'custom'}
  ]
  for (const n of invalid) assert(check([a,n]).has(n.id))
  assert.equal(check([a,{...step('rows','table'),provider:'clairic',model:'clairic'},
    {...step('charge','evidence','a'),provider:'jev',model:'jev-1.16.0'}]).size,0)
})

test('Score routing requires one separate inventory and a threshold, including both bounds',()=>{
  const a=step('a'), inventory=step('facts','assessment')
  for (const kind of ['refinement','index']) {
    const review=step('review',kind,'a')
    review.condition={kind:'scoreBelow',threshold:90}
    assert.match(check([a,review]).get('review'),/inventory/)
    assert(check([a,inventory,review,step('duplicate','assessment')]).has('review'))
    for (const threshold of [null,'',-1,101,NaN,Infinity,undefined]) {
      review.condition.threshold=threshold
      assert.match(check([a,review,inventory]).get('review'),/threshold/)
    }
    for (const threshold of [0,80.1,100]) {
      review.condition.threshold=threshold
      assert.equal(check([a,review,inventory]).size,0)
    }
    assert.deepEqual(review.inputs,['a'])
    assert(graph.blocked([a,review,inventory],inventory,review))
    review.condition={kind:'disagreement'}
    assert(check([a,review,inventory]).has('review'))
  }
})

test('Disagreement counts distinct complete answers and ignores supplementary checks',()=>{
  const a=step('a'), b=step('b'), table=step('rows','table'), charge=step('charge','evidence','a')
  const join=step('merge','reconciliation','a','rows','charge')
  const nodes=[a,b,table,charge,join]
  assert.equal(check(nodes).size,0)
  join.condition={kind:'disagreement'}
  assert.match(check(nodes).get('merge'),/two complete answers/)
  assert(graph.connect(nodes,b,join))
  assert.equal(check(nodes).size,0)
  for (const condition of [{kind:'disagreement',threshold:0},{kind:'scoreBelow',threshold:90},{kind:'other'},{}]) {
    join.condition=condition
    assert(check(nodes).has('merge'))
  }
  join.condition=null
  a.condition={kind:'disagreement'}
  assert(check(nodes).has('a'))
})

test('Schedule maps only feed Rates. Staged answers can be primary and preserve dependent connections.',()=>{
  const baseline=step('baseline'), fallback=step('fallback1','fallback','baseline')
  const review=step('refinement1','refinement','baseline')
  const flow={nodes:[baseline,fallback,review],primary:'baseline'}
  const mapId=graph.splitReader(flow,baseline)
  const [map,rates]=flow.nodes
  assert.equal(map.id,mapId)
  assert.equal(flow.primary,rates.id)
  assert.deepEqual(review.inputs,[rates.id])
  assert.deepEqual(fallback.inputs,[rates.id])
  assert.equal(graph.problems(flow,new Set()).size,0)
  assert.deepEqual(graph.plan(flow.nodes,'rates',map),[map.id])
  assert.equal(graph.plan(flow.nodes,'rates',rates),null)
  for (const task of ['refinement','fallback','evidence','reconciliation','index'])
    assert(graph.blocked(flow.nodes,map,step('other',task)))
  assert(graph.problems({...flow,primary:map.id},new Set()).has(''))
  assert(graph.problems({...flow,pages:{ocrBelowChars:0}},new Set()).has('@pages'))
  const custom={...step('custom'),label:'My prices',model:'one',prompt:'pin'}
  const variant={nodes:[custom],primary:'custom'}
  graph.splitReader(variant,custom)
  assert.equal(variant.nodes[1].id,'custom')
  assert.equal(variant.nodes[1].prompt,'pin')
  assert.equal(variant.nodes[0].model,'one')
  assert.equal(graph.names(variant.nodes).get('custom'),'My prices')
})

test('Run names come from the saved diagram or legacy checkpoint identities, including prior attempts',()=>{
  const legacy={candidates:[{step:'baseline',kind:'independent'},{step:'refinement1',kind:'refinement',inputs:['baseline']}]}
  assert.equal(graph.runNames(legacy)('refinement1'),'Review of Baseline')
  const run={events:[{detail:{diagram:[{...step('schedules1','schedules'),label:'Tax boundaries'}]}}]}
  assert.equal(graph.runNames(run)('schedules1~prior1'),'Tax boundaries · prior attempt 1')
  assert.equal(graph.names([{id:'broken',kind:'refinement',label:123}]).get('broken'),'Answer review')
})
