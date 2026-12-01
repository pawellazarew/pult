import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { connectClient } from '../../dist/cli/client.js'
import { createDraftStore } from '../../dist/core/drafts.js'
import { createFolderStore } from '../../dist/core/folders.js'
import { createStartJournal } from '../../dist/core/startJournal.js'
import { defaultConfig } from '../../dist/core/config.js'
import { createLogger } from '../../dist/core/log.js'
import { layout } from '../../dist/core/paths.js'
import { startTestDaemon } from '../../dist-test/helpers.js'
import { readCompleteJsonl } from './support/complete-jsonl.mjs'

const root = fileURLToPath(new URL('../..', import.meta.url))
const scratch = realpathSync(mkdtempSync('/tmp/r3-compose-'))
const home = join(scratch, 'home'), project = join(scratch, 'project')
const account = join(scratch, 'account'), native = join(account, 'native'), bin = join(scratch, 'bin')
for (const dir of [home, project, account, native, bin]) mkdirSync(dir, { mode: 0o700 })
const codex = join(bin, 'codex')
copyFileSync(join(root, 'rust/tests/fixtures/codex_daemon.py'), codex)
chmodSync(codex, 0o700)
copyFileSync(join(root, 'rust/tests/fixtures/codex_worker.py'), join(bin, 'codex_worker.py'))
writeFileSync(join(home, '.rust-core-scratch'), 'pult-rust-scratch-v1\n', { mode: 0o600 })
writeFileSync(join(home, 'config.json'), JSON.stringify({ network: { codex: { mode: 'off' }, guard: { mode: 'allow', countries: ['FI'] } } }), { mode: 0o600 })
const paths = layout(home)
const env = { ...process.env, HOME: account, PULT_TEST: '1', PULT_CODEX_BIN: codex, PULT_CURL_BIN: join(root, 'rust/tests/fixtures/curl_loc_fi.sh') }
for (const key of ['PULT_MEMORY_KEY', 'PULT_HOLDER_BIN']) delete env[key]
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const code = wanted => err => err.code === wanted
let child, exited, client, nodeDaemon, logger
async function startRust() {
  let stderr = ''
  child = spawn(process.argv[2], ['--home', home, 'daemon', 'serve'], { env, stdio: ['ignore', 'ignore', 'pipe'] })
  child.stderr.on('data', data => { stderr = (stderr + data.toString()).slice(-4000) })
  exited = new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', resolve)
  })
  const deadline = Date.now() + 5000
  while (!existsSync(paths.sock) || !existsSync(paths.token)) {
    assert.equal(child.exitCode, null, stderr)
    assert.ok(Date.now() < deadline, 'daemon startup deadline')
    await wait(10)
  }
  client = await connectClient(paths, { client: 'shell', timeoutMs: 12000 })
}
async function stopRust() {
  await client.request('daemon.stop')
  client.close()
  client = null
  assert.equal(await exited, 0)
}
const frames = () => readCompleteJsonl(join(native, 'messages.jsonl'))
const firstSent = text => frames().filter(frame => frame.method === 'turn/start' && frame.params.input.some(item => item.text === text))
const userEvents = name => readCompleteJsonl(join(home, 'events/journal.jsonl')).filter(e => e.sessionId === name && e.kind === 'message.user')
const journal = createStartJournal(join(home, 'start'))
const draftStore = createDraftStore(paths.drafts)
const recalled = () => createFolderStore(paths.folders).recall(project)
const owner = 'first-window'
const base = { kind: 'codex', cwd: project, approval: 'read-only', origin: 'user' }

try {
  const requestId = randomUUID()
  // Previously saved by Node. The in-memory owner heartbeat dies with each daemon.
  const seeded = draftStore.put(requestId, { text: 'first prompt' }, 0, owner)
  await startRust()
  const restored = await client.request('draft.get', { id: requestId })
  assert.equal(restored.draft.ownerAlive, false)
  assert.equal(restored.draft.rev, seeded.rev)
  assert.equal((await client.request('draft.touch', { ids: [requestId], owner })).touched, 1)
  await assert.rejects(client.request('draft.put', { id: requestId, data: {}, baseRev: 1, owner: 'other' }), code('draft_owned'))
  const update = await client.request('draft.put', { id: requestId, data: { text: 'first prompt', newer: true }, baseRev: 1, owner })
  assert.equal(update.draft.rev, 2)
  assert.equal(draftStore.get(requestId).data.newer, true)
  const list = await client.request('draft.list', { offset: 0, limit: 1 })
  assert.equal(list.drafts[0].bytes, Buffer.byteLength(JSON.stringify(update.draft.data)))
  assert.equal(list.drafts[0].data, undefined)

  const folder = (await client.request('agent.preflight', { cwd: project })).folder
  const stamp = { key: folder.key, dev: folder.dev, ino: folder.ino }
  const compose = {
    ...base, requestId, folder: stamp, prompt: 'first prompt', rememberAccess: true, approvalOrigin: 'explicit',
    draft: { id: requestId, rev: 2, owner },
  }
  await assert.rejects(client.request('agent.start', { ...compose, draft: { ...compose.draft, rev: 1 } }), code('draft_conflict'))
  await assert.rejects(client.request('agent.start', { ...compose, draft: { ...compose.draft, owner: 'other' } }), code('draft_owned'))
  await assert.rejects(client.request('agent.start', { ...compose, origin: 'link', approval: 'full', approvalOrigin: undefined, confirm: true }), code('link_full_refused'))
  assert.equal(journal.get(requestId), null)

  writeFileSync(join(native, 'block-probe'), '')
  const pending = client.request('agent.start', compose)
  const deadline = Date.now() + 5000
  while (!existsSync(join(native, 'probe-entered'))) {
    assert.ok(Date.now() < deadline, 'native preflight did not reach test barrier')
    await wait(10)
  }
  try {
    assert.equal(journal.get(requestId).error.code, 'send_unknown')
    assert.ok(!existsSync(join(native, 'messages.jsonl')))
    assert.equal(recalled().access, undefined)
    await assert.rejects(client.request('draft.claim', { id: requestId, owner: 'other' }), code('draft_starting'))
    await assert.rejects(client.request('draft.remove', { id: requestId, owner }), code('draft_starting'))
    await assert.rejects(client.request('agent.start', compose), code('draft_starting'))
  } finally { writeFileSync(join(native, 'release-probe'), '') }
  const sent = await pending
  assert.equal(sent.phase, 'running')
  assert.equal(sent.promptSent, true)
  assert.equal(journal.get(requestId).phase, 'running')
  assert.equal(draftStore.get(requestId), null)
  assert.equal(recalled().access, 'read-only')
  await assert.rejects(client.request('draft.put', { id: requestId, baseRev: 0, owner, data: { text: 'late save' } }), code('draft_conflict'))
  const retry = await client.request('agent.start', { ...compose, prompt: 'different text' })
  assert.deepEqual([retry.name, retry.promptSent, retry.duplicate, retry.promptDiffers], [sent.name, true, true, true])
  assert.equal(firstSent('first prompt').length, 1)
  assert.equal(userEvents(sent.name).length, 1)

  const attachmentId = randomUUID()
  const attachClaim = {
    ...base, approval: 'workspace', requestId: attachmentId, rememberAccess: true, approvalOrigin: 'explicit',
    draft: { id: attachmentId, rev: 1, owner },
  }
  await client.request('draft.put', { id: attachmentId, baseRev: 0, data: { text: '' }, owner })
  const reservation = await client.request('agent.start', { ...attachClaim, reserveOnly: true })
  assert.equal(reservation.phase, 'name-reserved')
  assert.equal(recalled().access, 'read-only')
  assert.equal(reservation.requestId, attachmentId)
  assert.equal(draftStore.get(attachmentId).rev, 1)
  assert.equal((await client.request('agent.list')).sessions.some(row => row.name === reservation.name), false)
  await assert.rejects(client.request('agent.start', { ...base, name: reservation.name }), code('already_exists'))

  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0f8AAAAASUVORK5CYII=', 'base64')
  const storedPath = session => {
    const dir = join(home, 'attachments', session, '2026-11-30')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const path = join(dir, 'fixture.png')
    writeFileSync(path, png, { mode: 0o600 })
    return path
  }
  const attachment = { path: storedPath(reservation.name), name: 'fixture.png', bytes: png.length, mime: 'image/png', kind: 'file' }
  const attached = { ...attachClaim, attachments: [attachment] }
  const badPath = { ...attachment, path: storedPath('another-owner') }
  await assert.rejects(client.request('agent.start', { ...attached, attachments: [badPath] }), code('invalid_params'))
  assert.equal((await client.request('agent.startStatus', { requestId: attachmentId })).phase, 'name-reserved')
  assert.equal(recalled().access, 'read-only')

  await stopRust()
  await startRust()
  assert.deepEqual(await client.request('agent.start', { ...attachClaim, reserveOnly: true }), reservation)
  assert.equal((await client.request('draft.get', { id: attachmentId })).draft.ownerAlive, false)
  const sentAttachment = await client.request('agent.start', attached)
  assert.equal(sentAttachment.name, reservation.name)
  assert.equal(sentAttachment.promptSent, true)
  assert.equal(recalled().access, 'workspace')
  assert.equal(draftStore.get(attachmentId), null)
  const nativeImage = frames().filter(frame => frame.method === 'turn/start'
    && frame.params.input.some(item => item.type === 'localImage' && item.path === attachment.path))
  assert.equal(nativeImage.length, 1)
  const events = userEvents(reservation.name)
  assert.equal(events.length, 1)
  assert.equal(events[0].data.text, '')
  assert.deepEqual(events[0].data.attachments, [attachment])
  const same = await client.request('agent.start', attached)
  assert.equal(same.duplicate, true)
  assert.equal(same.promptDiffers, undefined)
  const changed = await client.request('agent.start', { ...attached, attachments: [{ ...attachment, name: 'changed.png' }] })
  assert.equal(changed.duplicate, true)
  assert.equal(changed.promptDiffers, true)

  const discardedId = randomUUID()
  await client.request('draft.put', { id: discardedId, baseRev: 0, data: { text: '' }, owner })
  const discarded = await client.request('agent.start', { ...base, requestId: discardedId, draft: { id: discardedId, rev: 1, owner }, reserveOnly: true })
  assert.equal((await client.request('draft.remove', { id: discardedId, owner })).removed, true)
  assert.equal(journal.get(discardedId), null)
  assert.equal((await client.request('agent.start', { ...base, name: discarded.name })).name, discarded.name)

  const unknownId = randomUUID()
  const unknown = {
    ...base, approval: 'ask', requestId: unknownId, prompt: 'lost-ack', rememberAccess: true, approvalOrigin: 'explicit',
    draft: { id: unknownId, rev: 1, owner },
  }
  await client.request('draft.put', { id: unknownId, baseRev: 0, data: { text: unknown.prompt }, owner })
  const withheld = await client.request('agent.start', unknown)
  assert.equal(withheld.promptError.code, 'send_unknown')
  assert.equal(withheld.promptSent, false)
  assert.equal(firstSent(unknown.prompt).length, 1)
  assert.equal(draftStore.get(unknownId).rev, 1)
  assert.equal(recalled().access, 'workspace')
  await stopRust()
  await startRust()
  const duplicate = await client.request('agent.start', compose)
  assert.equal(recalled().access, 'workspace', 'known duplicate did not reapply its old preference')
  const cli = await connectClient(paths, { client: 'cli', timeoutMs: 12000 })
  try {
    const accepted = await cli.request('agent.start', {
      ...base, approval: 'read-only', requestId: randomUUID(), prompt: 'CLI does not remember folder access',
      rememberAccess: true, approvalOrigin: 'explicit',
    })
    assert.equal(accepted.promptSent, true)
    assert.equal(recalled().access, 'workspace')
  } finally { cli.close() }
  assert.equal(duplicate.name, sent.name)
  assert.equal(duplicate.duplicate, true)
  const recovered = await client.request('agent.start', unknown)
  assert.equal(recovered.name, withheld.name)
  assert.equal(recovered.promptError.code, 'send_unknown')
  assert.equal(firstSent(unknown.prompt).length, 1)

  // An intent persisted before the first journal event must still block
  // rollback. Node's old replay logic would wrongly send in this case.
  const beforeDispatchId = randomUUID()
  const beforeDispatch = { ...base, requestId: beforeDispatchId, prompt: 'rolled-back', draft: { id: beforeDispatchId, rev: 1, owner } }
  const cold = await client.request('agent.start', { ...base, requestId: beforeDispatchId })
  await client.request('draft.put', { id: beforeDispatchId, baseRev: 0, data: { text: beforeDispatch.prompt }, owner })
  const receipt = journal.get(beforeDispatchId)
  journal.put({
    ...receipt, phase: 'prompt-accepted', promptHash: createHash('sha256').update(beforeDispatch.prompt).digest('hex'),
    promptFrom: (await client.request('daemon.status')).lastEventId,
    error: { code: 'send_unknown', message: 'Unknown first message delivery' },
  })
  await stopRust()
  const expiredAt = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000)
  utimesSync(join(home, 'start', beforeDispatchId + '.json'), expiredAt, expiredAt)
  logger = createLogger(paths.logFile)
  nodeDaemon = await startTestDaemon({ paths, config: defaultConfig(), logger, remove() {} })
  client = await connectClient(paths, { client: 'shell', timeoutMs: 6000 })
  const reorder = { kind: attachment.kind, mime: attachment.mime, bytes: attachment.bytes, name: attachment.name, path: attachment.path }
  const alreadySent = await client.request('agent.start', { ...attached, attachments: [reorder] })
  assert.equal(alreadySent.name, reservation.name)
  assert.equal(alreadySent.duplicate, true)
  assert.equal(alreadySent.promptDiffers, undefined)
  const rolledBack = await client.request('agent.start', beforeDispatch)
  assert.equal(rolledBack.name, cold.name)
  assert.equal(rolledBack.promptError.code, 'send_unknown')
  assert.equal(rolledBack.promptSent, false)
  assert.equal(userEvents(cold.name).length, 0)
  assert.equal(draftStore.get(beforeDispatchId).rev, 1)
  assert.equal(journal.get(beforeDispatchId).phase, 'prompt-accepted')
  console.log('draft compose interoperates with Node storage, exact claim, restart and rollback')
} finally {
  client?.close()
  if (nodeDaemon) await nodeDaemon.stop('compose interoperability complete')
  logger?.close()
  if (child?.exitCode === null) {
    child.kill('SIGTERM')
    await exited
  }
  rmSync(scratch, { recursive: true, force: true })
}
