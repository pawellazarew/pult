import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { it } from 'node:test'
import { launch, REPO, waitFor } from './harness.js'

it('чат редактора показывает предложение на графе, отклоняет или применяет его и сохраняет по команде', async () => {
  const block = (id: string, label: string, kind: string, x: number) =>
    ({ id, label, kind, x, y: 80, inputType: 'any', outputType: 'any', config: {} })
  const original = {
    id: 'editor-chat', name: 'Проверка чата',
    nodes: [block('start', 'Начало', 'start', 30), block('pass', 'Пропустить', 'pass', 240)],
    edges: [{ id: 'step', from: 'start', to: 'pass', on: 'success' }],
  }
  const proposed = {
    ...original,
    nodes: [block('start', 'Запрос получен', 'start', 30), block('end', 'Готово', 'end', 240)],
    edges: [{ id: 'finish', from: 'start', to: 'end', on: 'success' }],
  }
  const reply = 'Переименовал начало и заменил пропуск на завершение.'
  const output = JSON.stringify({ reply, graph: proposed })
  const home = mkdtempSync(path.join(tmpdir(), 'pe-'))
  const fixture = path.join(home, 'editor-reply')
  const log = path.join(home, 'codex-rpc.jsonl')
  const turn = readFileSync(path.join(REPO, 'test/fixtures/codex/01-simple-turn.jsonl'), 'utf8')
    .trim().split('\n').map(line => {
      const msg = JSON.parse(line)
      if (msg.method === 'item/agentMessage/delta') msg.params.delta = output
      if (msg.method === 'item/completed' && msg.params.item.type === 'agentMessage') msg.params.item.text = output
      return JSON.stringify(msg)
    })
  writeFileSync(fixture + '.jsonl', turn.join('\n') + '\n')
  // Leave the last turn in flight until the test switches to another draft.
  const slowFixture = path.join(home, 'delayed-editor-reply')
  writeFileSync(slowFixture + '.jsonl', turn.join('\n') + '\n')
  writeFileSync(slowFixture + '.timing.json', JSON.stringify(turn.map((_, i) => i === 0 ? 0 : 2500)))
  writeFileSync(path.join(home, '.pult-fake-codex.json'), JSON.stringify({
    scenario: 'editor', scenarios: { editor: [fixture], 'late-proposal': [slowFixture] }, logOut: log, speed: 1,
  }))

  const h = await launch({ name: 'workflow-chat', home })
  try {
    await h.win.locator('.app[data-conn="up"]').waitFor()
    await h.win.getByTestId('open-flows').click()
    const editor = h.win.frameLocator('[data-testid="flow-workspace"]')
    await editor.locator('#file').setInputFiles({
      name: original.id + '.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(original)),
    })
    await editor.getByRole('group', { name: 'Пропустить', exact: true }).waitFor()
    await editor.locator('#save').click()
    const file = path.join(home, 'flows', 'library', original.id + '.json')
    const savedGraph = () => JSON.parse(readFileSync(file, 'utf8'))
    assert.ok(await waitFor(() => savedGraph().id === original.id))

    await h.shot('before')
    await editor.locator('#toggle-assistant').click()
    const request = 'Переименуй начало и замени пропуск на завершение'
    async function propose(text: string): Promise<void> {
      await editor.locator('#assistant-input').fill(text)
      await editor.locator('#assistant-send').click()
      await editor.locator('#assistant-apply').waitFor({ timeout: 20_000 })
      await editor.locator('#assistant-messages').getByText(reply, { exact: true }).first().waitFor()
      for (const change of ['added', 'removed', 'modified']) {
        assert.equal(await editor.locator(`.node[data-change="${change}"]`).count(), 1, change)
      }
      for (const change of ['added', 'removed']) {
        assert.equal(await editor.locator(`.wire[data-change="${change}"]`).count(), 1, change)
      }
      assert.deepEqual(savedGraph(), original)
    }
    await propose(request)
    await h.shot('preview')
    await editor.locator('#assistant-discard').click()
    await editor.locator('.node[data-change]').first().waitFor({ state: 'detached' })
    await editor.getByRole('group', { name: 'Пропустить', exact: true }).waitFor()

    const followup = 'Всё-таки примени замену'
    await propose(followup)
    const prompts = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line).msg)
      .filter(msg => msg?.method === 'turn/start').map(msg => msg.params.input[0].text as string)
    assert.equal(prompts.length, 2)
    assert.ok(prompts[1]!.includes(request) && prompts[1]!.includes(followup), 'Агент получил историю уточнения')
    assert.ok(prompts[0]!.includes(original.id) && prompts[0]!.includes('Пропустить'), 'Агент получил текущий граф')

    await editor.locator('#assistant-apply').focus()
    await editor.locator('#assistant-apply').press('Enter')
    await editor.locator('.node[data-change]').first().waitFor({ state: 'detached' })
    await editor.getByRole('group', { name: 'Запрос получен', exact: true }).waitFor()
    assert.equal(await editor.getByRole('group', { name: 'Пропустить', exact: true }).count(), 0)
    assert.deepEqual(savedGraph(), original, 'Принятие меняет только черновик')
    await editor.locator('#save').click()
    assert.ok(await waitFor(() => savedGraph().edges[0]?.id === 'finish'))
    assert.deepEqual(savedGraph(), proposed)
    assert.deepEqual(readdirSync(path.join(home, 'flows', 'runs')), [], 'Чат не должен запускать граф')
    await editor.locator('body').evaluate(() => location.reload())
    await editor.locator('#library').selectOption(original.id)
    await editor.getByRole('group', { name: 'Запрос получен', exact: true }).waitFor()
    await editor.getByRole('group', { name: 'Готово', exact: true }).waitFor()

    const client = await h.client()
    const sessions = async () => (await client.request('agent.list', {}) as {sessions: {name: string}[]}).sessions
    await editor.locator('#toggle-assistant').click()
    await editor.locator('#assistant-input').fill('Верни старый блок [[late-proposal]]')
    await editor.locator('#assistant-send').click()
    assert.ok(await waitFor(async () => (await sessions()).length > 0), 'Временная сессия начала работу')
    await editor.locator('#new').click()
    assert.notEqual(await editor.locator('#library').inputValue(), original.id)
    assert.ok(await waitFor(async () => (await sessions()).length === 0), 'Сессия завершилась после перехода')
    if (!await editor.locator('#assistant-input').isVisible()) await editor.locator('#toggle-assistant').click()
    assert.equal(await editor.locator('#assistant-apply').isVisible(), false)
    assert.equal(await editor.locator('#assistant-messages').innerText(), '')
    assert.equal(await editor.locator('#assistant-status').textContent(), '')
    assert.equal(await editor.locator('.node[data-change]').count(), 0)
  } finally {
    await h.close()
  }
})
