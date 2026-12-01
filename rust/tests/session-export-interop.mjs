import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

process.env.TZ = 'UTC'
const { connectClient } = await import('../../dist/cli/client.js')
const { layout } = await import('../../dist/core/paths.js')
const { EXPORT_KINDS, sessionMarkdown, slimEvent } = await import('../../dist/core/exportMd.js')
const { readSessionAsync } = await import('../../dist/core/search.js')
const scratch = realpathSync(mkdtempSync('/tmp/r3-export-'))
chmodSync(scratch, 0o700)
const home = join(scratch, 'home'), project = join(scratch, 'project'), outside = join(scratch, 'outside')
for (const dir of [home, project, outside]) mkdirSync(dir, { mode: 0o700 })
writeFileSync(join(home, '.rust-core-scratch'), 'pult-rust-scratch-v1\n', { mode: 0o600 })
const env = { ...process.env, TZ: 'UTC', PULT_TEST: '1' }
for (const key of ['PULT_MEMORY_KEY', 'PULT_ASK_KEY', 'PULT_MEMORY_TURN_KEY', 'PULT_RUNTIME_KEY', 'PULT_CODEX_MEMORY_KEY']) delete env[key]
const daemon = spawn(resolve(process.argv[2]), ['--home', home, 'daemon', 'serve'], { env, stdio: ['ignore', 'ignore', 'pipe'] })
let client, stderr = ''
daemon.stderr.on('data', data => { stderr = (stderr + data.toString()).slice(-4000) })
const exited = new Promise((resolve, reject) => {
  daemon.once('error', reject)
  daemon.once('exit', (code) => resolve(code))
})
const paths = layout(home)
const pause = delay => new Promise(resolve => setTimeout(resolve, delay))
try {
  for (let retry = 0; !(existsSync(paths.sock) && existsSync(paths.token)); retry++) {
    assert.ok(retry < 400 && daemon.exitCode === null, `scratch daemon did not start: ${stderr}`)
    await pause(10)
  }
  client = await connectClient(paths, { timeoutMs: 10000 })
  const name = 'export-check'
  await client.request('agent.start', { name, kind: 'codex', cwd: project, title: 'Документ 🌊', model: 'fixture', effort: 'low' })
  const emit = (kind, data, parentId, count) => client.request('events.emit', {
    sessionId: name, provider: 'codex', kind, data, ...(parentId ? { parentId } : {}), ...(count ? { count } : {})
  })
  await emit('message.done', { text: 'deleted history must not appear' })
  await emit('session.ended', { reason: 'rm' })
  await emit('message.user', { text: 'Line one\n\nSecond line' })
  await emit('tool.called', { name: 'read', toolUseId: 'tool', input: { command: ['rg', 'literal `text`'], path: 'special' } })
  await emit('tool.finished', { toolUseId: 'tool', exitCode: 2, isError: true, output: 'private tool output' })
  await emit('agent.spawned', { toolUseId: 'child', subagentType: 'reader', description: 'Check\nfiles' })
  await emit('agent.spawned', { toolUseId: 'grandchild', subagentType: 'reader' }, 'child')
  await emit('message.done', { text: 'Nested summary' }, 'grandchild')
  await emit('message.done', { text: 'Child summary' }, 'child')
  await emit('agent.finished', { toolUseId: 'child' })
  await emit('agent.finished', { toolUseId: 'grandchild', isError: true }, 'child')
  await emit('status.changed', { status: 'failed', reason: 'net_blocked' })
  await emit('net.blocked', { reason: 'Country rule', loc: 'FI', turnId: 'turn-test' })
  await emit('turn.stalled', { silentForMs: 130000, turnId: 'turn-test' })
  await emit('permission.resolved', { decision: 'allow', toolName: 'read' })
  await emit('message.delta', { text: 'not final' })
  await emit('message.done', { text: 'Полный текст 🚀'.repeat(25000) }, undefined, 7)

  const [first, second] = await Promise.all(['agent.export', 'agent.export'].map(method => client.request(method, { name })))
  assert.notEqual(first.path, second.path)
  const record = JSON.parse(readFileSync(join(home, 'sessions.json'), 'utf8')).sessions.find(row => row.name === name)
  const { events } = await readSessionAsync(paths.events, name, { kinds: EXPORT_KINDS, map: slimEvent })
  assert.ok(events.length > 10)
  for (const result of [first, second]) {
    const file = readFileSync(result.path, 'utf8')
    assert.equal(Buffer.byteLength(file), result.bytes)
    assert.ok(result.bytes > 1024 * 1024)
    assert.equal(statSync(result.path).mode & 0o777, 0o600)
    assert.equal(statSync(dirname(result.path)).mode & 0o777, 0o700)
    assert.match(result.path, /exports\/export-check-\d{8}-\d{6}(?:-\d+)?\.md$/)
    const stamp = /^- Выгружено: (\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)$/m.exec(file)
    assert.ok(stamp)
    const time = new Date(`${stamp[1]}T${stamp[2]}Z`)
    assert.equal(file, sessionMarkdown(record, events, time))
    assert.ok(!file.includes('deleted history must not appear'))
    assert.ok(!file.includes('private tool output'))
    assert.ok(!file.includes('not final'))
  }
  await assert.rejects(client.request('agent.export', { name: 'missing' }), error => error.code === 'not_found')

  writeFileSync(join(outside, 'marker'), 'outside stays unchanged')
  renameSync(join(home, 'exports'), join(home, 'exports-owned'))
  symlinkSync(outside, join(home, 'exports'), 'dir')
  await assert.rejects(client.request('agent.export', { name }), error => error.code === 'storage_unavailable')
  assert.equal(readFileSync(join(outside, 'marker'), 'utf8'), 'outside stays unchanged')
  await client.request('daemon.stop')
  client.close()
  client = undefined
  assert.equal(await exited, 0, stderr)
  console.log('session export byte-matches Node, preserves long history and rejects symlinks')
} finally {
  client?.close()
  if (daemon.exitCode === null) daemon.kill('SIGTERM')
  await Promise.race([exited, pause(5000)])
  if (daemon.exitCode === null) {
    daemon.kill('SIGKILL')
    await exited
  }
  rmSync(scratch, { recursive: true })
}
