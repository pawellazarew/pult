import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import test from 'node:test'
import { createFlowService } from '../../src/flows/service.mjs'

const review = {
  id:'review', name:'Review build', nodes:[
    {id:'start', kind:'start'}, {id:'vote', kind:'approval', label:'Review',config:{question:'Accept build?'}},
    {id:'accepted', kind:'end', label:'Publish'}, {id:'changes', kind:'constant', config:{value:'rework'}},
  ], edges:[
    {id:'begin',from:'start',to:'vote'}, {id:'yes',from:'vote',to:'accepted',on:'true'},
    {id:'no',from:'vote',to:'changes',on:'false'},
  ],
}
function fixture(t) {
  const home = mkdtempSync(join(tmpdir(),'flow-approval-'))
  t.after(() => rmSync(home,{recursive:true,force:true}))
  return () => createFlowService(home, () => assert.fail('Unexpected agent call'))
}
async function until(get, ready) {
  for (let i=0; i<100; i++) {
    const value = await get()
    if (ready(value)) return value
    await sleep(5)
  }
  assert.fail('Expected workflow state was not reached')
}
const pending = (service,count) => until(() => service('GET','/api/decisions'), list => list.length === count)
const resolve = (service, card, approved) => service('POST','/api/decisions/resolve', {...card, approved})
const finished = (service, runId) => until(() => service('GET','/api/runs/'+runId), state => state.status !== 'running')

test('a durable decision reuses its wait ID and accepts exactly one matching reply', async t => {
  const create = fixture(t)
  const first = create()
  const {runId} = await first('POST','/api/run',{graph:review,input:{build:42}})
  const [original] = await pending(first,1)
  assert.deepEqual(original.approveTargets,['Publish'])
  assert.deepEqual(original.rejectTargets,['changes'])
  first.suspend()
  const second = create()
  const [card] = await pending(second,1)
  assert.deepEqual(card,original)
  for (const bad of [{runId:'other'}, {attemptId:'3.2'}, {waitId:'stale'}]) {
    assert.deepEqual(await resolve(second,{...card,...bad},true),{resolved:false})
  }
  // Interrupt after the journaled vote but before the asynchronous engine advances.
  const reply = resolve(second,card,true)
  const duplicate = resolve(second,card,false)
  second.suspend()
  assert.deepEqual(await reply,{resolved:true})
  assert.deepEqual(await duplicate,{resolved:false})
  const third = create()
  const result = await finished(third,runId)
  assert.deepEqual(result.output,{build:42})
  assert.equal(result.events.filter(e => e.waitId === card.waitId && e.status === 'waiting_decision').length,1)
  assert.equal(result.events.filter(e => e.status === 'decision_resolved').length,1)
  assert.deepEqual(await third('GET','/api/decisions'),[])
  assert.deepEqual(await resolve(third,card,false),{resolved:false})
})

for (const wait of ['all','first']) {
  test('parallel '+wait+' decisions distinguish duplicate child instances and retire losing cards', async t => {
    const service = fixture(t)()
    await service('PUT','/api/library',review)
    const graph = {id:'outer', nodes:[
      {id:'start',kind:'start'}, {id:'join',kind:'parallel',config:{branches:['review','review'],wait}},
    ],edges:[{id:'begin',from:'start',to:'join'}]}
    const {runId} = await service('POST','/api/run',{graph,input:'ok'})
    const [left,right] = await pending(service,2)
    assert.notEqual(left.waitId,right.waitId)
    assert.notEqual(left.attemptId,right.attemptId)
    assert.deepEqual([left.branchPath,right.branchPath],[[0],[1]])
    await resolve(service,right,false)
    if (wait === 'all') await resolve(service,left,true)
    const result = await finished(service,runId)
    assert.deepEqual(result.output,wait === 'all' ? ['ok','rework'] : 'rework')
    assert.deepEqual(await pending(service,0),[])
    assert.deepEqual(await resolve(service,left,true),{resolved:false})
  })
}
