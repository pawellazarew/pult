import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { connectClient } from '../dist/cli/client.js'
import type { TaskSchedule } from '../dist/core/taskSchedule.js'
import { startTestDaemon, tempHome, workIn } from './helpers.js'
import { createScheduleService, nextOccurrence } from '../dist/schedules/service.js'

const start = new Date(2026, 10, 30, 8).getTime() // Monday
const MINUTE = 60_000
const task = { title: 'Report', prompt: 'Summarize', cwd: '/project', provider: 'codex', approval: 'ask' }

test('recurrence advances by the local calendar and selects only the requested weekdays', () => {
  assert.equal(nextOccurrence({ kind: 'daily', time: '07:30' }, start), new Date(2026, 11, 1, 7, 30).getTime())
  assert.equal(nextOccurrence({ kind: 'weekly', time: '09:00', days: [1] }, new Date(2026, 10, 30, 9).getTime()), new Date(2026, 11, 7, 9).getTime())
})

test('scheduler persists claims, records missed runs, and never replays a claim after restart', async t => {
  const home = mkdtempSync(join(tmpdir(), 'pult-schedules-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  let now = start
  const launches = new Map<string, string>()
  let finish: () => void = () => {}
  const open = () => createScheduleService({
    file: join(home, 'schedules.json'), now: () => now,
    authorize: () => ({ folder: { path: '/project', dev: '1', ino: '1' } }),
    async launch(_, id) {
      const session = 'report-' + (launches.size + 1)
      launches.set(id, session)
      await new Promise<void>(resolve => { finish = resolve })
      return { session }
    },
    sessionFor: id => launches.get(id),
    onError: assert.fail,
  })
  const first = open()
  first.put({ ...task, timing: { kind: 'once', at: start + MINUTE } })
  first.put({ ...task, title: 'Expired', timing: { kind: 'once', at: start + 2 * MINUTE } })
  now = start + MINUTE
  first.tick()
  first.tick()
  assert.equal(launches.size, 1)
  assert.equal(first.list()[0]?.runs[0]?.status, 'starting')
  first.close()
  finish()
  now = start + 10 * MINUTE
  const recovered = open()
  recovered.recover()
  recovered.tick(false)
  const [interrupted, missed] = recovered.list()
  assert.equal(interrupted?.runs[0]?.status, 'interrupted')
  assert.equal(interrupted?.runs[0]?.session, 'report-1')
  assert.equal(missed?.runs[0]?.status, 'missed')
  assert.equal(launches.size, 1)
  const manual = recovered.run(missed!.id)
  finish()
  await manual
  assert.equal(recovered.list()[1]?.runs[0]?.manual, true)
  assert.equal(recovered.list()[1]?.runs[0]?.session, 'report-2')
})

test('pausing advances past paused occurrences and invalid or unauthorized edits preserve the saved task', t => {
  const home = mkdtempSync(join(tmpdir(), 'pult-schedules-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  let now = start
  const service = createScheduleService({
    file: join(home, 'schedules.json'), now: () => now,
    authorize(input) {
      assert.equal(input.approval, 'ask')
      return { folder: { path: '/project', dev: '1', ino: '1' } }
    },
    launch: async () => { throw new Error('unexpected launch') },
    sessionFor: () => undefined,
    onError: assert.fail,
  })
  const timing = { kind: 'daily', time: '08:01' }
  service.put({ ...task, timing })
  const [saved] = service.list()
  const id = saved!.id
  assert.throws(() => service.put({ id, ...task, timing: { kind: 'weekly', time: '08:01', days: [] } }))
  assert.throws(() => service.put({ id, ...task, approval: 'full', timing }))
  assert.deepEqual(service.list(), [saved])
  service.enable(id, false)
  now = start + 2 * MINUTE
  service.tick()
  service.enable(id, true)
  assert.equal(service.list()[0]?.nextAt, new Date(2026, 11, 1, 8, 1).getTime())
  assert.deepEqual(service.list()[0]?.runs, [])
})

test('a changed folder or revoked consent fails a scheduled run before a chat is created', async () => {
  const home = tempHome()
  const daemon = await startTestDaemon(home)
  const client = await connectClient(home.paths, { client: 'shell' })
  try {
    const cwd = workIn(home)
    const timing = { kind: 'daily', time: '09:00' }
    const list = async () => (await client.request('schedule.list') as { schedules: TaskSchedule[] }).schedules
    const input = { ...task, cwd, timing }
    await assert.rejects(client.request('schedule.put', { ...input, approval: 'full', confirm: true, grant: 'cli-once' }), { code: 'consent_required' })
    const { consent } = await client.request('access.grantFull', {
      confirm: true, version: 1, providers: ['claude', 'codex', 'zcode'],
    }) as { consent: { rev: number } }
    await client.request('schedule.put', { ...input, approval: 'full', confirm: true, consentRev: consent.rev })
    const [full] = await list()
    await client.request('access.revokeFull')
    await client.request('schedule.run', { id: full!.id })
    assert.equal((await list())[0]?.runs[0]?.status, 'failed')
    assert.match((await list())[0]?.runs[0]?.error ?? '', /согласие.*изменилось/)

    await client.request('schedule.put', input)
    const [, normal] = await list()
    renameSync(cwd, cwd + '-was')
    mkdirSync(cwd)
    await client.request('schedule.run', { id: normal!.id })
    assert.equal((await list())[1]?.runs[0]?.status, 'failed')
    assert.match((await list())[1]?.runs[0]?.error ?? '', /Папка задачи изменилась/)
    assert.deepEqual((await client.request('agent.list') as { sessions: unknown[] }).sessions, [])
  } finally {
    client.close()
    await daemon.stop('end schedule test')
    home.remove()
  }
})
