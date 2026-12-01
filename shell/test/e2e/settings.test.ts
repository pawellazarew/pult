// e2e M8f: подвал «модель · усилие · режим» — меню (со следующего хода, строка в ленте, «Полный доступ» — с вопросом),
// «Настройки» (⌘,) → умолчания «+ Сессия» записаны в config.json, последний выбор подставляется в форму.
// 0.3.6: «Страж сети» — режим allow и страна из поиска → config.json, doctor, отказ хода с причиной в ленте.
// План 16, № 11: «Правила „Всегда“» — правило с меткой Пульта видно с датой и сессией, «Отозвать» убирает его строку.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { launch, waitFor } from './harness.js'
import type { Harness } from './harness.js'

type Client = Awaited<ReturnType<Harness['client']>>
type Rec = { name: string; model?: string; effort?: string; approval?: string }

describe('окно: настройки сессии M8f', () => {
  let h: Harness
  let c: Client

  before(async () => {
    h = await launch({ name: 'settings' })
    assert.ok(await waitFor(async () => (await h.win.getAttribute('.app', 'data-conn')) === 'up', 20_000), 'окно не подключилось')
    c = await h.client()
  })
  after(async () => { await h?.close() })

  const rec = async (name: string): Promise<Rec | undefined> =>
    ((await c.request('agent.list', {})) as { sessions: Rec[] }).sessions.find((r) => r.name === name)
  const select = async (name: string): Promise<void> => {
    await h.win.locator(`[data-testid="agent-row"][data-agent="${name}"]`).click()
    await h.win.locator(`[data-testid="conversation"][data-agent="${name}"]`).waitFor({ timeout: 10_000 })
  }

  it('подвал: меню → усилие и модель со следующего хода, строка в ленте; «Полный доступ» — согласие один раз, дальше без вопроса', async () => {
    await c.request('agent.start', { name: 'sm', kind: 'claude', cwd: h.workDir('sm', { scenario: 'simple' }), model: 'haiku', effort: 'low' })
    await select('sm')
    const btn = h.win.getByTestId('conv-settings')
    await btn.click()
    const menu = h.win.getByTestId('settings-menu')
    await menu.waitFor({ timeout: 5000 })
    assert.equal(await h.win.getByTestId('settings-model-haiku').getAttribute('aria-checked'), 'true')
    await h.screen('m8f-footer-menu')
    await h.win.keyboard.press('Escape')
    await h.win.getByTestId('conv-effort').click()
    assert.equal(await h.win.getByTestId('settings-effort-low').getAttribute('aria-checked'), 'true')
    await h.win.getByTestId('settings-effort-high').click()
    assert.ok(await waitFor(async () => (await rec('sm'))?.effort === 'high', 5000), 'усилие не сменилось')
    const feed = h.win.getByTestId('feed')
    assert.ok(await waitFor(async () => /усилие: low → high — со следующего хода/.test((await feed.textContent()) ?? ''), 5000), 'строки о смене нет в ленте')
    // С клавиатуры: меню открывается, фокус на отмеченном, ↓ и Enter.
    await btn.focus()
    await h.win.keyboard.press('Enter')
    await menu.waitFor({ timeout: 5000 })
    await h.win.getByTestId('settings-model-opus').click()
    assert.ok(await waitFor(async () => (await rec('sm'))?.model === 'opus', 5000))
    // Шаг A: полный доступ без согласия — диалог согласия (один раз на всё время); Esc — «Оставить как было».
    const access = h.win.getByTestId('conv-access')
    await access.click()
    await h.win.getByTestId('settings-approval-full').click()
    await h.win.getByTestId('consent-dialog').waitFor({ timeout: 5000 })
    await h.win.keyboard.press('Escape')
    assert.ok(await waitFor(async () => (await h.win.getByTestId('consent-dialog').count()) === 0, 5000), 'Esc не закрыл диалог согласия')
    assert.equal((await rec('sm'))?.approval, undefined)
    await access.click()
    await h.win.getByTestId('settings-approval-full').click()
    await h.win.getByTestId('consent-grant').click()
    assert.ok(await waitFor(async () => (await rec('sm'))?.approval === 'full', 5000))
    assert.ok(await waitFor(async () => (await h.win.getByTestId('conv-approval').getAttribute('data-approval')) === 'full', 5000))
    // Согласие дано — обратно и снова в полный: ни диалога, ни модала «Полный доступ?».
    await access.click()
    await h.win.getByTestId('settings-approval-ask').click()
    assert.ok(await waitFor(async () => (await rec('sm'))?.approval === undefined, 5000))
    await access.click()
    await h.win.getByTestId('settings-approval-full').click()
    assert.ok(await waitFor(async () => (await rec('sm'))?.approval === 'full', 5000))
    assert.equal(await h.win.getByTestId('consent-dialog').count(), 0)
    assert.equal(await h.win.getByTestId('confirm-configure').count(), 0)
  })

  it('⌘, → «Настройки»: умолчания записаны в config.json; черновик нового чата (⌘N) — с ними', async () => {
    await h.win.keyboard.press('Meta+,')
    const dlg = h.win.getByTestId('settings-dialog')
    await dlg.waitFor({ timeout: 5000 })
    await h.win.getByTestId('settings-nav-providers').click()
    assert.equal(await h.win.getByTestId('settings-appearance').isVisible(), false)
    await h.screen('m8f-settings')
    await h.win.getByTestId('settings-claude-model').selectOption('opus')
    await h.win.getByTestId('settings-claude-effort').selectOption('high')
    await h.win.getByTestId('settings-claude-approval').selectOption('read-only')
    await h.win.getByTestId('settings-save').click()
    assert.ok(await waitFor(async () => (await dlg.count()) === 0, 5000), 'диалог не закрылся после сохранения')
    const cfg = JSON.parse(readFileSync(h.paths.config, 'utf8')) as { newSession?: { rememberLast: boolean; defaults: { claude: Record<string, unknown> } } }
    assert.deepEqual(cfg.newSession?.defaults.claude, { model: 'opus', effort: 'high', approval: 'read-only' })
    // Общий разговор сохраняет модель и усилие, а доступ начинает со «Спрашивать».
    await h.win.keyboard.press('Meta+N')
    const d = h.win.getByTestId('draft')
    await d.waitFor({ timeout: 5000 })
    assert.equal(await d.getByTestId('draft-chip-model').getAttribute('data-model'), 'opus')
    assert.equal(await d.getByTestId('draft-chip-effort').getAttribute('data-effort'), 'high')
    assert.equal(await d.getByTestId('draft-chip-folder').getAttribute('data-path'), '')
    assert.equal(await d.getByTestId('draft-chip-access').getAttribute('data-approval'), 'ask')
    // Выбранный проект без своей памяти доступа получает сохранённое умолчание провайдера.
    const folder = h.workDir('defaults-project')
    const mem = ((await c.request('agent.preflight', { cwd: folder })) as { folder?: { access?: string } }).folder?.access
    assert.equal(mem, undefined, 'новая папка неожиданно имеет сохранённый доступ')
    await h.stubPickFolder(folder)
    await d.getByTestId('draft-chip-folder').click()
    await h.win.getByTestId('draft-folder-other').click()
    assert.ok(await waitFor(async () => (await d.getByTestId('draft-chip-folder').getAttribute('data-path')) === folder, 5000))
    assert.ok(await waitFor(async () => (await d.getByTestId('draft-chip-access').getAttribute('data-approval')) === 'read-only', 5000))
    await d.getByTestId('draft-input').fill('')
    await h.win.keyboard.press('Escape')
    await d.waitFor({ state: 'detached', timeout: 5000 })
  })


  it('«Страж сети»: разрешать только DE → config.json и doctor; выход XX — ход отказан, причина в ленте', async () => {
    await h.win.keyboard.press('Meta+,')
    const dlg = h.win.getByTestId('settings-dialog')
    await dlg.waitFor({ timeout: 5000 })
    await h.win.getByTestId('settings-nav-network').click()
    await h.win.getByTestId('settings-net-guard').waitFor({ timeout: 5000 })
    // Тестовый страж (PULT_TEST_NET=ok) отвечает выходом XX. Выход известен по doctor при подключении окна; нет —
    // «Проверить сеть».
    const exit = h.win.getByTestId('guard-exit-claude')
    if ((await exit.getAttribute('data-ok')) !== 'true') await h.win.getByTestId('guard-check').click()
    assert.ok(await waitFor(async () => (await exit.getAttribute('data-ok')) === 'true', 15_000), `выход не проверен: ${await exit.textContent()}`)
    assert.match((await exit.textContent()) ?? '', /claude: выход XX — проходит/)
    await h.win.getByTestId('guard-mode-allow').check()
    assert.equal(await h.win.getByTestId('settings-save').isDisabled(), true, 'allow без стран сохранять нельзя')
    assert.match((await h.win.getByTestId('settings-error').textContent()) ?? '', /хотя бы одна страна/)
    await h.win.getByTestId('guard-search').fill('герм')
    await h.win.getByTestId('guard-add-DE').click()
    await h.win.locator('[data-testid="guard-chip"][data-code="DE"]').waitFor({ timeout: 5000 })
    assert.match((await h.win.getByTestId('guard-warning').textContent()) ?? '', /С этими правилами сейчас ходы не пойдут: claude \(выход XX\)/)
    assert.match((await exit.textContent()) ?? '', /не проходит/)
    await h.screen('net-guard-settings')
    await h.win.getByTestId('settings-save').click()
    assert.ok(await waitFor(async () => (await dlg.count()) === 0, 5000), 'диалог не закрылся после сохранения')
    const cfg = JSON.parse(readFileSync(h.paths.config, 'utf8')) as { network?: { guard?: unknown } }
    assert.deepEqual(cfg.network?.guard, { mode: 'allow', countries: ['DE'] })

    const report = (await c.request('doctor.run', { net: true })) as { items: Array<{ id: string; detail: string; data?: Record<string, unknown> }> }
    assert.match(report.items.find((i) => i.id === 'guard.rule')?.detail ?? '', /разрешать только: DE/)
    assert.equal(report.items.find((i) => i.id === 'net.claude')?.data?.['reason'], 'not_allowed_country')

    await c.request('agent.start', { name: 'ng', kind: 'claude', cwd: h.workDir('ng', { scenario: 'simple' }) })
    await select('ng')
    await c.request('agent.prompt', { name: 'ng', text: 'привет' }).catch(() => undefined)
    const feed = h.win.getByTestId('feed')
    assert.ok(await waitFor(async () => /Сеть заблокирована стражем — страны выхода нет в списке разрешённых/.test((await feed.textContent()) ?? ''), 10_000),
      `причины отказа нет в ленте: ${(await feed.textContent()) ?? ''}`)
  })

  it('«Страж сети»: правка из терминала видна при открытии; правка во время открытого диалога — отказ «изменилось снаружи»', async () => {
    const chip = (code: string) => h.win.locator(`[data-testid="guard-chip"][data-code="${code}"]`)
    // Окно читало allow DE; правило меняют мимо окна (как `pult net guard --deny CN`).
    await c.request('settings.set', { network: { guard: { mode: 'deny', countries: ['CN'] } } })
    await h.win.keyboard.press('Meta+,')
    const dlg = h.win.getByTestId('settings-dialog')
    await dlg.waitFor({ timeout: 5000 })
    await h.win.getByTestId('settings-nav-network').click()
    await chip('CN').waitFor({ timeout: 5000 })
    assert.equal(await h.win.getByTestId('guard-mode-deny').isChecked(), true, 'диалог встал на свежее правило')
    assert.equal(await chip('DE').count(), 0)
    // Диалог открыт, а правило снова меняют снаружи; правка в устаревшем диалоге не затирает его.
    await c.request('settings.set', { network: { guard: { mode: 'deny', countries: ['IR'] } } })
    const before = readFileSync(h.paths.config, 'utf8')
    await h.win.getByTestId('guard-chip-remove-CN').click()
    await h.win.getByTestId('guard-search').fill('куба')
    await h.win.getByTestId('guard-add-CU').click()
    await h.win.getByTestId('settings-save').click()
    assert.ok(await waitFor(async () => /изменилось снаружи/.test((await h.win.getByTestId('settings-error').textContent().catch(() => '')) ?? ''), 5000), 'отказа нет')
    assert.equal(readFileSync(h.paths.config, 'utf8'), before, 'правило из терминала не затёрто')
    await h.win.keyboard.press('Escape')
    await h.win.getByRole('button', { name: 'Выйти без сохранения' }).click()
    assert.ok(await waitFor(async () => (await dlg.count()) === 0, 5000))
  })

  it('Страж сети: сохраняет страны точного ID и возвращает общее правило при удалении', async () => {
    const guard = { mode: 'deny', countries: ['IR'] }
    const savedCodex = { mode: 'deny', countries: ['RU'] }
    const base = { codex: { opus: savedCodex } }
    const dlg = h.win.getByTestId('settings-dialog')
    const open = async (): Promise<void> => {
      await h.win.keyboard.press('Meta+,')
      await dlg.getByTestId('settings-nav-network').click()
      await dlg.getByTestId('settings-model-guards').waitFor({ timeout: 5000 })
    }
    await c.request('settings.set', { network: { guard, modelGuards: base } })
    await open()
    const editor = dlg.getByTestId('settings-model-guards')
    const add = editor.getByTestId('guard-model-add')
    const id = editor.getByTestId('guard-model-id')
    const search = editor.getByTestId('guard-model-search')
    const save = dlg.getByTestId('settings-save')
    const row = (provider: string) => editor.locator(`[data-testid="guard-model-row"][data-provider="${provider}"][data-model="opus"]`)
    assert.match(await row('codex').textContent() ?? '', / opus.*Запрещены: RU/)
    await editor.getByTestId('guard-model-provider').selectOption('codex')
    await id.fill('opus')
    assert.equal(await add.isDisabled(), true)
    await editor.getByTestId('guard-model-provider').selectOption('claude')
    await id.fill('opus')
    await add.press('Enter')
    assert.ok(await waitFor(async () => await search.evaluate(el => document.activeElement === el)))
    assert.equal(await save.isDisabled(), true)
    await search.fill('фин')
    await search.press('Escape')
    assert.equal(await search.inputValue(), '')
    await search.fill('фин')
    await search.press('Enter')
    assert.equal(await editor.getByTestId('guard-model-chip-remove-FI').isVisible(), true)
    await editor.getByTestId('guard-model-provider').selectOption('zcode')
    assert.equal(await id.count(), 0)
    assert.match(await editor.getByTestId('guard-model-provider-wide').textContent() ?? '', /Все модели ZCode/)
    await add.click()
    await search.fill('DE')
    await editor.getByTestId('guard-model-add-DE').click()
    for (const [width, height] of [[1280, 800], [900, 560]]) {
      await h.app.evaluate(({ BrowserWindow }, [w, hh]) => BrowserWindow.getAllWindows()[0]?.setContentSize(w!, hh!), [width, height])
      for (const theme of ['light', 'dark'] as const) {
        await h.scheme(theme)
        await editor.getByTestId('guard-model-editor').scrollIntoViewIfNeeded()
        assert.ok(await editor.evaluate(el => el.scrollWidth <= el.clientWidth))
        await h.screen(`net-guard-model-${theme}-${width}`)
      }
    }
    await h.scheme('light')
    await h.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1280, 800))
    await save.click()
    await dlg.waitFor({ state: 'detached' })
    const readNetwork = async () => (await c.request('settings.get') as { network: { guard: unknown; modelGuards: unknown } }).network
    const zcode = { zcode: { '*': { mode: 'allow', countries: ['DE'] } } }
    assert.deepEqual((await readNetwork()).modelGuards, { claude: { opus: { mode: 'allow', countries: ['FI'] } }, ...base, ...zcode })
    await open()
    await row('claude').getByTestId('guard-model-edit').click()
    await editor.getByTestId('guard-model-remove').click()
    assert.equal(await row('claude').count(), 0)
    await save.click()
    await dlg.waitFor({ state: 'detached' })
    assert.deepEqual((await readNetwork()).modelGuards, { ...base, ...zcode })
    assert.deepEqual((await readNetwork()).guard, guard)
  })

  it('Страж сети: защищает изменения правил моделей, внесённые параллельно', async () => {
    const initial = { codex: { opus: { mode: 'deny', countries: ['RU'] } } }
    const concurrent = { codex: { opus: { mode: 'deny', countries: ['DE'] } } }
    await c.request('settings.set', { network: { modelGuards: initial } })
    await h.win.keyboard.press('Meta+,')
    const dlg = h.win.getByTestId('settings-dialog')
    await dlg.getByTestId('settings-nav-network').click()
    await dlg.getByRole('button', { name: 'Настроить правило для Codex opus' }).click()
    await dlg.getByTestId('guard-model-chip-remove-RU').waitFor()
    await c.request('settings.set', { network: { modelGuards: concurrent } })
    await dlg.getByTestId('guard-model-remove').click()
    await dlg.getByTestId('settings-save').click()
    assert.match(await dlg.getByTestId('settings-error').textContent() ?? '', /Правила для моделей изменились снаружи/)
    assert.equal(await dlg.getByTestId('guard-model-row').count(), 0, 'локальный черновик сохранён после отказа')
    assert.deepEqual((await c.request('settings.get') as { network: { modelGuards: unknown } }).network.modelGuards, concurrent)
    await h.win.keyboard.press('Escape')
    await dlg.getByRole('button', { name: 'Выйти без сохранения' }).click()
    await dlg.waitFor({ state: 'detached' })
  })

  it('«Правила „Всегда“»: правило Пульта с датой и сессией; «Отозвать» убирает метку и строку, чужое — как было', async () => {
    // Тестовый демон держит файл правил Codex в PULT_HOME/codex-rules (настоящий ~/.codex не трогается).
    const dir = join(h.paths.home, 'codex-rules')
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'default.rules')
    const mine = '# моё\nprefix_rule(pattern=["ls"], decision="allow")\n'
    // Метка несёт отпечаток строки под ней (sha256, 8 hex): без совпадения метка — сирота и не в списке.
    const rule = 'prefix_rule(pattern=["git", "push"], decision="allow")'
    const sha = createHash('sha256').update(rule, 'utf8').digest('hex').slice(0, 8)
    writeFileSync(file, `${mine}# pult: rule=r-e2e00001 sha=${sha} at=2026-10-29T10:05:00.000Z session=sm cwd=%2Fsrv%2Fp\n${rule}\n`)
    await h.win.keyboard.press('Meta+,')
    const dlg = h.win.getByTestId('settings-dialog')
    await dlg.waitFor({ timeout: 5000 })
    await h.win.getByTestId('settings-nav-rules').click()
    const sec = h.win.getByTestId('settings-rules')
    const row = h.win.locator('[data-testid="rule-row"][data-id="r-e2e00001"]')
    await row.waitFor({ timeout: 5000 })
    const rowText = (await row.textContent()) ?? ''
    assert.match(rowText, /Команды, начинающиеся с «git push»/)
    assert.match(rowText, /сессия sm/)
    assert.match(rowText, /\/srv\/p/)
    assert.match((await h.win.getByTestId('rules-unmarked').textContent()) ?? '', /Ещё 1 строка/)
    await sec.scrollIntoViewIfNeeded()
    await h.screen('rules-always')
    await h.win.getByTestId('rule-revoke-r-e2e00001').click()
    assert.ok(await waitFor(async () => (await row.count()) === 0, 5000), 'строка правила не ушла из окна')
    assert.equal(readFileSync(file, 'utf8'), mine, 'ушли ровно метка и правило')
    // Codex в этом прогоне не запускался — итог так и говорит.
    assert.match((await h.win.getByTestId('rules-done').textContent()) ?? '', /^Отозвано: команды, начинающиеся с «git push»\. Codex в Пульте не запущен — правило больше не действует; codex, запущенный вне Пульта/)
    await h.win.getByTestId('rules-empty').waitFor({ timeout: 5000 })
    const events = ((await c.request('events.tail', { since: 0, sessionId: 'daemon' })) as { events: Array<{ kind: string; data: Record<string, unknown> }> }).events
    assert.equal(events.find((e) => e.kind === 'rule.revoked')?.data['id'], 'r-e2e00001', 'отзыва нет в журнале')
    await h.win.keyboard.press('Escape')
    assert.ok(await waitFor(async () => (await dlg.count()) === 0, 5000))
  })
})


describe('Страж сети: повреждённые правила моделей', () => {
  it('показывает блокировку и сбрасывает правила только по Сохранить', async () => {
    const home = mkdtempSync(join(tmpdir(), 'pe-'))
    const guard = { mode: 'deny', countries: ['IR'] }
    const path = join(home, 'config.json')
    writeFileSync(path, JSON.stringify({ version: 1, network: { guard, modelGuards: 'invalid' } }))
    const h = await launch({ name: 'settings-model-repair', home })
    try {
      assert.ok(await waitFor(async () => await h.win.getAttribute('.app', 'data-conn') === 'up'))
      await h.win.getByTestId('open-settings').click()
      const dlg = h.win.getByTestId('settings-dialog')
      await dlg.getByTestId('settings-nav-network').click()
      const repair = dlg.getByTestId('guard-model-repair')
      assert.match(await repair.textContent() ?? '', /Страж блокирует ходы/)
      await repair.getByRole('button', { name: 'Очистить правила моделей' }).click()
      assert.equal(JSON.parse(readFileSync(path, 'utf8')).network.modelGuards, 'invalid')
      await dlg.getByTestId('settings-save').click()
      await dlg.waitFor({ state: 'detached' })
      const c = await h.client()
      const result = await c.request('settings.get') as { network: { modelGuards: unknown; modelGuardsClosed?: true; guard: unknown } }
      assert.deepEqual(result.network.modelGuards, {})
      assert.equal(result.network.modelGuardsClosed, undefined)
      assert.deepEqual(result.network.guard, guard)
    } finally { await h.close() }
  })
})
