import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createFlowService } from '../../src/flows/service.mjs'

const graph = {id:'sample', name:'Draft', nodes:[{
  id:'begin', label:'Start', kind:'start', x:30, y:45, config:{}, inputType:'any', outputType:'any',
}], edges:[]}
const messages = [{role:'user', content:'Rename it to Review'}]

function fixture(t, response) {
  const home = mkdtempSync(join(tmpdir(), 'pult-flow-assistant-'))
  t.after(() => rmSync(home, {recursive:true, force:true}))
  const calls = []
  const request = createFlowService(home, async (method, params) => {
    calls.push({method, ...params})
    if (method === 'agent.start') return {name:params.name}
    if (method === 'agent.prompt') return {turnId:'mine'}
    if (method === 'agent.rm') return {removed:true}
    assert.equal(method, 'agent.wait')
    return {reason:'matched', status:'idle', ok:true, turnId:'mine', ...response}
  })
  return {calls, request, ask:(body = {graph, messages}) => request('POST', '/api/assistant', body)}
}

test('editor sends the visible draft and conversation to an isolated read-only session; only returns a proposal', async t => {
  const proposal = {...graph, name:'Review'}
  const {calls, ask, request} = fixture(t, {text:JSON.stringify({reply:'Ready', graph:proposal})})
  const history = [...messages, {role:'assistant', content:'Ready'}, {role:'user', content:'Use Review'}]
  assert.deepEqual(await ask({graph, messages:history, provider:'claude'}), {reply:'Ready', graph:proposal})
  assert.deepEqual(calls.map(call => call.method), ['agent.start','agent.prompt','agent.wait','agent.rm'])
  const [start, prompt] = calls
  assert.ok(calls.every(call => call.name === start.name))
  assert.deepEqual([start.kind, start.scope, start.approval, start.browser], ['claude','general','read-only',false])
  assert.deepEqual(JSON.parse(prompt.text.trim().split('\n').at(-1)), {graph,messages:history})
  assert.deepEqual(await request('GET','/api/library'), [])
  assert.deepEqual(await request('GET','/api/runs'), [])
})

test('asks for clarification without changing the draft and removes the private session', async t => {
  const {calls, ask} = fixture(t, {text:'{"reply":"Which branch?"}'})
  assert.deepEqual(await ask(), {reply:'Which branch?'})
  assert.equal(calls[0].kind, 'codex')
  assert.equal(calls.at(-1).method, 'agent.rm')
})

test('invalid input cannot start a turn', async t => {
  const {ask, calls} = fixture(t, {})
  for (const body of [{graph, messages, provider:'unknown'},{graph, messages:[]},{graph, messages:[{role:'system',content:'…'}]}]) {
    await assert.rejects(ask(body))
  }
  assert.deepEqual(calls, [])
})

test('foreign turns, malformed JSON, invalid execution routes and malformed editor nodes never become proposals', async t => {
  const badRoute = {...graph, edges:[{id:'bad',from:'begin',to:'missing',on:'success'}]}
  for (const [response, error] of [
    [{turnId:undefined,status:'blocked_permission'}, /разрешение/],
    [{turnId:'other', text:'{"reply":"sure"}'}, /other/],
    [{text:'plain text'}, /JSON/],
    [{text:'{"reply":42}'}, /ответ/],
    [{text:JSON.stringify({reply:'ok', graph:{...graph, id:'another'}})}, /ID/],
    [{text:JSON.stringify({reply:'ok', graph:badRoute})}, /missing edge endpoint/],
    [{text:JSON.stringify({reply:'ok', graph:{...graph, nodes:[{...graph.nodes[0],x:'12px'}]}})}, /блок/],
  ]) {
    const {calls, ask} = fixture(t, response)
    await assert.rejects(ask(), error)
    assert.equal(calls.at(-1).method, 'agent.rm')
  }
})
