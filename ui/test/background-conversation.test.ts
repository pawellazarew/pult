import assert from 'node:assert/strict'
import { test } from 'node:test'
import { applyConversation, foldConversation } from '../src/model/conversation.js'
import type { AgentItem, ToolItem } from '../src/model/conversation.js'
import { applyEvent, beginEarlier, bootState, finishEarlier, finishHydrate } from '../src/model/state.js'
import type { PultEvent } from '../src/model/types.js'

let sequence = 0
function event(kind: PultEvent['kind'], data: Record<string,unknown>, provider: PultEvent['provider'] = 'claude', parentId?: string): PultEvent {
  const id = ++sequence
  return {id, ts:new Date(id * 1000).toISOString(),sessionId:'work',provider,kind,data,...(parentId ? {parentId} : {})}
}
const task = {id:'job',type:'local_bash',description:'npm test'}
const snapshot = (...tasks: Record<string,unknown>[]) => event('background.changed',{tasks,count:tasks.length})

test('snapshot task updates one stable card; missing, reactivated and confirmed outcome stay distinct', () => {
  const initial = foldConversation([snapshot(task)])
  const key = initial.items[0]?.key
  const closed = applyConversation(initial,snapshot())
  assert.equal((closed.items[0] as AgentItem).state,'stopped')
  const resumed = applyConversation(closed,snapshot({...task,description:'running tests'}))
  assert.equal((resumed.items[0] as AgentItem).state,'running')
  const end = event('background.task',{id:'job',status:'failed',summary:'2 failed'})
  const done = foldConversation([end,snapshot()],resumed)
  assert.equal(done.items.length,1)
  assert.equal(done.items[0]?.key,key)
  assert.equal((done.items[0] as AgentItem).background?.summary,'2 failed')
  assert.equal((done.items[0] as AgentItem).state,'error')
  assert.equal(applyConversation(done,end),done)
})

test('Claude async shell launch result remains nested in its running task until notification', () => {
  const events = [
    event('agent.spawned',{toolUseId:'parent'}),
    event('tool.called',{toolUseId:'call',name:'Bash',input:{command:'npm test'}},'claude','parent'),
    event('background.task',{...task,toolUseId:'call',status:'running'}),
    event('tool.finished',{toolUseId:'call',content:'Command running in background with ID job'},'claude','parent'),
  ]
  const running = foldConversation(events)
  const parent = running.items[0] as AgentItem
  assert.equal(running.items.length,1)
  assert.equal(parent.items.length,1)
  const row = parent.items[0] as AgentItem
  assert.equal(row.state,'running')
  assert.equal(row.background?.id,'job')
  assert.deepEqual((row.items[0] as ToolItem).input,{command:'npm test'})
  assert.match((row.items[0] as ToolItem).result ?? '',/Command running/)
  const done = applyConversation(running,event('background.task',{id:'job',status:'stopped'}))
  assert.equal(((done.items[0] as AgentItem).items[0] as AgentItem).state,'stopped')
})

test('Codex legacy command and subagent task ids correlate with existing provider items', () => {
  const out = foldConversation([
    event('agent.spawned',{toolUseId:'a'},'codex'),
    event('tool.called',{toolUseId:'b',name:'commandExecution',input:{command:'ls'}},'codex'),
    event('background.changed',{tasks:[{id:'a',type:'subagent'},{id:'b',type:'command'}]},'codex'),
    event('agent.finished',{toolUseId:'a'},'codex'),
    event('tool.finished',{toolUseId:'b',exitCode:2,isError:true,content:'fail'},'codex'),
    event('background.changed',{tasks:[]},'codex'),
  ])
  assert.equal(out.items.length,2)
  const [agent,command] = out.items as AgentItem[]
  assert.equal(agent?.toolUseId,'a')
  assert.equal(agent?.state,'ok')
  assert.equal(command?.state,'error')
  assert.equal((command?.items[0] as ToolItem).exitCode,2)
})

test('a task survives partial pages and live events, then stops on daemon restart', () => {
  const early = [event('tool.called',{toolUseId:'cmd',name:'Bash',input:{command:'npm test'}}),event('background.task',{...task,toolUseId:'cmd',status:'running'})]
  const late = [event('message.user',{text:'How is the job?'}),snapshot(task)]
  const last = late.at(-1)!
  let ui = bootState({events:[],activity:{work:last.ts},cursor:last.id})
  ui = finishHydrate(ui,'work',{events:late,more:true,oldest:late[0]!.id,cursor:last.id})
  const confirmation = event('background.task',{id:'job',status:'completed',summary:'ok'})
  ui = applyEvent(beginEarlier(ui,'work'),confirmation)
  ui = finishEarlier(ui,'work',{events:early,more:false,oldest:early[0]!.id,cursor:confirmation.id})
  assert.deepEqual(ui.sessions['work']?.conv,foldConversation([...early,...late,confirmation]))
  assert.equal(ui.earlier['work']?.replay,undefined)
  ui = applyEvent(ui,snapshot(task))
  ui = applyEvent(ui,{...event('daemon.started',{}),sessionId:'daemon'})
  assert.equal((ui.sessions['work']?.conv.items[0] as AgentItem).state,'stopped')
})

test('late correlation preserves the selected synthetic key and the actual command details', () => {
  const start = snapshot(task)
  const standalone = foldConversation([start])
  const merged = foldConversation([
    event('tool.called',{toolUseId:'c',name:'Bash',input:{command:'npm test'}}),
    event('background.task',{...task,toolUseId:'c',status:'running'}),
    event('status.changed',{status:'failed'}),
  ],standalone)
  const rows = merged.items.filter((it): it is AgentItem => it.type === 'agent')
  assert.equal(rows.length,1)
  assert.equal(merged.items.some(it=>it.type === 'tool'),false)
  assert.equal(rows[0]?.key,standalone.items[0]?.key)
  assert.equal(rows[0]?.state,'running')
  assert.deepEqual((rows[0]?.items[0] as ToolItem).input,{command:'npm test'})
})

test('interrupted Codex agent and legacy nonzero command exit retain their actual outcomes', () => {
  const conv = foldConversation([
    event('agent.spawned',{toolUseId:'agent'},'codex'),
    event('tool.called',{toolUseId:'cmd',name:'commandExecution'},'codex'),
    event('background.changed',{tasks:[{id:'agent',type:'subagent'},{id:'cmd',type:'command'}]},'codex'),
    event('agent.finished',{toolUseId:'agent',status:'interrupted',isError:true},'codex'),
    event('tool.finished',{toolUseId:'cmd',status:'completed',isError:false,exitCode:127},'codex'),
    event('background.changed',{tasks:[]},'codex')
  ])
  assert.deepEqual(conv.items.map(it => (it as AgentItem).state),['stopped','error'])
})

test('same background id in two parent scopes has independent stable UI keys', () => {
  const tasks = [
    event('agent.spawned',{toolUseId:'left'}),
    event('agent.spawned',{toolUseId:'right'}),
    event('background.task',{...task,status:'running'},'claude','left'),
    event('background.task',{...task,status:'running'},'claude','right'),
  ]
  const conv = foldConversation(tasks)
  const keys = conv.items.map(it=>(it as AgentItem).items[0]?.key)
  assert.ok(keys.every(key => key?.startsWith('bg:')))
  assert.notEqual(keys[0],keys[1])
  assert.deepEqual(foldConversation(tasks).items.map(it=>(it as AgentItem).items[0]?.key),keys)
})
