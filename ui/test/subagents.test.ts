import { test } from 'node:test'
import assert from 'node:assert/strict'
import { archiveFinished, currentSubagentKey, parseSubagentKeys, subagentViews, visibleSubagents } from '../src/model/subagents.js'
import type { AgentItem } from '../src/model/conversation.js'
const child = (id: number, toolUseId: string, items: AgentItem[] = [], state: AgentItem['state'] = 'ok'): AgentItem => ({ type: 'agent', key: String(id), id, ts: '2026-11-05T00:00:00Z', toolUseId, items, state })
test('subagent identity includes ancestor scope and always uses the existing projection', () => {
 const left = child(1, 'a', [child(2, 'same')]), right = child(3, 'b', [child(4, 'same')])
 const views = subagentViews([left,right])
 assert.equal(views.length,4); assert.notEqual(views[1]?.key,views[3]?.key)
 assert.equal(views[1]?.parentKey,views[0]?.key); assert.equal(views[0]?.item,left)
})
test('archive hides completed only; a resumed running child is visible again', () => {
 const done=child(1,'done'), working=child(2,'working',[],'running')
 const views=subagentViews([done,working]), hidden=archiveFinished(views,new Set())
 assert.deepEqual(visibleSubagents(views,hidden).map(v=>v.item.toolUseId),['working'])
 done.state='running'; assert.equal(visibleSubagents(views,hidden).length,2)
})
test('malformed persisted view state never invents children or crashes', () => {
 assert.deepEqual(parseSubagentKeys('broken'),[]); assert.deepEqual(parseSubagentKeys('{"key":1}'),[])
 assert.deepEqual(parseSubagentKeys('["a",2,"a",null,"b"]'),['a','b'])
})

test('a projected background task has a separate keyspace, and a correlated agent retains its saved tab', () => {
  const task = child(1, 'background:job')
  task.key = 'bg:job'
  task.background = { id: 'job', type: 'command', lastEventId: 1 }
  const providerAgent = child(2, 'background:job')
  const nested = child(3, 'parent', [task])
  const [firstTask, agent, parent, nestedTask] = subagentViews([task, providerAgent, nested])
  assert.notEqual(firstTask!.key, agent!.key)
  assert.notEqual(nestedTask!.key, firstTask!.key)
  assert.equal(nestedTask!.parentKey, parent!.key)
  providerAgent.background = { id: 'agent-task', type: 'local_agent', lastEventId: 2 }
  assert.equal(subagentViews([providerAgent])[0]!.key, agent!.key)
})


test('a background tab survives loading earlier events and later linking to a provider agent', () => {
 const task=child(20,'background:42')
 task.background={id:'42',type:'local_agent',lastEventId:20}
 task.key='bg:20:42'
 const [original]=subagentViews([task])
 task.key='bg:10:42'
 assert.equal(subagentViews([task])[0]!.key,original!.key)
 const agent=child(9,'call')
 agent.background=task.background
 const views=subagentViews([agent])
 assert.equal(currentSubagentKey(views,original!.key),views[0]!.key)
})
