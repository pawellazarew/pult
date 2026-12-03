import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import test from 'node:test'
import { createFlowService } from '../../src/flows/service.mjs'

const start = {id:'start', kind:'start'}
const step = name => ({id:name, kind:'model', config:{model:name,retries:1}})
const chain = (id, nodes) => ({id, nodes:[start,...nodes], edges:nodes.map((node,i) =>
  ({id:'e'+i, from:i ? nodes[i-1].id : 'start', to:node.id}))})
const done = (turnId, text) => ({turnId, text, ok:true, status:'idle', reason:'matched'})

function setup(t) {
  const home = mkdtempSync(join(tmpdir(),'flow-restart-'))
  t.after(() => rmSync(home,{recursive:true,force:true}))
  return call => createFlowService(home, call)
}
async function waitFor(request, id, condition) {
  for (let i=0; i<100; i++) {
    const run = await request('GET','/api/runs/'+id)
    if (condition(run)) return run
    await sleep(5)
  }
  assert.fail('run did not reach expected checkpoint')
}

test('restart reuses committed model outputs and restores both matching child turns exactly once', async t => {
  const create = setup(t)
  const sent = []
  const old = create(async (method,p) => {
    if (method === 'agent.prompt') {
      sent.push(p)
      return {turnId:p.flowEffectId}
    }
    assert.equal(method,'agent.wait')
    if (p.name === 'setup') return done(sent[0].flowEffectId,'setup-result')
    return new Promise(() => {})
  })
  await old('PUT','/api/library',chain('child',[step('repeat')]))
  const graph = chain('root',[step('setup'), {id:'join', kind:'parallel',config:{branches:['child','child']}}])
  const {runId} = await old('POST','/api/run',{graph,input:'hello'})
  const before = await waitFor(old,runId,run => run.events.filter(e => e.turnId).length === 3)
  await old('PUT','/api/library',chain('child',[step('unrelated')]))
  old.suspend()
  const restored = []
  const waiting = Promise.withResolvers()
  const restart = create(async (method,p) => {
    if (method === 'agent.wait') { assert.equal(p.name,'repeat'); return waiting.promise }
    assert.equal(method,'flow.turnOutcome')
    assert.ok(sent.slice(1).some(call => call.flowEffectId === p.flowEffectId && call.name === p.name))
    assert.equal(p.turnId, p.flowEffectId)
    restored.push(p.turnId)
    return p.turnId === sent[1].flowEffectId ? done(p.turnId,'left') : {turnId:p.turnId,reason:'active'}
  })
  await restart('GET','/api/runs')
  await restart('GET','/api/runs/'+runId)
  waiting.resolve(done(sent[2].flowEffectId,'right'))
  const result = await waitFor(restart,runId,run => run.status !== 'running')
  assert.deepEqual(result.output,['left','right'])
  assert.deepEqual(result.events.slice(0,before.events.length),before.events)
  assert.equal(result.events.filter(e => e.effect === 'dispatch').length,3)
  assert.equal(new Set(restored).size,2)
  assert.equal(restored.length,2)
})

for (const persisted of [true,false]) {
  test('unacknowledged effect at shutdown: ' + (persisted ? 'use durable result by UUID' : 'require reconciliation'), async t => {
    const create = setup(t)
    const intent = Promise.withResolvers()
    const old = create((method,p) => {
      assert.equal(method,'agent.prompt')
      intent.resolve(p)
      return new Promise(() => {})
    })
    const {runId} = await old('POST','/api/run',{graph:chain('root',[step('tester')]),input:'go'})
    const {flowEffectId} = await intent.promise
    old.suspend()
    let lookups = 0
    const restart = create((method,p) => {
      assert.equal(method,'flow.turnOutcome')
      assert.equal(p.flowEffectId,flowEffectId)
      assert.equal(p.turnId,undefined)
      lookups++
      return persisted ? done('t1','exact result') : null
    })
    const result = await waitFor(restart,runId,run => run.status !== 'running')
    assert.equal(lookups,1)
    assert.equal(result.status,persisted ? 'succeeded' : 'needs_reconciliation')
    if (persisted) assert.equal(result.output,'exact result')
    else assert.match(result.error,/tester/)
    const again = create(() => assert.fail('terminal runs must not resume'))
    assert.deepEqual(result,await again('GET','/api/runs/'+runId))
  })
}

test('interrupted first-success race is left for verification even when both branches have receipts', async t => {
  const create = setup(t)
  const old = create(async (method,p) => {
    if (method === 'agent.prompt') return {turnId:p.flowEffectId}
    assert.equal(method,'agent.wait')
    return new Promise(() => {})
  })
  await old('PUT','/api/library',chain('child',[step('repeat')]))
  const graph = chain('race',[{id:'join', kind:'parallel',config:{branches:['child','child'],wait:'firstSuccess'}}])
  const {runId} = await old('POST','/api/run',{graph,input:'hello'})
  await waitFor(old,runId,run => run.events.filter(e => e.turnId).length === 2)
  old.suspend()
  const restart = create(() => assert.fail('an unknown winner cannot be selected by replay order'))
  const result = await waitFor(restart,runId,run => run.status !== 'running')
  assert.equal(result.status,'needs_reconciliation')
  assert.match(result.error,/join/)
})

test('losing an acknowledgement while the daemon is running does not dispatch a configured retry', async t => {
  const create = setup(t)
  const calls = []
  const request = create(async (method,params) => {
    calls.push({method,params})
    if (method === 'agent.prompt') throw Error('channel closed after dispatch')
    assert.equal(method,'flow.turnOutcome')
    return null
  })
  const {runId} = await request('POST','/api/run',{graph:chain('root',[step('writer')]),input:'go'})
  const result = await waitFor(request,runId,run => run.status !== 'running')
  assert.equal(result.status,'needs_reconciliation')
  assert.deepEqual(calls.map(c => c.method),['agent.prompt','flow.turnOutcome'])
  assert.equal(calls[0].params.flowEffectId,calls[1].params.flowEffectId)
})
