import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { TaskSchedule } from '../../../src/core/taskSchedule.js'
import { launch, waitFor } from './harness.js'

test('creates a schedule in the window and the daemon runs a task with the window closed', async t => {
  const h = await launch({ name: 'task-schedules' })
  t.after(() => h.close())
  const { win } = h
  assert.ok(await waitFor(async () => await win.getAttribute('.app', 'data-conn') === 'up', 20_000))
  const c = await h.client()
  const cwd = h.workDir('scheduled-report')
  await h.stubPickFolder(cwd)
  await win.getByTestId('toggle-schedule').click()
  await win.getByRole('button', { name: 'Запланировать задачу' }).click()
  const form = win.locator('.schedule-form')
  await form.getByLabel('Название').fill('Утренний отчёт')
  await form.getByLabel('Задача', { exact: true }).fill('Summarize the project')
  await form.getByRole('button', { name: 'Выбрать папку' }).click()
  await form.getByLabel('Повтор').selectOption('weekly')
  await form.getByRole('button', { name: 'Сохранить' }).click()
  const first = win.locator('.schedule-card').filter({ hasText: 'Утренний отчёт' })
  await first.getByRole('button', { name: 'Приостановить' }).click()
  await first.getByText('На паузе').waitFor()
  await first.getByRole('button', { name: 'Запустить сейчас' }).click()
  await first.getByText('История запусков').click()
  await first.getByRole('button', { name: 'Открыть чат' }).waitFor()
  await h.screen('task-schedules')
  await first.getByRole('button', { name: 'Открыть чат' }).click()
  await win.getByText('Summarize the project', { exact: true }).first().waitFor()

  const prompt = 'Scheduled with the window closed'
  await h.reopen(async () => {
    await c.request('schedule.put', {
      title: 'Фоновый запуск', cwd, prompt, provider: 'codex', approval: 'ask',
      timing: { kind: 'once', at: Date.now() + 1_000 },
    })
    assert.ok(await waitFor(async () => {
      const reply = await c.request('schedule.list') as { schedules: TaskSchedule[] }
      const run = reply.schedules.find(task => task.prompt === prompt)?.runs[0]
      if (run?.status !== 'started' || !run.session) return false
      const result = await c.request('events.tail', { sessionId: run.session, since: 0 }) as {
        events: Array<{ kind: string; data: { text?: string } }>
      }
      return result.events.filter(e => e.kind === 'message.user' && e.data.text === prompt).length === 1
    }, 15_000), 'the background daemon should send exactly one prompt')
  })
})
