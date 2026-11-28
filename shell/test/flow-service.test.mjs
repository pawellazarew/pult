import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import test from 'node:test'
import { createFlowService } from '../src/flows/service.mjs'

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
    assert.equal(result.status,'failed')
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
