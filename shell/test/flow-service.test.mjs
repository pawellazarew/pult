import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import test from 'node:test'
import { createFlowService } from '../../src/flows/service.mjs'

const graph = {
  id:'parent', nodes:[
    {id:'start',kind:'start'},
    {id:'ask',kind:'model',outputType:'object',config:{model:'tester',prompt:'Test this build'}},
  ], edges:[{id:'go',from:'start',to:'ask'}],
}

function fixture(t, rpc) {
  const home = mkdtempSync(join(tmpdir(),'pult-flow-test-'))
  t.after(() => rmSync(home,{recursive:true,force:true}))
  return { home, request:createFlowService(home,rpc) }
}

async function finish(request, flow = graph) {
  const { runId } = await request('POST','/api/run',{graph:flow,input:'build-1'})
  for (let i = 0; i < 100; i++) {
    const state = await request('GET','/api/runs/' + runId)
    if (state.status !== 'running') return state
    await sleep(5)
  }
  assert.fail('Workflow did not complete')
}

test('typed model response stays linked to provider turn in the durable journal', async t => {
  const {request,home} = fixture(t, async (method,params) => {
    assert.equal(params.name,'tester')
    if (method === 'agent.prompt') {
      assert.match(params.text,/JSON value of type object/)
      return {turnId:'turn-one'}
    }
    assert.equal(method,'agent.wait')
    assert.deepEqual(params.until,['idle','done'])
    return {turnId:'turn-one',reason:'matched',status:'idle',ok:true,text:'{"passed":true}'}
  })
  const result = await finish(request)
  assert.equal(result.status,'succeeded')
  assert.deepEqual(result.output,{passed:true})
  const event = result.events.find(e => e.turnId === 'turn-one')
  assert.equal(event.nodeId,'ask')
  assert.equal(event.session,'tester')
  const attempt = result.events.filter(e => e.attemptId === event.attemptId)
  assert.ok(event.attemptId)
  assert.equal(attempt.find(e => Object.hasOwn(e, 'input')).input, 'build-1')
  assert.deepEqual(attempt.find(e => e.status === 'succeeded').output, {passed:true})
  assert.deepEqual(await createFlowService(home,()=>{} )('GET','/api/runs/' + result.runId),result)
})

test('foreign turn, missing outcome and invalid JSON fail with distinct reasons', async t => {
  for (const [reply, message] of [
    [{turnId:'foreign',text:'{}'},/foreign/],
    [{reason:'timeout',status:'working'},/истекло время/],
    [{text:'{}'},/ответ без ID/],
    [{turnId:'own',text:'bad'},/некорректный JSON/],
  ]) {
    const {request} = fixture(t, async method => method === 'agent.prompt' ? {turnId:'own'}
      : {status:'idle',ok:true,reason:'matched',...reply})
    const result = await finish(request)
    assert.equal(result.status,reply.turnId === 'own' ? 'failed' : 'needs_reconciliation')
    assert.match(result.error,message)
    assert.match(result.events.at(-1).message,message)
  }
})

test('restart recovers incomplete run and preserves its last journaled block', async t => {
  const {home} = fixture(t,()=>{})
  const base = join(home,'flows','runs','lost')
  writeFileSync(base+'.json',JSON.stringify({runId:'lost',graphId:'parent',status:'running',time:'2026-01-01'}))
  writeFileSync(base+'.jsonl','{"nodeId":"ask","status":"running"}\n{"turn')
  const request = createFlowService(home,()=>{})
  const history = await request('GET','/api/runs')
  assert.equal(history[0].status,'failed')
  const result = await request('GET','/api/runs/lost')
  assert.equal(result.events[0].nodeId,'ask')
  assert.equal(result.snapshot, undefined)
  assert.match(result.events[1].message,/запись журнала/)
  assert.match(JSON.parse(readFileSync(base+'.json','utf8')).error,/завершился/)
})

test('imported graph in library runs inside a parent after restart', async t => {
  const {home,request} = fixture(t,()=>{})
  await request('PUT','/api/library',{id:'test-suite',nodes:[{id:'start',kind:'start'},{id:'pass',kind:'constant',config:{value:true}}],edges:[{id:'go',from:'start',to:'pass'}]})
  const fresh = createFlowService(home,()=>{})
  const parent = {...graph,nodes:[graph.nodes[0],{id:'ask',kind:'flow',config:{flowId:'test-suite'}}]}
  const result = await finish(fresh,parent)
  assert.equal(result.output,true)
  assert.ok(result.events.some(e => e.flowId === 'test-suite' && e.depth === 1))
})

test('first reply cancels only the losing correlated turn and ignores late RPC results', async t => {
  const bothWaiting = Promise.withResolvers()
  const lateReply = Promise.withResolvers()
  const stops = []
  const {request} = fixture(t, async (method,params) => {
    if (method === 'agent.prompt') return {turnId:params.name+'-turn'}
    if (method === 'agent.stop') { stops.push(params); return {stopped:true} }
    if (params.name === 'slow') {
      bothWaiting.resolve()
      return lateReply.promise
    }
    await bothWaiting.promise
    return {ok:true,turnId:'fast-turn',reason:'matched',status:'idle',text:'answer'}
  })
  for (const name of ['slow','fast']) await request('PUT','/api/library',{
    ...graph,id:name,nodes:[graph.nodes[0],{id:'ask',kind:'model',config:{model:name}}]
  })
  const result = await finish(request,{...graph,nodes:[graph.nodes[0],
    {id:'ask',kind:'parallel',config:{wait:'first',branches:['slow','fast']}}]})
  assert.equal(result.output,'answer')
  assert.deepEqual(stops,[{name:'slow',turnId:'slow-turn'}])
  assert.ok(result.events.some(e=>e.status === 'cancelled' && e.session === 'slow' && e.branchIndex === 0))
  lateReply.reject(Error('daemon lost after cancellation'))
  await sleep(1)
  assert.deepEqual(await request('GET','/api/runs/'+result.runId),result)
})

test('cancellation during prompt acceptance waits for the exact turn ID before stopping', async t => {
  const submitted = Promise.withResolvers()
  const acceptSlow = Promise.withResolvers()
  let waitSlow = false
  const stops = []
  const {request} = fixture(t, async (method,params) => {
    if (method === 'agent.stop') { stops.push(params); return {stopped:true} }
    if (method === 'agent.prompt' && params.name === 'slow') {
      submitted.resolve()
      return acceptSlow.promise
    }
    if (method === 'agent.prompt') return {turnId:'fast-turn'}
    if (params.name === 'slow') waitSlow = true
    await submitted.promise
    setImmediate(()=>acceptSlow.resolve({turnId:'accepted-after-cancel'}))
    return {ok:true,turnId:'fast-turn',reason:'matched',status:'idle',text:'fast'}
  })
  for (const name of ['slow','fast']) await request('PUT','/api/library',{
    ...graph,id:name,nodes:[graph.nodes[0],{id:'ask',kind:'model',config:{model:name}}]
  })
  const result = await finish(request,{...graph,nodes:[graph.nodes[0],
    {id:'ask',kind:'parallel',config:{wait:'first',branches:['slow','fast']}}]})
  assert.equal(result.output,'fast')
  assert.equal(waitSlow,false)
  assert.deepEqual(stops,[{name:'slow',turnId:'accepted-after-cancel'}])
})


test('snapshot keeps referenced recipes after edits and distinguishes two instances of a branch', async t => {
  const {request} = fixture(t, () => assert.fail('Unexpected RPC'))
  const leaf = {id:'leaf', name:'Original', nodes:[
    {id:'start', kind:'start'}, {id:'value', kind:'constant', config:{value:false}},
  ], edges:[{id:'go', from:'start', to:'value'}]}
  const child = {...graph, id:'child', nodes:[graph.nodes[0], {id:'ask', kind:'flow', config:{flowId:'leaf'}}]}
  const root = {...graph, nodes:[graph.nodes[0], {id:'ask', kind:'parallel', config:{branches:['child','child']}}]}
  for (const flow of [child, leaf, {...leaf, id:'unrelated'}]) await request('PUT','/api/library',flow)

  const result = await finish(request, root)
  assert.deepEqual(result.output,[false,false])
  const entries = result.events.filter(e => e.flowId === 'leaf' && e.nodeId === 'value' && e.status === 'running')
  assert.deepEqual(entries.map(e => e.branchPath).sort(), [[0],[1]])
  assert.equal(new Set(entries.map(e => e.attemptId)).size,2)
  for (const entry of entries) {
    assert.equal(entry.input,'build-1')
    const completed = result.events.find(e => e.attemptId === entry.attemptId && e.status === 'succeeded')
    assert.equal(completed.output,false)
    assert.equal(completed.route,'success')
  }
  await request('PUT','/api/library',{...leaf, name:'Changed'})
  const saved = await request('GET','/api/runs/' + result.runId)
  assert.deepEqual(saved.snapshot,{graph:root,flows:[child,leaf]})
  assert.equal(Object.hasOwn((await request('GET','/api/runs'))[0],'snapshot'),false)
})

test('failed retry and successful transition have distinct persisted attempt IDs', async t => {
  let replies = 0
  const {request} = fixture(t, async method => {
    if (method === 'agent.prompt') return {turnId:'one'}
    if (++replies === 1) return {turnId:'one',status:'failed',ok:false,message:'temporary error'}
    return {turnId:'one',status:'done',ok:true,text:'{"ok":true}'}
  })
  const retry = {...graph, nodes:[graph.nodes[0], {...graph.nodes[1],
    config:{...graph.nodes[1].config, retries:1}}, {id:'end',kind:'end'}],
    edges:[...graph.edges,{id:'exit',from:'ask',to:'end'}]}
  const run = await finish(request, retry)
  const failed = run.events.find(e => e.status === 'retrying')
  const passed = run.events.find(e => e.nodeId === 'ask' && e.status === 'succeeded')
  assert.equal(failed.message,'temporary error')
  assert.notEqual(failed.attemptId,passed.attemptId)
  const edge = run.events.find(e => e.edgeId === 'exit')
  assert.equal(edge.attemptId,passed.attemptId)
  assert.equal(edge.route,'success')
})
