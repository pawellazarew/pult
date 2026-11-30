import assert from 'node:assert/strict'
import { after, it } from 'node:test'
import { launch, waitFor } from './harness.js'
import type { Harness } from './harness.js'

let h: Harness
after(async () => { await h?.close() })

it('Файлы и Превью открываются и закрываются независимо в каждой сессии', async () => {
  h = await launch({ name: 'session-panels' })
  assert.ok(await waitFor(async () => await h.win.getAttribute('.app', 'data-conn') === 'up', 20_000))
  const c = await h.client()
  const cwd = h.workDir('project')
  for (const name of ['panel-a', 'panel-b']) {
    await c.request('agent.start', { name, kind: 'claude', cwd })
  }
  const select = (name: string) => h.win.locator(`[data-testid="agent-row"][data-agent="${name}"]`).click()
  const files = h.win.getByTestId('file-workspace')
  const runtime = h.win.getByTestId('runtime-panel')
  await select('panel-a')
  await h.win.getByTestId('toggle-files').click()
  await files.waitFor()

  await select('panel-b')
  assert.equal(await files.isVisible(), false, 'Файлы первой сессии закрыты во второй')
  await h.win.getByTestId('toggle-runtime').click()
  await runtime.waitFor()

  await select('panel-a')
  assert.equal(await files.isVisible(), true)
  assert.equal(await runtime.isVisible(), false)
  const inbox = h.win.getByTestId('toggle-inbox')
  await inbox.click()
  await files.waitFor({ state: 'hidden' })
  await inbox.click()
  await files.waitFor()

  const schedules = h.win.getByTestId('toggle-schedule')
  await schedules.click()
  await files.waitFor({ state: 'hidden' })
  await schedules.click()
  await files.waitFor()

  await h.win.keyboard.press('Escape')
  await files.waitFor({ state: 'hidden' })

  await select('panel-b')
  assert.equal(await runtime.isVisible(), true)
  await select('panel-a')
  assert.equal(await files.isVisible(), false)
  assert.equal(await runtime.isVisible(), false)
})
