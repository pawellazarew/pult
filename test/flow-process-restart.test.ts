import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { connectClient, type Client } from '../dist/cli/client.js'
import { FAKE_CLAUDE, tempHome, waitFor, workIn } from './helpers.js'

it('a fresh daemon finishes the waiting model attempt from its recorded turn without resubmitting', async () => {
  const home = tempHome()
  const name = 'flow-fixture'
  const cwd = workIn(home, name)
  const stdinLog = join(cwd,'stdin.jsonl')
  writeFileSync(join(cwd,'.pult-fake.json'), JSON.stringify({scenario:'simple', stdinOut:stdinLog, hang:700}))
  const entry = fileURLToPath(new URL('../dist/daemon/main.js', import.meta.url))
  let child: ChildProcess | undefined
  let client: Client | undefined
  async function boot(): Promise<Client> {
    child = spawn(process.execPath,[entry],{stdio:'ignore',env:{
      ...process.env, PULT_HOME:home.paths.home, PULT_TEST:'1', PULT_TEST_NET:'ok', PULT_CLAUDE_BIN:FAKE_CLAUDE,
    }})
    assert.ok(await waitFor(async () => {
      try { client = await connectClient(home.paths); return true } catch { return false }
    },10000),'daemon failed to start')
    return client!
  }
  async function stop() {
    client?.close()
    if (!child || child.exitCode !== null || child.signalCode !== null) return
    const exited = once(child,'exit')
    child.kill('SIGTERM')
    await exited
  }
  try {
    const first = await boot()
    await first.request('agent.start',{name,kind:'claude',cwd})
    const graph = {id:'restart',name:'Restart',
      nodes:[{id:'begin',kind:'start'},{id:'model',kind:'model',outputType:'string',config:{model:name,prompt:'Reply PULT'}}],
      edges:[{id:'run-model',from:'begin',to:'model',on:'success'}]}
    const {runId} = await first.request('flow.request',{method:'POST',path:'/api/run',body:{graph,input:'review'}}) as {runId:string}
    const base = join(home.paths.home,'flows','runs',runId)
    const snapshot = () => JSON.parse(readFileSync(base+'.json','utf8'))
    const journal = () => readFileSync(base+'.jsonl','utf8')
    // Save the real waiting checkpoint. Restoring it after shutdown recreates the
    // crash boundary between durable agent completion and the flow journal append.
    let waitingJournal = ''
    assert.ok(await waitFor(() => {
      const current = journal()
      const lines = current.trim().split('\n').map(s => JSON.parse(s))
      const accepted = lines.findIndex(event => event.turnId && event.nodeId === 'model')
      if (accepted < 0) return false
      waitingJournal = current.split('\n').slice(0,accepted+1).join('\n')+'\n'
      return true
    },10000))
    const {turnId,flowEffectId} = JSON.parse(waitingJournal.trim().split('\n').at(-1)!)
    assert.ok(await waitFor(() => snapshot().status !== 'running',15000))
    const completed = snapshot()
    assert.equal(completed.status,'succeeded',completed.error)
    const receipt = JSON.parse(readFileSync(join(home.paths.home,'flows','receipts',flowEffectId+'.json'),'utf8'))
    assert.deepEqual([receipt.name,receipt.turnId,receipt.ok,receipt.text],[name,turnId,true,completed.output])
    await stop()
    const {output,finishedAt,...waiting} = completed
    writeFileSync(base+'.json',JSON.stringify({...waiting,status:'running'}))
    writeFileSync(base+'.jsonl',waitingJournal)
    const sent = readFileSync(stdinLog,'utf8')
    assert.ok(sent.includes('Reply PULT'))
    const next = await boot()
    assert.notEqual(first.daemon.pid,next.daemon.pid)
    assert.ok(await waitFor(() => snapshot().status !== 'running',10000))
    const restored = await next.request('flow.request',{method:'GET',path:'/api/runs/'+runId}) as {status:string;output:unknown;events:Array<{effect?:string;turnId?:string}>}
    assert.deepEqual([restored.status,restored.output],['succeeded',output])
    assert.equal(restored.events.filter(event => event.effect === 'dispatch').length,1)
    assert.equal(readFileSync(stdinLog,'utf8'),sent)
  } finally { await stop(); home.remove() }
})
