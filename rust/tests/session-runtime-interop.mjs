import { readCompleteJsonl } from './support/complete-jsonl.mjs'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { renameSync, copyFileSync, statSync, mkdtempSync, mkdirSync, chmodSync, writeFileSync, readFileSync, existsSync, rmSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import net from 'node:net'
const { connectClient } = await import('../../dist/cli/client.js')
const { layout } = await import('../../dist/core/paths.js')
const { createScheduleService } = await import('../../dist/schedules/service.js')
const { createRegistry } = await import('../../dist/sessions/registry.js')
const root = fileURLToPath(new URL('../../', import.meta.url))
const binary = resolve(process.argv[2])
const temp = mkdtempSync('/tmp/r3-session-')
chmodSync(temp, 0o700)
const home = join(temp, 'home'), account = join(temp, 'account'), native = join(account, 'native'), project = join(temp, 'project')
for (const path of [home, account, native, project]) { mkdirSync(path); chmodSync(path, 0o700) }
writeFileSync(join(home, '.rust-core-scratch'), 'pult-rust-scratch-v1\n', { mode: 0o600 })
writeFileSync(join(home, 'sessions.json'), JSON.stringify({ version: 2, sessions: [{
  name: 'copy-writer', provider: 'codex', mode: 'turn', approval: 'read-only',
  cwd: realpathSync(project), createdAt: new Date().toISOString(),
  providerSessionId: 'busy-writer', lastStatus: 'cold',
}] }), { mode: 0o600 })
writeFileSync(join(home, 'config.json'), JSON.stringify({ network: { codex: { mode: 'off' }, guard: { mode: 'allow', countries: ['FI'] } } }), { mode: 0o600 })
const installed = join(temp, 'installed-cli')
mkdirSync(installed); chmodSync(installed, 0o700)
const selectedProvider = join(installed, 'codex')
copyFileSync(join(root, 'rust/tests/fixtures/codex_daemon.py'), selectedProvider)
chmodSync(selectedProvider, 0o700)
copyFileSync(join(root, 'rust/tests/fixtures/codex_worker.py'), join(installed, 'codex_worker.py'))
const identity = file => {
  const actual = realpathSync(file), metadata = statSync(actual, { bigint: true })
  return { path: actual, realpath: actual, dev: String(metadata.dev), ino: String(metadata.ino), size: String(metadata.size), mtimeNs: String(metadata.mtimeNs), ctimeNs: String(metadata.ctimeNs) }
}
const env = { ...process.env, HOME: account, PULT_TEST: '1', PULT_CODEX_BIN: selectedProvider, PULT_CURL_BIN: join(root, 'rust/tests/fixtures/curl_loc_fi.sh'), OPENAI_API_KEY: 'fixture-only' }
for (const key of ['PULT_MEMORY_KEY', 'PULT_HOLDER_BIN']) delete env[key]
const paths = layout(home)
const scheduleFile = join(home, 'schedules.json')
const nodeFolder = () => {
  const path = realpathSync(project), stat = statSync(path, { bigint: true })
  return { path, dev: String(stat.dev), ino: String(stat.ino) }
}
const nodeSchedule = () => createScheduleService({
  file: scheduleFile,
  authorize() { return { folder: nodeFolder() } },
  async launch() { throw new Error('test must not dispatch from Node') },
  sessionFor(_id, name) { return name },
  onError(error) { throw error },
})
const scheduleOptions = {
  title: 'Node schedule fixture', prompt: 'from schedule', cwd: project,
  provider: 'codex', approval: 'ask',
  timing: { kind: 'once', at: Date.now() + 60 * 60_000 },
}
nodeSchedule().put(scheduleOptions)
const storedSchedules = JSON.parse(readFileSync(scheduleFile, 'utf8'))
storedSchedules[0].timing.at = storedSchedules[0].nextAt = Date.now() - 1500
storedSchedules[0].runs = [{ id: '39bc26dd-2441-4149-b0a2-91d8cc78b69b', at: Date.now() - 24 * 60 * 60_000, manual: true, status: 'starting' }]
writeFileSync(scheduleFile, JSON.stringify(storedSchedules) + '\n')
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
let client
let child, exited, stderr
function launch() {
  stderr = ''
  child = spawn(binary, ['--home', home, 'daemon', 'serve'], { env, stdio: ['ignore', 'ignore', 'pipe'] })
  child.stderr.on('data', bytes => { stderr = (stderr + bytes.toString()).slice(-4000) })
  exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })))
}
launch()
let checks = 0
async function until(check, label) {
  const deadline = Date.now() + 6000
  while (!await check()) { assert.equal(child.exitCode, null, `daemon exited: ${stderr}`); assert.ok(Date.now() < deadline, label); await pause(10) }
}
const journal = () => readCompleteJsonl(join(home, 'events/journal.jsonl'))
async function check(label, run) { await run(); checks++; console.log(`pass ${label}`) }
async function nativeCli(args, extra = {}) {
  const process = spawn(binary, ['--home', home, ...args], { env: { ...env, ...extra }, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = '', stderr = ''
  process.stdout.on('data', bytes => { stdout += bytes })
  process.stderr.on('data', bytes => { stderr += bytes })
  const timer = setTimeout(() => process.kill('SIGKILL'), 6000)
  try { const code = await new Promise(resolve => process.once('exit', resolve)); return { code, stdout, stderr } }
  finally { clearTimeout(timer) }
}
async function rawClient(memory) {
  const socket = net.createConnection(paths.sock)
  const frames = [], pending = []
  let text = ''
  socket.on('data', bytes => { text += bytes.toString(); while (text.includes('\n')) { const at = text.indexOf('\n'); const frame = JSON.parse(text.slice(0, at)); text = text.slice(at + 1); const waiter = pending.shift(); waiter ? waiter(frame) : frames.push(frame) } })
  socket.on('error', () => {})
  const next = () => frames.length ? Promise.resolve(frames.shift()) : new Promise((resolve, reject) => {
    const receive = frame => { clearTimeout(timer); resolve(frame) }
    const timer = setTimeout(() => { const at = pending.indexOf(receive); if (at >= 0) pending.splice(at, 1); reject(Error('wire frame deadline')) }, 3000)
    pending.push(receive)
  })
  await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject) })
  socket.write(JSON.stringify({ type: 'hello', protocol: 1, client: 'cli', ...(memory ? { memory } : { token: readFileSync(paths.token, 'utf8') }) }) + '\n')
  const hello = await next(); assert.equal(hello.type, 'hello_ok')
  return { hello, send: frame => socket.write(JSON.stringify(frame) + '\n'), next, close: () => socket.destroy() }
}
try {
  await until(() => existsSync(paths.sock) && existsSync(paths.token), 'daemon startup deadline')
  client = await connectClient(paths, { timeoutMs: 3000 })
  await check('creates and lists cold metadata without a provider or receipt', async () => {
    for (const [name, approval] of [['one', 'read-only'], ['ask', 'ask'], ['race', 'read-only']]) {
      const created = await client.request('agent.start', { kind: 'codex', name, cwd: project, approval })
      assert.equal(created.name, name); assert.equal(created.status, 'cold')
    }
    const list = await client.request('agent.list')
    assert.equal(list.sessions.length, 4); assert.ok(list.sessions.every(row => row.pendingPermissions === 0 && row.liveApproval === null))
    assert.equal(journal().length, 0); assert.equal(existsSync(join(native, 'messages.jsonl')), false)
  })
  await check('unsupported send forms leave no receipt or host', async () => {
    await assert.rejects(client.request('agent.prompt', { name: 'one', text: 'hello', queue: true, steer: true }), e => e.code === 'invalid_params')
    assert.equal(journal().length, 0); assert.equal(existsSync(join(native, 'messages.jsonl')), false)
  })
  await check('Rust slash suggestions from exact command listing stay metadata-only', async () => {
    const neutral = join(realpathSync(home), 'conversations')
    assert.equal(existsSync(neutral), false)
    const general = await client.request('agent.commands', { provider: 'zcode', scope: 'general' })
    assert.equal(general.cwd, neutral)
    assert.deepEqual(general.commands, [])
    assert.equal(statSync(neutral).mode & 0o777, 0o700)
    const params = { provider: 'codex', cwd: project }
    const result = await client.request('agent.commands', params)
    assert.equal(result.error, undefined)
    assert.deepEqual(result.commands, [{ name: 'fixture-skill', description: 'Local skill', source: 'plugin', provider: 'codex', insert: '$fixture-skill ' }])
    const nativeCalls = () => readCompleteJsonl(join(native, 'messages.jsonl'))
    assert.equal(nativeCalls().filter(frame => frame.method === 'skills/list').length, 1)
    assert.deepEqual(await client.request('agent.commands', params), result)
    assert.equal(nativeCalls().filter(frame => frame.method === 'skills/list').length, 1)
    assert.equal((await client.request('agent.commands', { ...params, force: true })).error, undefined)
    assert.equal(nativeCalls().filter(frame => frame.method === 'skills/list').length, 2)
    assert.ok(nativeCalls().every(frame => frame.method !== 'turn/start'))
    assert.equal(journal().length, 0)
  })
  await check('ordinary Codex turn uses the real daemon journal and durable thread metadata', async () => {
    const copied = await client.request('agent.prompt', { name: 'copy-writer', text: 'continue in copy' })
    assert.match(copied.turnId, /^pult-/)
    await until(async () => (await client.request('agent.list')).sessions.find(row => row.name === 'copy-writer').status === 'idle', 'copied turn did not finish')
    const copy = journal().find(row => row.sessionId === 'copy-writer' && row.data?.reason === 'active_writer_fork')
    assert.match(copy.data.providerSessionId, /^native-fork-/)
    const copyWire = readCompleteJsonl(join(native, 'messages.jsonl'))
    assert.equal(copyWire.filter(frame => frame.method === 'thread/fork').length, 1)
    assert.equal(copyWire.find(frame => frame.method === 'turn/start').params.threadId, copy.data.providerSessionId)
    const accepted = await client.request('agent.prompt', { name: 'one', text: 'hello one' })
    assert.match(accepted.turnId, /^pult-/)
    await until(async () => (await client.request('agent.list')).sessions.find(row => row.name === 'one').status === 'idle', 'turn did not finish')
    const events = journal().filter(row => row.sessionId === 'one')
    assert.equal(events.filter(row => row.kind === 'message.user').length, 1)
    assert.ok(events.some(row => row.kind === 'message.done'))
    const records = JSON.parse(readFileSync(join(home, 'sessions.json'), 'utf8')).sessions
    assert.ok(records.find(row => row.name === 'one').providerSessionId)
    const status = await client.request('daemon.status')
    assert.equal(status.nativeRuntime.hosts, 1)
    const retained = status.providerInstallations.codex
    assert.deepEqual(retained, { initialized: true, installation: identity(selectedProvider) })
    const updated = selectedProvider + '.new'
    writeFileSync(updated, readFileSync(selectedProvider, 'utf8') + '\n# synthetic installed CLI update\n', { mode: 0o700 })
    renameSync(updated, selectedProvider)
    assert.notDeepEqual(identity(selectedProvider), retained.installation)
    assert.deepEqual((await client.request('daemon.status')).providerInstallations.codex, retained, 'status must retain the selected runtime snapshot after a same-path update')
  })
  await check('Codex subagent lifecycle is visible in the persisted tree', async () => {
    await client.request('agent.prompt', { name: 'one', text: 'subagent' })
    await until(async () => {
      const current = (await client.request('agent.list')).sessions.find(row => row.name === 'one')
      const phases = journal().filter(row => row.sessionId === 'one' && row.kind === 'status.changed')
      assert.notEqual(phases.at(-1)?.data.errorCode, 'unsupported_background', 'foreground subagent was rejected on the shared daemon host')
      return current.status === 'idle'
    }, 'subagent turn did not finish')
    const events = journal().filter(row => row.sessionId === 'one')
    const opened = events.filter(row => row.kind === 'agent.spawned')
    const closed = events.filter(row => row.kind === 'agent.finished')
    assert.equal(opened.length, 1)
    assert.equal(closed.length, 1)
    assert.equal(closed[0].data.toolUseId, opened[0].data.toolUseId)
    assert.equal(closed[0].data.agentThreadId, opened[0].data.agentThreadId)
    assert.equal(closed[0].data.status, 'completed')
    const tree = await client.request('agent.tree', { name: 'one' })
    const child = tree.roots.find(node => node.kind === 'agent')
    assert.equal(child.id, opened[0].data.toolUseId)
    assert.equal(child.status, 'done')
    assert.equal(child.subagentType, '/root/checker')
    const childMessages = events.filter(row => row.parentId === opened[0].data.toolUseId)
    assert.deepEqual(childMessages.map(row => [row.kind, row.data.text]), [
      ['message.delta', 'child-only '],
      ['message.done', 'child-only text'],
    ])
    assert.ok(childMessages.every(row => !Object.hasOwn(row.data, 'questions')))
    assert.ok(childMessages[1].id < closed[0].id)
    assert.ok(!events.some(row => ['wrong native turn', 'text after child terminal'].includes(row.data?.text)))
    const final = events.filter(row => row.kind === 'message.done' && !row.parentId).at(-1)
    assert.equal(final.data.text, 'parent final')
    assert.equal((await client.request('daemon.status')).nativeRuntime.hosts, 1)
  })
  await check('Codex reconstructs nested subagents and their own wait', async () => {
    const before = journal().length
    await client.request('agent.prompt', { name: 'one', text: 'subagent-nested-complete' })
    await until(async () => (await client.request('agent.list')).sessions.find(row => row.name === 'one').status === 'idle', 'nested turn did not finish')
    const events = journal().slice(before).filter(row => row.sessionId === 'one')
    const child = events.find(row => row.kind === 'agent.spawned' && !row.parentId)
    const grandchild = events.find(row => row.kind === 'agent.spawned' && row.parentId === child.data.toolUseId)
    assert.ok(grandchild?.data.toolUseId)
    assert.ok(events.some(row => row.kind === 'message.done' && row.parentId === grandchild.data.toolUseId && row.data.text === 'grandchild result'))
    const tree = await client.request('agent.tree', { name: 'one' })
    const branch = tree.roots.find(node => node.id === child.data.toolUseId)
    const leaf = branch.children.find(node => node.id === grandchild.data.toolUseId)
    assert.equal(leaf.status, 'done')
    assert.ok(branch.children.some(node => node.name === 'wait' && node.status === 'done'))
  })
  await check('Codex publishes owned background tasks until their exact completion', async () => {
    const started = await client.request('agent.prompt', { name: 'one', text: 'background-drain' })
    const background = () => journal().filter(row => row.sessionId === 'one' && row.kind === 'background.changed')
    await until(() => background().at(-1)?.data.count === 2, 'missing background tasks')
    assert.deepEqual(background().at(-1).data.tasks.map(task => task.type).sort(), ['command', 'subagent'])
    const idle = async () => (await client.request('agent.list')).sessions.find(row => row.name === 'one').status === 'idle'
    await until(idle, 'foreground stayed busy after native turn/completed')
    const nextInput = 'background-next overlaps the first turn'
    await client.request('agent.prompt', { name: 'one', text: nextInput })
    await until(idle, 'next foreground did not finish')
    await until(() => background().at(-1)?.data.count === 4, 'both tails must be in the same background snapshot')
    const sends = readCompleteJsonl(join(native, 'messages.jsonl')).filter(entry => entry.method === 'turn/start')
    const original = sends.find(entry => entry.params.input.some(item => item.text === 'background-drain'))
    const next = sends.find(entry => entry.params.input.some(item => item.text === nextInput))
    assert.equal(next.params.threadId, original.params.threadId)
    assert.equal((await client.request('agent.stop', { name: 'one', turnId: started.turnId })).stopped, false)
    assert.deepEqual((await client.request('perm.list', { name: 'one' })).pending, [])
    assert.ok(!journal().some(row => row.sessionId === 'one' && row.data?.text === 'STALE_SECRET'))
    writeFileSync(join(native, 'finish-background'), '')
    await until(() => background().at(-1)?.data.count === 2, 'completing the old tail cleared the new tail')
    writeFileSync(join(native, 'finish-second-background'), '')
    await until(() => background().at(-1)?.data.count === 0, 'background tasks did not finish')
    assert.ok(journal().some(row => row.sessionId === 'one' && row.parentId && row.data?.text === 'background child text'))
  })
  await check('Rust configuration applies settings on the next native dispatch', async () => {
    await client.request('agent.start', { kind: 'codex', name: 'configured', cwd: project })
    await assert.rejects(client.request('agent.configure', { name: 'configured', approval: 'full', confirm: true }), error => error.code === 'consent_required')
    const shell = await connectClient(paths, { client: 'shell', timeoutMs: 3000 })
    let result
    try {
      result = await shell.request('agent.configure', { name: 'configured', model: 'next-model', effort: 'high', serviceTier: 'fast', approval: 'read-only', rememberAccess: true })
      const folder = await shell.request('agent.preflight', { cwd: project })
      assert.equal(folder.folder.access, 'read-only')
    } finally {
      shell.close()
    }
    assert.deepEqual(result.changes, {
      approval: { from: 'ask', to: 'read-only' }, effort: { from: null, to: 'high' },
      model: { from: null, to: 'next-model' }, serviceTier: { from: 'default', to: 'fast' },
    })
    assert.equal(result.when, 'next_turn')
    assert.deepEqual((await client.request('agent.configure', { name: 'configured', effort: 'high' })).changes, {})
    await client.request('agent.prompt', { name: 'configured', text: 'configured prompt' })
    await until(async () => (await client.request('agent.list')).sessions.find(row => row.name === 'configured').status === 'idle', 'configured turn did not finish')
    const nativeTurns = readCompleteJsonl(join(native, 'messages.jsonl'))
    const turn = nativeTurns.find(frame => frame.method === 'turn/start' && frame.params.input.some(item => item.text === 'configured prompt'))
    assert.equal(turn.params.model, 'next-model')
    assert.equal(turn.params.effort, 'high')
    assert.equal(turn.params.serviceTier, 'fast')
    assert.equal(turn.params.sandboxPolicy.type, 'readOnly')
  })
  await check('permission resolution is durable and rejects input rewriting', async () => {
    await client.request('agent.prompt', { name: 'ask', text: 'permit' })
    let card
    await until(async () => { card = (await client.request('perm.list', { name: 'ask' })).pending[0]; return !!card }, 'permission missing')
    assert.equal((await client.request('agent.list')).sessions.find(row => row.name === 'ask').status, 'blocked_permission')
    await assert.rejects(client.request('perm.resolve', { id: card.id, decision: 'allow', updatedInput: null }), e => e.code === 'invalid_params')
    assert.equal((await client.request('perm.list', { name: 'ask' })).pending.length, 1)
    const result = await client.request('perm.resolve', { id: card.id, decision: 'allow', scope: 'once' })
    assert.equal(result.resolved, true)
    await until(async () => (await client.request('agent.list')).sessions.find(row => row.name === 'ask').status === 'idle', 'resolved turn did not finish')
    assert.ok(journal().some(row => row.kind === 'permission.resolved' && row.data.decision === 'allow'))
  })
  await check('a stale turn id cannot stop the current turn', async () => {
    const accepted = await client.request('agent.prompt', { name: 'one', text: 'hold' })
    assert.equal((await client.request('agent.stop', { name: 'one', turnId: 'pult-stale' })).stopped, false)
    assert.equal((await client.request('agent.list')).sessions.find(row => row.name === 'one').status, 'working')
    assert.equal((await client.request('agent.stop', { name: 'one', turnId: accepted.turnId })).stopped, true)
    await until(async () => (await client.request('agent.list')).sessions.find(row => row.name === 'one').status === 'interrupted', 'stop did not interrupt')
  })
  await until(async () => (await client.request('daemon.status')).nativeRuntime.activeTurns === 0, 'previous stop cleanup')
  const row = async name => (await client.request('agent.list')).sessions.find(row => row.name === name)
  const done = name => until(async () => ['idle', 'done', 'failed', 'interrupted'].includes((await row(name)).status) && (await client.request('daemon.status')).nativeRuntime.activeTurns === 0, `${name}: terminal`)
  await check('Codex question answers bind the active turn or continue a completed one', async () => {
    const name = 'question-fixture'
    await client.request('agent.start', { name, kind: 'codex', cwd: project, approval: 'ask' })
    const prompt = text => client.request('agent.prompt', { name, text })
    const card = async after => {
      let found
      await until(() => {
        found = journal().find(e => e.sessionId === name && e.id > after && e.data?.questions)
        return !!found
      }, 'question did not reach the journal')
      return found
    }
    const reply = (questionId, answers) => client.request('agent.question.answer', { name, questionId, answers })
    const active = await prompt('ask-active')
    const live = await card(0)
    await assert.rejects(client.request('agent.question.answer', {
      name: 'one', questionId: live.id, answers: ['Blue'],
    }), e => e.code === 'not_found')
    await assert.rejects(reply(live.id, ['Reject']), e => e.code === 'invalid_params')
    assert.ok(!journal().some(e => e.data?.questionId === live.id))
    const parallel = await Promise.allSettled([reply(live.id, [' Blue ']), reply(live.id, [' Blue '])])
    assert.deepEqual(parallel.flatMap(result => result.status === 'fulfilled' ? [result.value.turnId] : []), [active.turnId])
    await done(name)
    const first = journal().filter(e => e.kind === 'message.user' && e.data?.questionId === live.id)
    assert.deepEqual(first.map(e => [e.data.text, e.data.steering]), [['Which color?\nBlue', true]])
    await assert.rejects(reply(live.id, ['Green']), e => e.code === 'invalid_params')

    const completed = await prompt('ask-completed')
    const later = await card(live.id)
    await done(name)
    const continuation = await reply(later.id, ['Green'])
    assert.notEqual(continuation.turnId, completed.turnId)
    await done(name)
    const second = journal().filter(e => e.kind === 'message.user' && e.data?.questionId === later.id)
    assert.deepEqual(second.map(e => [e.data.text, e.data.steering]), [['Which color?\nGreen', undefined]])

    await prompt('ask-completed')
    const stale = await card(later.id)
    await done(name)
    await prompt('continue without answering')
    await done(name)
    await assert.rejects(reply(stale.id, ['Green']), e => e.code === 'invalid_params')
    assert.ok(!journal().some(e => e.data?.questionId === stale.id))

    await prompt('ask-completed')
    const failedCard = await card(stale.id)
    await done(name)
    await reply(failedCard.id, ['Fail'])
    writeFileSync(join(native, 'retry-terminal'), '')
    await done(name)
    assert.equal((await row(name)).status, 'failed')
    await client.request('agent.retry', { name })
    writeFileSync(join(native, 'retry-terminal'), '')
    await done(name)
    const failedInput = journal().filter(e => e.kind === 'message.user' && e.sessionId === name && e.data?.text === 'Which color?\nFail')
    assert.deepEqual(failedInput.map(e => e.data.questionId), [failedCard.id, undefined])
  })
  await check('Codex terminal before the start reply keeps the accepted turn and completion', async () => {
    const name = 'early-terminal'
    await client.request('agent.start', { name, kind: 'codex', cwd: project, approval: 'ask' })
    const accepted = await client.request('agent.prompt', { name, text: 'early' })
    await done(name)
    const terminal = journal().findLast(event => event.sessionId === name && event.kind === 'status.changed')
    assert.equal(terminal.data.status, 'idle')
    assert.equal(terminal.data.turnId, accepted.turnId)
    assert.equal(terminal.data.completion.outcome.text, 'early text')
  })
  await check('retry sends the failed foreground input and marks only its failure seen', async () => {
    const name = 'retry-fixture'
    await client.request('agent.start', { name, kind: 'codex', cwd: project, approval: 'ask' })
    await assert.rejects(client.request('agent.retry', { name }), e => e.code === 'invalid_params')
    const input = { name, text: 'retry-failure original input' }
    const failed = await client.request('agent.prompt', input)
    writeFileSync(join(native, 'retry-terminal'), '')
    await done(name)
    const failure = (await row(name)).attention
    assert.equal(failure.kind, 'failed')
    assert.equal(failure.turnId, failed.turnId)
    const retry = await client.request('agent.retry', { name })
    assert.notEqual(retry.turnId, failed.turnId)
    writeFileSync(join(native, 'retry-terminal'), '')
    await done(name)
    const after = await row(name)
    assert.equal(after.lastSeenEventId, failure.id)
    assert.equal(after.attention.turnId, retry.turnId)
    assert.ok(after.attention.id > failure.id)
    assert.deepEqual(journal().filter(e => e.sessionId === name && e.kind === 'message.user')
      .map(e => e.data.text), [input.text, input.text])
    await client.request('agent.prompt', { name, text: 'hold newer turn' })
    await assert.rejects(client.request('agent.retry', { name }), e => e.code === 'invalid_params')
    await client.request('agent.stop', { name })
    await done(name)
    await assert.rejects(client.request('agent.retry', { name }), e => e.code === 'invalid_params')
  })
  const queue = async (text, name = 'one') => client.request('agent.prompt', { name, text, queue: true })
  await check('steering uses same public turn and rejection has no fake receipt', async () => {
    const active = await client.request('agent.prompt', { name: 'one', text: 'hold steering' })
    const before = journal().filter(e => e.kind === 'message.user').length
    await assert.rejects(client.request('agent.prompt', { name: 'one', text: 'reject-steer', steer: true }), e => e.code === 'invalid_params')
    assert.equal(journal().filter(e => e.kind === 'message.user').length, before)
    const steered = await client.request('agent.prompt', { name: 'one', text: 'clarify', steer: true })
    assert.equal(steered.turnId, active.turnId)
    const receipt = journal().find(e => e.kind === 'message.user' && e.data.text === 'clarify')
    assert.equal(receipt.data.steering, true); assert.equal(receipt.data.turnId, active.turnId)
  })
  await check('selected queue send steers only that item; edit/move/remove preserve remaining order', async () => {
    const a = await queue('🦀'.repeat(240)), b = await queue('selected second')
    assert.equal(a.queued, true); assert.equal(b.queued, true)
    assert.equal((await client.request('agent.stop', { name: 'one', turnId: 'stale-queue-turn' })).stopped, false)
    assert.notEqual((await row('one')).queuePaused, true)
    const selected = await client.request('agent.queue.send', { name: 'one', id: b.id })
    assert.match(selected.turnId, /^pult-/)
    await assert.rejects(client.request('agent.queue.send', { name: 'one', id: b.id }), e => e.code === 'queue_item_sent')
    const held = await client.request('agent.queue.move', { name: 'one', id: a.id, hold: true })
    assert.equal([...held.queue[0].text].length, 200); assert.equal([...held.edit.text].length, 240)
    const storedBefore = JSON.parse(readFileSync(join(home, 'sessions.json'))).sessions.find(r => r.name === 'one').queue[0]
    await client.request('agent.queue.move', { name: 'one', id: a.id, text: 'edited first' })
    const storedAfter = JSON.parse(readFileSync(join(home, 'sessions.json'))).sessions.find(r => r.name === 'one').queue[0]
    assert.equal(storedBefore.id, storedAfter.id); assert.equal(storedBefore.at, storedAfter.at)
    assert.deepEqual(journal().find(e => e.kind === 'queue.updated').data, { id: a.id })
    const c = await queue('remove me')
    await client.request('agent.queue.move', { name: 'one', id: c.id, to: 0 })
    assert.deepEqual((await row('one')).queue.map(q => q.id), [c.id, a.id])
    await client.request('agent.queue.remove', { name: 'one', id: c.id })
    await assert.rejects(client.request('agent.queue.move', { name: 'one', id: c.id, text: 'late' }), e => e.code === 'queue_item_removed')
    const receipt = journal().find(e => e.kind === 'message.user' && e.data.queueItemId === b.id)
    assert.equal(receipt.data.steering, true); assert.equal(typeof receipt.data.queueItemAt, 'string')
  })
  await check('successful completion drains FIFO with durable per-item receipts', async () => {
    const second = await queue('fifo second')
    await client.request('agent.prompt', { name: 'one', text: 'complete-steer', steer: true })
    try {
      await until(async () => {
        const current = await row('one')
        return !current.queue?.length && current.status === 'idle'
      }, 'FIFO did not drain')
    } catch (error) {
      const current = await row('one')
      const record = JSON.parse(readFileSync(join(home, 'sessions.json'))).sessions.find(r => r.name === 'one')
      const phases = journal().filter(e => e.sessionId === 'one' && e.kind === 'status.changed').slice(-5)
        .map(e => ({ status: e.data.status, code: e.data.errorCode, hasTurn: !!e.data.turnId }))
      const { nativeRuntime: { activeTurns } } = await client.request('daemon.status')
      console.error('FIFO state', JSON.stringify({
        status: current.status, items: current.queue?.length ?? 0, paused: current.queuePaused === true,
        dispatchPending: !!record?.queueDispatch, activeTurns, phases,
      }))
      throw error
    }
    const messages = journal().filter(e => e.sessionId === 'one' && e.kind === 'message.user')
    const first = messages.findIndex(e => e.data.text === 'edited first'), last = messages.findIndex(e => e.data.queueItemId === second.id)
    assert.ok(first >= 0 && last > first); assert.equal(messages.filter(e => e.data.queueItemId === second.id).length, 1)
  })
  await check('interrupt-and-send pauses old queue; idle queue:true bypasses paused backlog', async () => {
    await client.request('agent.prompt', { name: 'one', text: 'hold interrupt' })
    const old = await queue('old paused')
    await client.request('agent.prompt', { name: 'one', text: 'replacement', interrupt: true })
    await done('one')
    assert.equal((await row('one')).queuePaused, true); assert.equal((await row('one')).queue[0].id, old.id)
    const fresh = await queue('idle bypass')
    assert.equal(typeof fresh.turnId, 'string'); await done('one')
    assert.equal((await row('one')).queue[0].id, old.id)
    await client.request('agent.queue.send', { name: 'one', id: old.id }); await done('one')
  })
  await check('edit holds survive resume until disconnect releases their owner', async () => {
    await client.request('agent.prompt', { name: 'one', text: 'hold before edit' })
    const pending = await queue('after disconnect')
    await client.request('agent.stop', { name: 'one' }); await done('one')
    const editor = await connectClient(paths, { timeoutMs: 3000 })
    await editor.request('agent.queue.move', { name: 'one', id: pending.id, hold: true })
    await client.request('agent.queue.resume', { name: 'one' })
    const behind = await queue('behind held head')
    assert.equal(behind.queued, true)
    editor.close()
    await until(async () => !(await row('one')).queue?.length && (await row('one')).status === 'idle', 'disconnect did not release/drain held queue')
    const texts = journal().filter(e => e.kind === 'message.user').map(e => e.data.text)
    assert.ok(texts.indexOf('after disconnect') < texts.indexOf('behind held head'))
  })
  await check('image-only queued input survives hold/edit and steers native image blocks', async () => {
    const turn = await client.request('agent.prompt', { name: 'one', text: 'hold image' })
    const directory = join(home, 'attachments', 'one', '2026-11-12')
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const imagePath = join(directory, 'fixture.png')
    const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0f8AAAAASUVORK5CYII=', 'base64')
    writeFileSync(imagePath, bytes, { mode: 0o600 })
    const path = realpathSync(imagePath)
    const attachment = { path, name: 'fixture.png', bytes: bytes.length, mime: 'image/png', kind: 'file' }
    const queued = await client.request('agent.prompt', { name: 'one', text: '', attachments: [attachment], queue: true })
    const held = await client.request('agent.queue.move', { name: 'one', id: queued.id, hold: true })
    assert.equal(held.edit.text, ''); assert.deepEqual(held.edit.attachments, [attachment])
    await client.request('agent.queue.move', { name: 'one', id: queued.id, text: '' })
    const accepted = await client.request('agent.queue.send', { name: 'one', id: queued.id })
    assert.equal(accepted.turnId, turn.turnId)
    const wire = readCompleteJsonl(join(native, 'messages.jsonl')).findLast(e => e.method === 'turn/steer')
    assert.deepEqual(wire.params.input, [{ type: 'localImage', path }])
    const receipt = journal().find(e => e.kind === 'message.user' && e.data.queueItemId === queued.id)
    assert.equal(receipt.data.text, ''); assert.deepEqual(receipt.data.attachments, [attachment])
    await assert.rejects(client.request('agent.prompt', { name: 'one', text: '', attachments: [{ ...attachment, path: join(home, 'foreign.png') }], queue: true }), e => e.code === 'invalid_params')
    await client.request('agent.stop', { name: 'one' }); await done('one')
  })
  await check('queue capacity and Unicode byte budgets reject atomically', async () => {
    await client.request('agent.prompt', { name: 'one', text: 'hold limits' })
    await assert.rejects(queue('x'.repeat(50001)), e => e.code === 'invalid_params')
    const large = await queue('🦀'.repeat(50000))
    await assert.rejects(queue('🦀'.repeat(20000)), e => e.code === 'invalid_params')
    assert.equal((await row('one')).queue.length, 1)
    await client.request('agent.queue.send', { name: 'one', id: large.id })
    const delivered = journal().find(e => e.kind === 'message.user' && e.data.queueItemId === large.id)
    assert.equal([...delivered.data.text].length, 50000)
    for (let i = 0; i < 20; i++) assert.equal((await queue(`cap-${i}`)).queued, true)
    await assert.rejects(queue('overflow'), e => e.code === 'invalid_params')
    const queued = (await row('one')).queue
    assert.equal(queued.length, 20)
    for (const item of queued) await client.request('agent.queue.remove', { name: 'one', id: item.id })
    await client.request('agent.stop', { name: 'one' }); await done('one')
  })
  await check('real Rust CLI queue, steer and interrupt flags reach the daemon', async () => {
    const first = await nativeCli(['agent', 'prompt', 'one', 'hold cli', '--json'])
    assert.equal(first.code, 0, first.stderr); const active = JSON.parse(first.stdout); assert.equal(active.waiting, false)
    const waiting = await nativeCli(['agent', 'prompt', 'one', 'queued cli', '--queue', '--json'])
    assert.equal(waiting.code, 0, waiting.stderr); const queued = JSON.parse(waiting.stdout); assert.equal(queued.queued, true)
    const steered = await nativeCli(['agent', 'prompt', 'one', 'clarify cli', '--steer', '--json'])
    assert.equal(steered.code, 0, steered.stderr); assert.equal(JSON.parse(steered.stdout).turnId, active.turnId); assert.equal(JSON.parse(steered.stdout).waiting, false)
    const interrupted = await nativeCli(['agent', 'prompt', 'one', 'replace cli', '--interrupt', '--json'])
    assert.equal(interrupted.code, 0, interrupted.stderr); assert.notEqual(JSON.parse(interrupted.stdout).turnId, active.turnId); assert.equal(JSON.parse(interrupted.stdout).waiting, false)
    await done('one'); assert.equal((await row('one')).queuePaused, true)
    const invalid = await nativeCli(['agent', 'prompt', 'one', 'invalid mode', '--queue', '--steer'])
    assert.notEqual(invalid.code, 0)
    assert.ok(!journal().some(e => e.kind === 'message.user' && e.data.text === 'invalid mode'))
    await client.request('agent.queue.remove', { name: 'one', id: queued.id })
  })
  await check('an edit hold in one Codex session does not delay another session FIFO', async () => {
    await client.request('agent.prompt', { name: 'one', text: 'hold independent one' })
    await client.request('agent.prompt', { name: 'ask', text: 'hold independent ask' })
    const held = await queue('held independent')
    const other = await queue('independent FIFO', 'ask')
    await client.request('agent.queue.move', { name: 'one', id: held.id, hold: true })
    await client.request('agent.prompt', { name: 'ask', text: 'complete-steer', steer: true })
    await until(async () => !(await row('ask')).queue?.length && (await row('ask')).status === 'idle', 'sibling FIFO delayed by another hold')
    assert.equal((await row('one')).queue[0].id, held.id)
    assert.ok(journal().some(e => e.sessionId === 'ask' && e.kind === 'message.user' && e.data.queueItemId === other.id))
    await client.request('agent.stop', { name: 'one' }); await done('one')
    await client.request('agent.queue.remove', { name: 'one', id: held.id })
  })
  await check('interrupt timeout never dispatches replacement or kills an unrelated turn', async () => {
    await client.request('agent.prompt', { name: 'one', text: 'never-interrupt' })
    await client.request('agent.prompt', { name: 'ask', text: 'hold timeout sibling' })
    const waiting = await queue('after timed out interruption')
    const before = journal().filter(e => e.kind === 'message.user').length
    await assert.rejects(client.request('agent.prompt', { name: 'one', text: 'must never be sent after timeout', interrupt: true }, { timeoutMs: 15000 }), e => e.code === 'timeout')
    assert.equal(journal().filter(e => e.kind === 'message.user').length, before)
    assert.equal((await row('ask')).status, 'working')
    assert.equal((await row('one')).queuePaused, true)
    assert.equal((await row('one')).queue[0].id, waiting.id)
    await client.request('agent.stop', { name: 'ask' })
    await until(async () => (await client.request('daemon.status')).nativeRuntime.activeTurns === 1, 'sibling cleanup before retrying quarantined turn')
    await client.request('agent.stop', { name: 'one' })
    await done('one')
    await client.request('agent.queue.remove', { name: 'one', id: waiting.id })
  })
  await check('unknown native delivery remains actionable and cannot Resume automatically', async () => {
    await client.request('agent.prompt', { name: 'one', text: 'hold before lost ack' })
    const uncertain = await queue('lost-ack')
    await client.request('agent.stop', { name: 'one' }); await done('one')
    await assert.rejects(client.request('agent.queue.send', { name: 'one', id: uncertain.id }))
    await until(() => JSON.parse(readFileSync(join(home, 'sessions.json'))).sessions.find(r => r.name === 'one').queueDispatch?.id === uncertain.id, 'unknown marker not durable')
    assert.match((await row('one')).queue[0].text, /Delivery unknown/)
    await assert.rejects(client.request('agent.queue.resume', { name: 'one' }), e => e.code === 'send_unknown')
    await client.request('daemon.stop'); client.close(); client = null; assert.equal((await exited).code, 0)
    const rollback = createRegistry(paths)
    assert.equal(rollback.get('one').queueDispatch.id, uncertain.id, 'Node normalization lost rollback guard')
    launch(); await until(() => existsSync(paths.sock) && existsSync(paths.token), 'restart after unknown')
    client = await connectClient(paths, { timeoutMs: 3000 })
    await assert.rejects(client.request('agent.queue.resume', { name: 'one' }), e => e.code === 'send_unknown')
    await client.request('agent.queue.move', { name: 'one', id: uncertain.id, text: 'explicitly changed after unknown' })
    await client.request('agent.queue.resume', { name: 'one' })
    await until(async () => !(await row('one')).queue?.length && (await row('one')).status === 'idle', 'edited unknown item did not drain')
  })
  await check('scoped memory credentials cannot execute owner session commands', async () => {
    await client.request('memory.context.bind', { session: 'one', enabled: true })
    const issued = await client.request('memory.context.issue', { session: 'one' })
    const forbiddenCli = await nativeCli(['agent', 'prompt', 'one', 'forbidden cli', '--queue'], { PULT_MEMORY_KEY: issued.key })
    assert.notEqual(forbiddenCli.code, 0); assert.match(forbiddenCli.stderr, /forbidden/)
    assert.ok(!journal().some(e => e.kind === 'message.user' && e.data.text === 'forbidden cli'))
    const scoped = await rawClient(issued.key)
    try {
      assert.deepEqual(scoped.hello.capabilities.partialMethods, [])
      for (const [id, method, params] of [
        [2, 'agent.start', { kind: 'codex', name: 'forbidden', cwd: project }],
        [3, 'agent.prompt', { name: 'one', text: 'forbidden' }],
        [4, 'perm.resolve', { id: 'missing', decision: 'allow' }],
        [5, 'agent.question.answer', { name: 'one', questionId: 1, answers: ['C'] }],
      ]) {
        scoped.send({ id, method, params })
        assert.equal((await scoped.next()).error.code, 'forbidden')
      }
    } finally { scoped.close() }
  })
  await check('unknown Codex question delivery is preserved across restart and Node normalization', async () => {
    const name = 'question-unknown'
    await client.request('agent.start', { name, kind: 'codex', cwd: project, approval: 'ask' })
    await client.request('agent.prompt', { name, text: 'ask-active' })
    let question
    await until(() => {
      question = journal().find(e => e.sessionId === name && e.data?.questions)
      return !!question
    }, 'question did not reach the journal')
    const answer = { name, questionId: question.id, answers: ['Unknown'] }
    await assert.rejects(client.request('agent.question.answer', answer), e => e.code === 'send_unknown')
    assert.ok(!journal().some(e => e.kind === 'message.user' && e.data?.questionId === question.id))
    await client.request('daemon.stop')
    client.close(); client = null
    assert.equal((await exited).code, 0)
    assert.equal(createRegistry(paths).get(name).lastQuestionDispatchId, question.id)
    launch(); await until(() => existsSync(paths.sock) && existsSync(paths.token), 'restart after answer uncertainty')
    client = await connectClient(paths, { timeoutMs: 3000 })
    await assert.rejects(client.request('agent.question.answer', answer), e => e.code === 'invalid_params')
  })
  await check('same-socket stop cancels preparation before any user receipt or model', async () => {
    // A fresh owner has no cached network probe result.
    await client.request('daemon.stop'); client.close(); client = null
    assert.equal((await exited).code, 0)
    writeFileSync(join(native, 'block-probe'), '')
    launch()
    await until(() => existsSync(paths.sock) && existsSync(paths.token), 'daemon restart deadline')
    const raw = await rawClient()
    try {
      raw.send({ type: 'request', id: 2, method: 'agent.prompt', params: { name: 'race', text: 'hello race' } })
      await until(() => existsSync(join(native, 'probe-entered')), 'probe did not start')
      raw.send({ type: 'request', id: 3, method: 'agent.stop', params: { name: 'race' } })
      const frames = await Promise.race([Promise.all([raw.next(), raw.next()]), pause(3000).then(() => { throw Error('stop blocked behind prompt on the same socket') })])
      const stop = frames.find(frame => frame.id === 3), prompt = frames.find(frame => frame.id === 2)
      assert.equal(stop.result.stopped, true)
      assert.equal(prompt.error.code, 'cancelled')
      assert.equal(journal().filter(row => row.sessionId === 'race' && row.kind === 'message.user').length, 0)
    } finally { writeFileSync(join(native, 'release-probe'), ''); raw.close() }
    client = await connectClient(paths, { timeoutMs: 3000 })
    assert.equal((await client.request('daemon.status')).nativeRuntime.hosts, 0)
  })
  await check('Node schedules recover and Rust handles manual and timed agent starts', async () => {
    const list = async () => (await client.request('schedule.list')).schedules
    const [existing] = await list()
    assert.equal(existing.title, scheduleOptions.title)
    assert.equal(existing.nextAt, null)
    assert.deepEqual(existing.runs.map(run => run.status), ['missed', 'interrupted'])
    assert.ok(!('folder' in existing) && !('consentRev' in existing))
    await client.request('schedule.enable', { id: existing.id, enabled: false })
    await client.request('schedule.run', { id: existing.id })
    const [after] = await list()
    const manual = after.runs[0]
    assert.equal(manual.status, 'started', manual.error)
    assert.equal(manual.manual, true)
    assert.equal(after.enabled, false)
    assert.match(manual.session, /^chat-/)
    await until(() => journal().some(row => row.sessionId === manual.session && row.kind === 'message.user' && row.data.text === 'from schedule'), 'scheduled manual turn did not reach provider acceptance')
    assert.equal(nodeSchedule().list()[0].runs[0].session, manual.session)

    await client.request('schedule.put', { ...scheduleOptions, title: 'Timed Rust fixture', prompt: 'from timer', timing: { kind: 'once', at: Date.now() + 1500 } })
    const created = (await list()).find(task => task.title === 'Timed Rust fixture')
    let timed
    await until(async () => {
      timed = (await list()).find(task => task.id === created.id).runs[0]
      return timed && timed.status !== 'starting'
    }, 'timer did not start a session')
    assert.equal(timed.status, 'started', timed.error)
    assert.equal(timed.manual, false)
    assert.notEqual(timed.session, manual.session)
    await until(() => journal().some(row => row.sessionId === timed.session && row.kind === 'message.user' && row.data.text === 'from timer'), 'timed turn did not reach provider acceptance')
    await client.request('schedule.remove', { id: created.id })
    assert.deepEqual(nodeSchedule().list().map(task => task.id), [existing.id])

    const changed = join(temp, 'changed-folder')
    mkdirSync(changed)
    await client.request('schedule.put', { ...scheduleOptions, title: 'Folder identity fixture', cwd: changed })
    const obsolete = (await list()).find(task => task.title === 'Folder identity fixture')
    renameSync(changed, changed + '-previous')
    mkdirSync(changed)
    const sessions = (await client.request('agent.list')).sessions.length
    await client.request('schedule.run', { id: obsolete.id })
    const refused = (await list()).find(task => task.id === obsolete.id).runs[0]
    assert.equal(refused.status, 'failed')
    assert.match(refused.error, /folder/)
    assert.equal(refused.session, undefined)
    assert.equal((await client.request('agent.list')).sessions.length, sessions)
  })
} finally {
  if (client) { try { await client.request('daemon.stop', {}, { timeoutMs: 3000 }) } catch {} client.close() }
  if (child.exitCode === null) { child.kill('SIGTERM'); await Promise.race([exited, pause(5000)]); if (child.exitCode === null) child.kill('SIGKILL') }
  rmSync(temp, { recursive: true, force: true })
}
console.log(`session runtime interop passed ${checks}`)
