// e2e ноги 2 (docs/12 §3, §5): окно как рабочий инструмент на фальшивых CLI. Завести агента
// черновиком (⌘N → выбрать проект → текст → ↵) и получить ответ; разрешение из Inbox — «разрешить» (⌘Enter) и «отказать» с причиной;
// «Стоп» посреди хода; закрыть окно посреди хода — ход дошёл, после открытия история на месте.

import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import type { FrameLocator, Page } from 'playwright-core'
import { launch, ONE_PX_PNG, waitFor } from './harness.js'
import type { Harness } from './harness.js'

type Client = Awaited<ReturnType<Harness['client']>>
type Rec = { name: string; title?: string; lastStatus: string; model?: string; effort?: string }
type Ev = { id: number; kind: string; sessionId: string; data: Record<string, unknown> }

describe('окно: рабочие сценарии', () => {
  let h: Harness
  let c: Client

  before(async () => {
    h = await launch({ name: 'flows' })
    // Keep OS keyboard input out of this fixture; Playwright still addresses the DOM through CDP.
    // Unexpected extra characters were observed locally, but their source was not proved.
    const focusable = await h.app.evaluate(({ app, BrowserWindow }) => {
      app.on('browser-window-created', (_event, window) => window.setFocusable(false))
      const window = BrowserWindow.getAllWindows()[0]!
      window.setFocusable(false)
      // On macOS, blur() can leave the first window focused after setFocusable(false).
      if (window.isFocused()) {
        window.hide()
        window.showInactive()
      }
      return window.isFocusable()
    })
    assert.equal(focusable, false, 'the fixture window must not accept OS focus')
    assert.ok(await waitFor(async () => !await h.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.isFocused()), 3000), 'the fixture window must release existing OS focus')
    assert.ok(await waitFor(async () => (await h.win.getAttribute('.app', 'data-conn')) === 'up', 20_000), 'окно не подключилось')
    c = await h.client()
    await h.win.getByTestId('toggle-inbox').click()
  })
  after(async () => {
    // Гигиена: ни одного неотвеченного вопроса брокера после прогона.
    if (c) {
      const left = (await c.request('perm.list', {})) as { pending: Array<{ id: string }> }
      for (const p of left.pending) await c.request('perm.resolve', { id: p.id, decision: 'deny', message: 'конец теста' })
    }
    await h?.close()
  })

  const list = async (): Promise<Rec[]> => ((await c.request('agent.list', {})) as { sessions: Rec[] }).sessions
  const statusOf = async (name: string): Promise<string | undefined> => (await list()).find((r) => r.name === name)?.lastStatus
  const journal = async (sessionId: string): Promise<Ev[]> =>
    ((await c.request('events.tail', { since: 0, sessionId })) as { events: Ev[] }).events
  const feedText = async (win: Page = h.win): Promise<string> => (await win.getByTestId('feed').textContent()) ?? ''
  const select = async (name: string): Promise<void> => {
    await h.win.locator(`[data-testid="agent-row"][data-agent="${name}"]`).click()
    await h.win.locator(`[data-testid="conversation"][data-agent="${name}"]`).waitFor({ timeout: 10_000 })
  }
  const inboxCount = async (): Promise<string> => {
    const badge = h.win.getByTestId('inbox-count')
    // Нулевой badge удаляется. Читаем атомарно: между count() и textContent() он мог исчезнуть,
    // и Playwright ждал бы его возвращения 30 с вместо проверки пустого Inbox.
    return badge.evaluateAll((els) => els[0]?.textContent ?? '0')
  }

  it('⌘N → чистый черновик; явный выбор проекта, модели и усилия; ↵ → чат проекта и ответ в ленте', async () => {
    const dir = h.workDir('alpha', { scenario: 'simple' })
    await h.stubPickFolder(dir)
    await h.win.keyboard.press('Meta+N')
    await h.win.getByTestId('draft').waitFor({ timeout: 5000 })
    // Фокус уже в поле: модала нет, ⌘N → текст.
    await h.win.keyboard.type('Скажи одно слово')
    assert.equal(await h.win.getByTestId('draft-input').inputValue(), 'Скажи одно слово')
    assert.match((await h.win.getByTestId('draft-heading').textContent()) ?? '', /О чём поговорим\?/)
    assert.equal(await h.win.getByTestId('draft-chip-folder').getAttribute('data-path'), '')
    assert.equal(await h.win.getByTestId('draft-chip-access').getAttribute('data-approval'), 'ask')
    // Для рабочего сценария явно выбираем проект. Без проекта отдельный разговор уже можно отправить.
    assert.equal(await h.win.getByTestId('draft-send').isEnabled(), true)
    await h.win.getByTestId('draft-chip-folder').click()
    await h.win.getByTestId('draft-menu-folder').waitFor({ timeout: 3000 })
    await h.win.getByTestId('draft-folder-other').click()
    assert.ok(await waitFor(async () => (await h.win.getByTestId('draft-chip-folder').getAttribute('data-path')) === dir, 5000), 'папка не выбралась')
    assert.match((await h.win.getByTestId('draft-heading').textContent()) ?? '', /Что делаем в alpha\?/)
    await h.win.getByTestId('draft-chip-model').click()
    await h.win.locator('[data-testid="draft-model-item"][data-value="claude:haiku"]').click()
    await h.win.getByTestId('draft-chip-effort').click()
    await h.win.locator('[data-testid="draft-effort-item"][data-value="low"]').click()
    // Меню закрылось — фокус снова в поле, ↵ отправляет.
    assert.ok(await waitFor(async () => await h.win.getByTestId('draft-input').evaluate((el) => el === document.activeElement), 3000), 'фокус не вернулся в поле')
    await h.win.keyboard.press('Enter')
    await h.win.getByTestId('draft').waitFor({ state: 'detached', timeout: 10_000 })

    await h.win.locator('[data-testid="conversation"][data-agent="alpha"]').waitFor({ timeout: 10_000 })
    assert.ok(await waitFor(async () => (await feedText()).includes('PULT'), 15_000), 'ответ модели не появился в ленте')
    assert.match(await feedText(), /Скажи одно слово/)
    assert.ok(await waitFor(async () => (await h.win.getByTestId('conv-status').textContent()) === 'готов', 10_000))
    const rec = (await list()).find((r) => r.name === 'alpha')
    assert.deepEqual([rec?.model, rec?.effort], ['haiku', 'low'])
    // Контекстное окно в шапке разговора: фикстура 01 — 23 392 токена подсказки из окна 200 000.
    const ctx = async (): Promise<string | null> => h.win.getByTestId('conv-context').textContent({ timeout: 500 }).catch(() => null)
    assert.ok(await waitFor(async () => (await ctx()) === 'контекст 23k / 200k · 12%', 10_000), `индикатор контекста: ${await ctx()}`)
  })

  it('реплика из поля ввода: Enter отправляет, Shift+Enter — новая строка', async () => {
    const box = h.win.getByTestId('composer')
    await box.fill('первая строка')
    await box.press('Shift+Enter')
    await box.pressSequentially('вторая')
    assert.equal(await box.inputValue(), 'первая строка\nвторая')
    await box.press('Enter')
    assert.ok(await waitFor(async () => (await h.win.getByTestId('msg-user').count()) === 2, 10_000), 'вторая реплика не ушла')
    assert.ok(await waitFor(async () => (await statusOf('alpha')) === 'idle', 15_000))
    const users = (await journal('alpha')).filter((e) => e.kind === 'message.user').map((e) => e.data['text'])
    assert.deepEqual(users, ['Скажи одно слово', 'первая строка\nвторая'])
  })

  it('⌘V на файлах из Finder прикрепляет все файлы карточками и оставляет текст реплики', async () => {
    // Chromium отдаёт в paste только первый файл; все пути main читает из буфера.
    const dir = h.workDir('finder-files')
    const paths = [path.join(dir, 'Отчёт 1.txt'), path.join(dir, 'b.txt')]
    for (const [i, file] of paths.entries()) writeFileSync(file, `файл ${i + 1}`)
    await h.app.evaluate((_e, files) => { (globalThis as { __pultTestClipboardPaths?: string[] }).__pultTestClipboardPaths = files }, paths)
    const box = h.win.getByTestId('composer')
    try {
      await box.fill('глянь ')
      await box.evaluate((el) => {
        const dt = new DataTransfer()
        dt.items.add(new File(['x'], 'Отчёт 1.txt', { type: 'text/plain' }))
        el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
      })
      const cards = h.win.locator('.composer').getByTestId('attachment-card')
      assert.ok(await waitFor(async () => await cards.count() === 2, 5000), 'оба файла не прикрепились')
      assert.equal(await box.inputValue(), 'глянь ', 'вложения не превращаются в пути в тексте')
      for (const [i, card] of (await cards.all()).entries()) {
        const saved = await card.getAttribute('data-path')
        assert.ok(saved && saved.startsWith(path.join(h.home, 'attachments', 'alpha') + path.sep), `копия вне папки сессии: ${saved}`)
        assert.ok(existsSync(saved), `нет копии файла: ${saved}`)
        assert.notEqual(saved, paths[i], 'вложение ссылается на исходник вместо собственной копии')
      }
      assert.match((await cards.allTextContents()).join(' '), /Отчёт 1\.txt.*b\.txt/s)
    } finally {
      await h.app.evaluate(() => { delete (globalThis as { __pultTestClipboardPaths?: string[] }).__pultTestClipboardPaths })
      const remove = h.win.locator('.composer').getByTestId('attachment-remove')
      while (await remove.count()) await remove.first().click()
      await box.fill('')
    }
  })

  it('⌘V скриншота без файла сохраняет PNG в Пульте и показывает превью, в том числе в черновике до имени чата', async () => {
    // File из памяти содержит настоящий PNG: не требует ручного сохранения скриншота или пути на диске.
    const pasteImage = async (testId: string): Promise<void> => {
      await h.win.getByTestId(testId).evaluate((el, b64) => {
        const dt = new DataTransfer()
        dt.items.add(new File([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], 'image.png', { type: 'image/png' }))
        el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
      }, ONE_PX_PNG)
    }
    const box = h.win.getByTestId('composer')
    const cards = h.win.locator('.composer').getByTestId('attachment-card')
    const dlg = h.win.getByTestId('draft')
    try {
      await box.fill('глянь ')
      await pasteImage('composer')
      assert.ok(await waitFor(async () => await cards.count() === 1, 5000), 'скриншот не прикрепился')
      assert.equal(await box.inputValue(), 'глянь ')
      const p1 = await cards.first().getAttribute('data-path')
      assert.ok(p1 && p1.startsWith(path.join(h.home, 'attachments', 'alpha') + path.sep), `путь скриншота: ${p1}`)
      assert.ok(existsSync(p1), `файла нет: ${p1}`)
      assert.equal(statSync(p1).mode & 0o777, 0o600)
      assert.ok(await waitFor(async () => await cards.locator('img').count() === 1, 5000), 'нет превью скриншота')
      await cards.getByTestId('attachment-remove').click()
      assert.equal(await cards.count(), 0)
      await box.fill('')

      await h.win.keyboard.press('Meta+N')
      await dlg.waitFor({ timeout: 5000 })
      const prompt = dlg.getByTestId('draft-input')
      // Имя чата выдаст демон при отправке — до неё вложение живёт в собственной папке черновика.
      await prompt.fill('глянь ')
      await pasteImage('draft-input')
      const draftCards = dlg.getByTestId('attachment-card')
      assert.ok(await waitFor(async () => await draftCards.count() === 1, 5000), 'вложение черновика не сохранилось')
      assert.equal(await prompt.inputValue(), 'глянь ')
      const p2 = await draftCards.first().getAttribute('data-path')
      assert.ok(p2 && p2.startsWith(path.join(h.home, 'attachments', 'draft-')), `папка черновика: ${p2}`)
      assert.ok(existsSync(p2) && p2 !== p1, `второй файл: ${p2}`)
      await draftCards.getByTestId('attachment-remove').click()
      assert.equal(await draftCards.count(), 0)
      await prompt.fill('')
      await h.win.keyboard.press('Escape')
      await dlg.waitFor({ state: 'detached', timeout: 5000 })
    } finally {
      if (await dlg.count()) {
        const removeDraft = dlg.getByTestId('attachment-remove')
        while (await removeDraft.count()) await removeDraft.first().click()
        await dlg.getByTestId('draft-input').fill('')
        await h.win.keyboard.press('Escape')
        await dlg.waitFor({ state: 'detached', timeout: 5000 })
      }
      await h.win.locator('[data-testid="agent-row"][data-agent="alpha"]').click()
      const remove = h.win.locator('.composer').getByTestId('attachment-remove')
      while (await remove.count()) await remove.first().click()
      await box.fill('')
    }
  })

  it('черновик: файлы в поле — вложения; папка в окно — папка чата; файл мимо поля — подсказка', async () => {
    // Настоящий бросок из Finder: CDP `Input.dispatchDragEvent` с путями на диске — Chromium строит из них
    // DataTransfer как от системы (File с путём, webkitGetAsEntry), чего синтетический DragEvent не умеет.
    const dir = h.workDir('drop proj')
    const fileA = path.join(dir, 'Отчёт 1.txt')
    const fileB = path.join(dir, 'b.txt')
    writeFileSync(fileA, 'a')
    writeFileSync(fileB, 'b')
    const cdp = await h.win.context().newCDPSession(h.win)
    const dlg = h.win.getByTestId('draft')
    const at = async (testId: string): Promise<{ x: number; y: number }> => {
      await h.win.getByTestId(testId).scrollIntoViewIfNeeded()
      const box = await h.win.getByTestId(testId).boundingBox()
      assert.ok(box, `${testId}: нет на экране`)
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
    }
    const drag = (type: 'dragEnter' | 'dragOver' | 'drop' | 'dragCancel', p: { x: number; y: number }, files: string[]): Promise<unknown> =>
      cdp.send('Input.dispatchDragEvent', { type, ...p, data: { items: [], files, dragOperationsMask: 1 } })
    // Настоящая система шлёт dragover каждые ~50 мс, а Chromium принимает следующий, только ответив на прошлый:
    // одиночный dragOver из CDP на медленной машине теряется. Поэтому — повторять, пока цель не ответит.
    const hover = async (p: { x: number; y: number }, files: string[], until: () => Promise<boolean>, what: string): Promise<void> => {
      assert.ok(await waitFor(async () => { await drag('dragOver', p, files); return until() }, 5000, 100), what)
    }
    const litDraft = async (): Promise<string | null> => dlg.getAttribute('data-drop')
    try {
      await h.win.keyboard.press('Meta+N')
      await dlg.waitFor({ timeout: 5000 })
      const prompt = dlg.getByTestId('draft-input')
      await prompt.fill('глянь ')
      // Наведение подсвечивает цель: над полем — поле (вложения), над остальным черновиком — папку.
      const overPrompt = await at('draft-input')
      await drag('dragEnter', overPrompt, [fileA])
      await hover(overPrompt, [fileA], async () => (await litDraft()) === null, 'над полем папка подсвечена')
      const overHeading = await at('draft-heading')
      await hover(overHeading, [fileA], async () => (await litDraft()) === '1', 'черновик не подсвечен для папки')
      await hover({ x: 4, y: 4 }, [fileA], async () => (await litDraft()) === null, 'подсветка не погасла вне черновика')
      await drag('dragCancel', { x: 4, y: 4 }, [fileA])

      await drag('dragEnter', overPrompt, [fileA, fileB])
      await hover(overPrompt, [fileA, fileB], async () => (await litDraft()) === null, 'поле не цель')
      await drag('drop', overPrompt, [fileA, fileB])
      const cards = dlg.getByTestId('attachment-card')
      assert.ok(await waitFor(async () => await cards.count() === 2, 5000), 'оба брошенных файла не прикрепились')
      assert.equal(await prompt.inputValue(), 'глянь ', 'текст не заменяется путями файлов')
      const chip = dlg.getByTestId('draft-chip-folder')
      const before = await chip.getAttribute('data-path')
      assert.notEqual(before, dir, 'бросок файлов в поле папку не меняет')

      const p = await at('draft-heading')
      await drag('dragEnter', p, [fileB])
      await hover(p, [fileB], async () => (await litDraft()) === '1', 'цель папки не подсвечена')
      await drag('drop', p, [fileB])
      assert.ok(await waitFor(async () => (await dlg.getByTestId('draft-drop-hint').count()) === 1, 3000), 'нет подсказки про файл мимо поля')
      assert.equal(await chip.getAttribute('data-path'), before, 'файл не стал папкой чата')

      await drag('dragEnter', p, [dir])
      await hover(p, [dir], async () => (await litDraft()) === '1', 'цель папки не подсвечена')
      await drag('drop', p, [dir])
      assert.ok(await waitFor(async () => (await chip.getAttribute('data-path')) === dir, 3000), `папка: ${await chip.getAttribute('data-path')}`)
      assert.equal(await prompt.inputValue(), 'глянь ', 'реплика не тронута')
      assert.equal(await cards.count(), 2, 'бросок папки не меняет вложения')
    } finally {
      // Упал посреди — не оставлять следующим тестам ни перетаскивания, ни открытого черновика.
      await drag('dragCancel', { x: 4, y: 4 }, []).catch(() => {})
      await cdp.detach().catch(() => {})
      if (await dlg.count()) {
        while (await dlg.getByTestId('attachment-remove').count()) await dlg.getByTestId('attachment-remove').first().click()
        await dlg.getByTestId('draft-input').fill('')
        await h.win.keyboard.press('Escape')
      }
      await dlg.waitFor({ state: 'detached', timeout: 5000 })
    }
  })

  it('разрешение из Inbox: ⌘Enter разрешает выделенный запрос, ход доходит до конца', async () => {
    const dir = h.workDir('beta', { scenario: 'demo-edit' })
    await c.request('agent.start', { name: 'beta', kind: 'claude', cwd: dir })
    await c.request('agent.prompt', { name: 'beta', text: 'Поправь округление' })
    assert.ok(await waitFor(async () => (await inboxCount()) === '1', 15_000), 'запрос не дошёл до Inbox')
    const card = h.win.getByTestId('inbox').getByTestId('perm-card')
    await card.waitFor({ timeout: 5000 })
    // The permission event can arrive before agent.list supplies the session title and provider.
    await card.locator('.who').filter({ hasText: 'Поправь округление' }).waitFor({ timeout: 10_000 })
    assert.match((await card.textContent()) ?? '', /Правка файла.*Поправь округление/)
    assert.match((await card.textContent()) ?? '', /Math\.floor/, 'дифф правки виден в карточке')
    // Строка ждущей сессии подсвечена (в своём проекте она первая). Ждём: карточка приходит событием
    // сразу, а строку окно берёт из `agent.list` с задержкой 150 мс.
    const betaRow = h.win.locator('[data-testid="agent-row"][data-agent="beta"]')
    assert.ok(await waitFor(async () => (await betaRow.getAttribute('data-needs')) === '1', 5000), 'строка beta не подсвечена как ждущая')

    // ⌘Enter вне поля ввода: из поля открытой сессии (после ухода из черновика фокус там) он разрешает только её запрос.
    await h.win.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
    await h.win.keyboard.press('Meta+Enter')
    assert.ok(await waitFor(async () => (await inboxCount()) === '0', 10_000), 'Inbox не опустел')
    assert.ok(await waitFor(async () => (await statusOf('beta')) === 'idle', 15_000))
    const resolved = (await journal('beta')).filter((e) => e.kind === 'permission.resolved')
    // 0.3.7: `by` — клиент и номер соединения, ответившего на вопрос (окно — `shell#N`).
    assert.deepEqual(resolved.map((e) => [e.data['decision'], e.data['scope']]), [['allow', 'once']])
    assert.match(String(resolved[0]?.data['by']), /^shell#\d+$/)
    await select('beta')
    assert.ok(await waitFor(async () => (await feedText()).includes('99 %'), 10_000), 'ход после разрешения не дошёл до ленты')
    assert.match(await feedText(), /Разрешено/)
  })

  it('M8d: Codex предложил «всегда» — кнопка с префиксом команды; ⌘Enter всё равно ОДИН раз, кнопка — правилом', async () => {
    // Фикстура 03 (живой codex): availableDecisions = accept, {acceptWithExecpolicyAmendment}, cancel — «на сессию» нет.
    h.codexConfig({ speed: 0, scenarioByDir: { 'cx-perm': 'permission-accept' } })
    await c.request('agent.start', { name: 'cxperm', kind: 'codex', cwd: h.workDir('cx-perm') })
    const ask = async (): Promise<void> => {
      await c.request('agent.prompt', { name: 'cxperm', text: 'Запиши hi в x.txt' })
      assert.ok(await waitFor(async () => (await inboxCount()) === '1', 15_000), 'запрос codex не дошёл до Inbox')
    }
    const settled = async (): Promise<Ev[]> => {
      assert.ok(await waitFor(async () => (await inboxCount()) === '0', 10_000), 'Inbox не опустел')
      assert.ok(await waitFor(async () => (await statusOf('cxperm')) === 'idle', 15_000))
      return (await journal('cxperm')).filter((e) => e.kind === 'permission.resolved')
    }
    await ask()
    const card = h.win.getByTestId('inbox').getByTestId('perm-card')
    const rule = card.getByTestId('perm-approve-rule')
    await rule.waitFor({ timeout: 5000 })
    assert.match((await rule.textContent()) ?? '', /Всегда: команды, начинающиеся с.*echo hi > x\.txt/)
    assert.equal(await card.getByTestId('perm-approve-session').count(), 0, '«в этой сессии» сервер не предлагал')
    // Открыта сессия beta, и фокус в её поле реплики: оттуда ⌘Enter карточку ДРУГОЙ сессии не разрешает (после #13).
    // Человек выбирает карточку в Inbox — фокус уходит из поля, и ⌘Enter разрешает её.
    await card.locator('.perm-h').click()
    await h.win.keyboard.press('Meta+Enter')
    assert.deepEqual((await settled()).map((e) => e.data['scope']), ['once'], '⌘Enter — всегда один раз')

    await ask()
    await h.win.getByTestId('inbox').getByTestId('perm-approve-rule').click()
    const both = await settled()
    assert.deepEqual(both.map((e) => e.data['scope']), ['once', 'rule'])
    assert.deepEqual(both[1]?.data['rule'], { kind: 'execpolicy', label: "/bin/zsh -lc 'echo hi > x.txt'" })
    // Лишняя папка в дереве удлиняет его, и меню архива в тесте ниже закрывается прокруткой — убираем за собой.
    await c.request('agent.rm', { name: 'cxperm' })
  })

  it('M8d: «Убрать из списка…» у папки с сессиями — вопрос, сессии в архив, папка пропадает; новая сессия её возвращает', async () => {
    const dir = h.workDir('hideme', { scenario: 'simple' })
    await c.request('agent.start', { name: 'hideme', kind: 'claude', cwd: dir })
    const proj = h.win.locator(`[data-testid="project"][data-project="${dir}"]`)
    await proj.waitFor({ timeout: 10_000 })
    await proj.hover()
    await proj.getByTestId('project-menu').click()
    await h.win.getByTestId('project-menu-list').getByTestId('project-hide').click()
    const dlg = h.win.getByTestId('confirm-hide')
    await dlg.waitFor({ timeout: 5000 })
    assert.match((await dlg.textContent()) ?? '', /1 сессия уйдёт в архив.*папка на диске не трогается/)
    await dlg.getByTestId('confirm-ok').click()
    await proj.waitFor({ state: 'detached', timeout: 10_000 })
    const rec = ((await c.request('agent.list', {})) as { sessions: Array<{ name: string; archived?: boolean }> }).sessions.find((r) => r.name === 'hideme')
    assert.equal(rec?.archived, true)
    await c.request('agent.start', { name: 'hideme2', kind: 'claude', cwd: dir })
    await proj.waitFor({ timeout: 10_000 })
    await c.request('agent.rm', { name: 'hideme2' })
    await c.request('agent.rm', { name: 'hideme' })
  })

  it('отказ с причиной из Inbox: причина уходит агенту, ход доигрывается веткой отказа', async () => {
    await c.request('agent.prompt', { name: 'beta', text: 'Ещё раз, но аккуратнее' })
    assert.ok(await waitFor(async () => (await inboxCount()) === '1', 15_000))
    const card = h.win.getByTestId('inbox').getByTestId('perm-card')
    await card.getByTestId('perm-deny').click()
    await card.getByTestId('perm-reason').fill('сначала тест')
    await card.getByTestId('perm-deny-confirm').click()
    assert.ok(await waitFor(async () => (await inboxCount()) === '0', 10_000))
    assert.ok(await waitFor(async () => (await statusOf('beta')) === 'idle', 15_000))
    const last = (await journal('beta')).filter((e) => e.kind === 'permission.resolved').at(-1)
    assert.deepEqual([last?.data['decision'], last?.data['message']], ['deny', 'сначала тест'])
    assert.ok(await waitFor(async () => (await feedText()).includes('правку не вношу'), 10_000))
    assert.match(await feedText(), /Отказано.*сначала тест/)
  })

  it('«Стоп» посреди хода: Esc → подтверждение → ход прерван, в ленте причина', async () => {
    const dir = h.workDir('gamma', { scenario: 'simple', hangAfterInit: 30_000 })
    await c.request('agent.start', { name: 'gamma', kind: 'claude', cwd: dir })
    await c.request('agent.prompt', { name: 'gamma', text: 'Долгая задача' })
    await select('gamma')
    assert.ok(await waitFor(async () => (await h.win.getByTestId('conv-status').textContent()) === 'идёт', 10_000),
      `статус в окне: ${await h.win.getByTestId('conv-status').textContent()}, в демоне: ${await statusOf('gamma')}; лента: ${await feedText()}; журнал: ${(await journal('gamma')).map((e) => (e.kind === 'status.changed' ? `${e.kind}:${String(e.data['status'])}` : e.kind)).join(' ')}`)
    await h.win.getByTestId('stop-turn').waitFor({ timeout: 5000 })
    await h.win.keyboard.press('Escape')
    await h.win.getByTestId('confirm-stop').waitFor({ timeout: 5000 })
    await h.win.getByTestId('confirm-ok').click()
    assert.ok(await waitFor(async () => (await statusOf('gamma')) === 'interrupted', 10_000), 'ход не прервался')
    assert.ok(await waitFor(async () => (await feedText()).includes('Ход остановлен'), 5000))
    assert.equal(await h.win.getByTestId('stop-turn').count(), 0, 'кнопка «Стоп» ушла вместе с ходом')
  })

  it('очередь реплик (О2): Enter во время хода — в очередь и уходит сама; ⌘Enter — прервать и сказать', async () => {
    const dir = h.workDir('zeta', { scenario: 'simple', speed: 0, hang: 1500 })
    await c.request('agent.start', { name: 'zeta', kind: 'claude', cwd: dir })
    await c.request('agent.prompt', { name: 'zeta', text: 'Первая' })
    await select('zeta')
    assert.ok(await waitFor(async () => (await h.win.getByTestId('conv-status').textContent()) === 'идёт', 10_000))
    const box = h.win.getByTestId('composer')
    const users = async (): Promise<unknown[]> => (await journal('zeta')).filter((e) => e.kind === 'message.user').map((e) => e.data['text'])
    await box.fill('Вторая')
    await box.press('Enter')
    assert.ok(await waitFor(async () => (await h.win.getByTestId('queue-item').count()) === 1, 5000), 'реплика не встала в очередь под полем')
    assert.match((await h.win.getByTestId('queue-item').textContent()) ?? '', /Вторая/)
    assert.equal(await box.inputValue(), '', 'поле очищено')
    assert.ok(await waitFor(async () => (await users()).includes('Вторая'), 15_000), 'реплика из очереди не ушла сама')
    assert.ok(await waitFor(async () => (await h.win.getByTestId('queue-item').count()) === 0, 10_000), 'очередь под полем не опустела')

    // Идёт ход «Вторая»: ⌘Enter — стоп и сразу «Вместо», без вопроса и без «разрешить запрос».
    assert.ok(await waitFor(async () => (await statusOf('zeta')) === 'working', 10_000))
    await box.fill('Вместо')
    await box.press('Meta+Enter')
    assert.ok(await waitFor(async () => (await users()).includes('Вместо'), 15_000), '«прервать и сказать» не отправило реплику')
    const kinds = (await journal('zeta')).filter((e) => e.kind === 'status.changed').map((e) => e.data['status'])
    assert.ok(kinds.includes('interrupted'), `ход не прерван: ${kinds.join(' ')}`)
    assert.deepEqual(await users(), ['Первая', 'Вторая', 'Вместо'])
    assert.ok(await waitFor(async () => (await statusOf('zeta')) === 'idle', 15_000))
  })

  it('правка реплики в очереди: «Изменить» держит очередь, Enter сохраняет; Esc отменяет; убранная — текст в поле', async () => {
    const dir = h.workDir('qedit', { scenario: 'simple', speed: 0, hang: 1500 })
    await c.request('agent.start', { name: 'qedit', kind: 'claude', cwd: dir })
    await c.request('agent.prompt', { name: 'qedit', text: 'Первая' })
    await select('qedit')
    assert.ok(await waitFor(async () => (await h.win.getByTestId('conv-status').textContent()) === 'идёт', 10_000))
    const box = h.win.getByTestId('composer')
    const editor = h.win.getByTestId('queue-edit-text')
    const users = async (): Promise<unknown[]> => (await journal('qedit')).filter((e) => e.kind === 'message.user').map((e) => e.data['text'])
    const queued = async (): Promise<Array<{ id: string; text: string }>> =>
      ((await list()).find((r) => r.name === 'qedit') as unknown as { queue?: Array<{ id: string; text: string }> } | undefined)?.queue ?? []

    // Сохранить: ход кончается, пока правка открыта, — реплика ждёт; Enter — уходит исправленный текст.
    await box.fill('Вторая')
    await box.press('Enter')
    assert.ok(await waitFor(async () => (await h.win.getByTestId('queue-item').count()) === 1, 5000), 'реплика не встала в очередь')
    await h.win.getByTestId('queue-edit').click()
    await editor.waitFor({ timeout: 5000 })
    assert.equal(await editor.inputValue(), 'Вторая')
    assert.ok(await waitFor(async () => (await statusOf('qedit')) === 'idle', 15_000), 'первый ход не кончился')
    await new Promise((r) => setTimeout(r, 700))
    assert.deepEqual(await users(), ['Первая'], 'правка не удержала очередь')
    await editor.fill('Вторая, исправленная')
    await editor.press('Shift+Enter')
    await editor.pressSequentially('ещё строка')
    await editor.press('Enter')
    assert.ok(await waitFor(async () => (await users()).length === 2, 10_000), 'исправленная реплика не ушла')
    assert.deepEqual(await users(), ['Первая', 'Вторая, исправленная\nещё строка'])
    // Журнал демона опережает перерисовку окна: ждём, а не проверяем мгновенно (на раннере CI окно отстаёт).
    assert.ok(await waitFor(async () => (await editor.count()) === 0, 5000), 'правка закрыта')
    assert.ok(await waitFor(async () => (await statusOf('qedit')) === 'idle', 15_000))

    // Esc — правка брошена (а не «Стоп» хода), уходит прежний текст.
    await c.request('agent.prompt', { name: 'qedit', text: 'Третья' })
    await box.fill('Четвёртая')
    await box.press('Enter')
    assert.ok(await waitFor(async () => (await h.win.getByTestId('queue-item').count()) === 1, 5000))
    await h.win.getByTestId('queue-edit').click()
    await editor.waitFor({ timeout: 5000 })
    await editor.fill('не то')
    await editor.press('Escape')
    assert.ok(await waitFor(async () => (await editor.count()) === 0, 5000), 'Esc не закрыл правку')
    assert.equal(await h.win.getByTestId('confirm-stop').count(), 0, 'Esc ушёл в «Стоп»')
    assert.ok(await waitFor(async () => (await users()).includes('Четвёртая'), 15_000), 'после отмены реплика не ушла')
    assert.ok(!(await users()).includes('не то'))
    assert.ok(await waitFor(async () => (await statusOf('qedit')) === 'idle', 15_000))

    // Реплику убрали (CLI), пока правка открыта: «Сохранить» — «уже удалена», исправленное — в поле над набранным.
    await c.request('agent.prompt', { name: 'qedit', text: 'Пятая' })
    await box.fill('Шестая')
    await box.press('Enter')
    assert.ok(await waitFor(async () => (await h.win.getByTestId('queue-item').count()) === 1, 5000))
    await h.win.getByTestId('queue-edit').click()
    await editor.waitFor({ timeout: 5000 })
    await editor.fill('Шестая, исправленная')
    const [item] = await queued()
    assert.ok(item, 'в очереди нет реплики')
    await c.request('agent.queue.remove', { name: 'qedit', id: item.id })
    // RPC опережает окно: при переходе в «реплики уже нет» редактор пересоздаётся
    // и берёт фокус. Дождаться этого перехода до fill, иначе native insertText
    // может попасть в редактор очереди вместо поля реплики.
    await h.win.locator('[data-testid="queue-item-edit"] .queue-edit-note').waitFor({ timeout: 5000 })
    await box.fill('черновик')
    await h.win.getByTestId('queue-edit-save').click()
    assert.ok(await waitFor(async () => /уже удалена/.test((await h.win.getByTestId('queue-notice').textContent({ timeout: 500 }).catch(() => '')) ?? ''), 5000),
      'нет заметки «уже удалена»')
    assert.ok(await waitFor(async () => (await box.inputValue()) === 'Шестая, исправленная\n\nчерновик', 5000), `поле: ${await box.inputValue()}`)
    assert.equal(await editor.count(), 0)
    assert.ok(await waitFor(async () => (await statusOf('qedit')) === 'idle', 15_000))
    assert.ok(!(await users()).some((t) => String(t).startsWith('Шестая')), 'убранная реплика ушла')
    await box.fill('')
  })

  it('название агента: правка в шапке посреди хода, Esc бросает правку (а не зовёт «Стоп»), пустое — снять', async () => {
    const dir = h.workDir('eps', { scenario: 'simple', hangAfterInit: 30_000 })
    await c.request('agent.start', { name: 'eps', kind: 'claude', cwd: dir })
    await c.request('agent.prompt', { name: 'eps', text: 'Долгая задача' })
    await select('eps')
    assert.ok(await waitFor(async () => (await h.win.getByTestId('conv-status').textContent()) === 'идёт', 10_000))
    const title = h.win.getByTestId('conv-title')
    const input = h.win.getByTestId('rename-input')
    const titleOf = async (): Promise<string | undefined> => (await list()).find((r) => r.name === 'eps')?.title
    await title.filter({ hasText: 'Долгая задача' }).waitFor()

    await title.dblclick()
    assert.equal(await input.inputValue(), 'Долгая задача', 'правка начинается с того, что написано в шапке')
    await input.fill('Починить округление')
    // ⌘Enter — горячая клавиша окна, не «сохранить название»: правка остаётся открытой.
    await input.press('Meta+Enter')
    assert.equal(await input.count(), 1)
    assert.equal(await titleOf(), 'Долгая задача')
    await input.press('Enter')
    assert.ok(await waitFor(async () => (await title.count()) === 1 && (await title.textContent()) === 'Починить округление', 5000), 'название не сменилось')
    assert.ok(await waitFor(async () => h.win.evaluate(() => document.activeElement?.getAttribute('data-testid') === 'composer'), 2000), 'после Enter фокус не вернулся в поле реплики')
    assert.equal(await titleOf(), 'Починить округление')
    assert.equal(await h.win.locator('[data-testid="agent-row"][data-agent="eps"] .ag-name').textContent(), 'Починить округление')
    // Имя — ключ для демона и CLI — не тронуто и остаётся на виду; ход идёт как шёл.
    assert.equal(await h.win.getByTestId('conv-name').textContent(), 'eps')
    assert.equal(await statusOf('eps'), 'working')

    // Esc в поле названия: правка брошена, окно «Остановить ход?» НЕ открылось (ход идёт).
    await title.dblclick()
    await input.fill('это не сохранится')
    await input.press('Escape')
    await input.waitFor({ state: 'detached', timeout: 3000 })
    assert.equal(await h.win.getByTestId('confirm-stop').count(), 0, 'Esc из поля названия дошёл до «Стоп»')
    assert.equal(await title.textContent(), 'Починить округление')
    assert.equal(await titleOf(), 'Починить округление')

    // Уход фокуса сохраняет (щёлкнул мимо — не потерял набранное) и фокус у человека не отбирает.
    await title.dblclick()
    await input.fill('Округление вниз')
    await h.win.getByTestId('feed').click()
    assert.ok(await waitFor(async () => (await titleOf()) === 'Округление вниз', 5000), 'уход фокуса не сохранил название')
    // RPC confirms the daemon mutation before renameAgent's follow-up agent.list reaches React.
    // Exercise Escape against the renamed UI, rather than opening the dialog on its previous snapshot.
    assert.ok(await waitFor(async () => (await title.textContent()) === 'Округление вниз', 5000), 'окно не показало сохранённое название')
    assert.equal(await h.win.getByTestId('confirm-stop').count(), 0)

    // Названия не уникальны — в «Остановить ход?» рядом с названием стоит имя.
    await h.win.keyboard.press('Escape')
    const stop = h.win.getByTestId('confirm-stop')
    await stop.waitFor({ timeout: 3000 })
    assert.match((await stop.textContent()) ?? '', /Округление вниз \(eps\)/)
    await h.win.keyboard.press('Escape')
    await stop.waitFor({ state: 'detached', timeout: 3000 })

    // Стёр название — оно снято: в шапке и списке снова имя.
    await title.dblclick()
    await input.fill('')
    await input.press('Enter')
    assert.ok(await waitFor(async () => (await title.count()) === 1 && (await title.textContent()) === 'eps', 5000), 'название не снялось')
    assert.equal(await titleOf(), undefined)
    assert.equal(await h.win.getByTestId('conv-name').count(), 0)
    await c.request('agent.stop', { name: 'eps' })
    assert.ok(await waitFor(async () => (await statusOf('eps')) === 'interrupted', 10_000))
  })

  it('горячие клавиши: ⌘I прячет и показывает Inbox, ⌘1…9 выбирают беседы в видимом списке', async () => {
    assert.equal(await h.win.getByTestId('inbox').count(), 1)
    await h.win.keyboard.press('Meta+I')
    await h.win.getByTestId('inbox').waitFor({ state: 'detached', timeout: 3000 })
    await h.win.keyboard.press('Meta+I')
    await h.win.getByTestId('inbox').waitFor({ timeout: 3000 })
    const second = await h.win.locator('.chat-section [data-testid="agent-row"]').nth(1).getAttribute('data-agent')
    assert.ok(second, 'бесед меньше двух')
    await h.win.keyboard.press('Meta+2')
    await h.win.locator(`[data-testid="conversation"][data-agent="${second}"]`).waitFor({ timeout: 3000 })
  })

  it('справка по клавишам: ⌘/ и «?» в подвале открывают, Esc закрывает', async () => {
    await h.win.keyboard.press('Meta+Slash')
    const help = h.win.getByTestId('hotkeys-help')
    await help.waitFor({ timeout: 3000 })
    assert.match((await help.textContent()) ?? '', /Shift\+Enter/)
    await h.win.keyboard.press('Escape')
    await help.waitFor({ state: 'detached', timeout: 3000 })
    await h.win.getByTestId('open-help').click()
    await h.win.getByTestId('help-shortcuts').click()
    await help.waitFor({ timeout: 3000 })
    await h.win.keyboard.press('Escape')
    await help.waitFor({ state: 'detached', timeout: 3000 })
  })

  it('проекты: добавление и новая беседа в папке; единый список без вкладок, открепление не удаляет беседу', async () => {
    const dir = h.workDir('proj', { scenario: 'simple' })
    await h.stubPickFolder(dir)
    await h.win.getByTestId('add-project').click()
    const proj = h.win.locator(`[data-testid="project"][data-project="${dir}"]`)
    await proj.waitFor({ timeout: 5000 })
    assert.equal(await proj.getAttribute('data-pinned'), '1')
    await proj.hover()
    await proj.getByTestId('project-new-session').click()
    const dlg = h.win.getByTestId('draft')
    await dlg.waitFor({ timeout: 5000 })
    assert.equal(await dlg.getByTestId('draft-chip-folder').getAttribute('data-path'), dir, 'папка проекта не подставилась')
    await dlg.getByTestId('draft-input').fill('Привет')
    await dlg.getByTestId('draft-send').click()
    await dlg.waitFor({ state: 'detached', timeout: 10_000 })
    const row = h.win.locator('.chat-section [data-testid="agent-row"][data-agent="proj"]')
    await row.waitFor({ timeout: 10_000 })
    assert.equal(await row.getAttribute('aria-selected'), 'true', 'новая беседа выбрана в списке')
    assert.equal(await h.win.getByTestId('session-tab').count(), 0, 'второй навигации по тем же беседам нет')
    // Убрать проект из списка (меню «⋯» проекта) — сессия не теряется: её папка становится неявным проектом.
    await proj.hover()
    await proj.getByTestId('project-menu').click()
    await h.win.getByTestId('project-menu-list').getByTestId('project-unpin').click()
    assert.ok(await waitFor(async () => (await proj.getAttribute('data-pinned')) === '0', 5000), 'проект не открепился')
    assert.equal(await h.win.locator('.chat-section [data-testid="agent-row"][data-agent="proj"]').count(), 1)
  })

  it('меню сессии: правый клик → переименовать; «В архив» прячет в «Архив», «Вернуть» возвращает; Esc закрывает меню', async () => {
    const row = (): ReturnType<typeof h.win.locator> => h.win.locator('[data-testid="agent-row"][data-agent="proj"]')
    await row().click({ button: 'right' })
    const menu = h.win.getByTestId('session-menu-list')
    await menu.waitFor({ timeout: 3000 })
    await h.win.keyboard.press('Escape')
    await menu.waitFor({ state: 'detached', timeout: 3000 })

    await row().click({ button: 'right' })
    await menu.getByTestId('row-rename').click()
    const dlg = h.win.getByTestId('rename-dialog')
    await dlg.waitFor({ timeout: 3000 })
    await dlg.getByTestId('rename-dialog-input').fill('Проект из меню')
    await dlg.getByTestId('rename-dialog-input').press('Enter')
    await dlg.waitFor({ state: 'detached', timeout: 5000 })
    assert.ok(await waitFor(async () => ((await row().locator('.ag-name').textContent()) ?? '') === 'Проект из меню', 8000), 'название не сменилось')

    await row().hover()
    await row().getByTestId('row-menu').click()
    await menu.getByTestId('row-archive').click()
    const archive = h.win.getByTestId('archive-section')
    await archive.waitFor({ timeout: 8000 })
    assert.equal(await h.win.locator('.chat-section [data-testid="agent-row"][data-agent="proj"]').count(), 0, 'архивная сессия осталась в проекте')
    await archive.locator('.proj-h').click()
    await archive.locator('[data-testid="agent-row"][data-agent="proj"]').click({ button: 'right' })
    // После архивирования выбран другой чат: его отложенный reveal не должен закрыть
    // это меню, пока человек выбирает действие. До исправления меню исчезало до клика.
    await new Promise((resolve) => setTimeout(resolve, 300))
    await menu.getByTestId('row-unarchive').click()
    await archive.waitFor({ state: 'detached', timeout: 8000 })
    await h.win.locator('.chat-section [data-testid="agent-row"][data-agent="proj"]').waitFor({ timeout: 5000 })
  })

  it('закрыть окно посреди хода: ход дошёл без окна, после открытия история на месте', async () => {
    const dir = h.workDir('delta', { scenario: 'simple', hang: 2500 })
    await c.request('agent.start', { name: 'delta', kind: 'claude', cwd: dir })
    await select('delta')
    const box = h.win.getByTestId('composer')
    await box.fill('Реплика перед закрытием окна')
    await box.press('Enter')
    assert.ok(await waitFor(async () => (await statusOf('delta')) === 'working', 10_000))

    // Окно закрыто — демон и агент живут дальше: ход доходит до конца без окна.
    const win = await h.reopen(async () => {
      assert.ok(await waitFor(async () => (await statusOf('delta')) === 'idle', 15_000), 'ход не дошёл без окна')
    })
    assert.deepEqual(await h.app.evaluate(({ BrowserWindow }) => { const window = BrowserWindow.getAllWindows()[0]!; return { focusable: window.isFocusable(), focused: window.isFocused() } }), { focusable: false, focused: false }, 'reopened fixture window must also reject OS focus')
    assert.ok(await waitFor(async () => (await win.getAttribute('.app', 'data-conn')) === 'up', 20_000))
    await win.locator('[data-testid="agent-row"][data-agent="delta"]').click()
    assert.ok(await waitFor(async () => (await feedText(win)).includes('PULT'), 10_000), 'ответ не восстановился после открытия')
    assert.match(await feedText(win), /Реплика перед закрытием окна/)
    await h.shot('reopened')
  })
})

async function openFlowWorkspace(page: Page): Promise<FrameLocator> {
  await page.getByTestId('open-flows').click()
  const editor = page.frameLocator('[data-testid="flow-workspace"]')
  await editor.getByTestId('flow-run').waitFor()
  return editor
}

it('редактор флоу открывается из Пульта и выполняет пример', async () => {
  const h = await launch({ name: 'workflow-editor' })
  try {
    const editor = await openFlowWorkspace(h.win)
    assert.equal(h.app.windows().length, 1)
    if (!await editor.getByLabel('Название', { exact: true }).isVisible()) await editor.locator('#toggle-inspector').click()
    await editor.getByLabel('Название', { exact: true }).fill('Мой черновик флоу')
    await h.win.getByTestId('new-agent').first().click()
    await h.win.getByTestId('draft-input').waitFor()
    await openFlowWorkspace(h.win)
    assert.equal(await editor.getByLabel('Название', { exact: true }).inputValue(), 'Мой черновик флоу')
    await h.win.getByTestId('open-settings').click()
    for (const theme of ['dark', 'light']) {
      await h.win.locator('#appearance-theme').selectOption(theme)
      await editor.locator('html[data-theme="' + theme + '"]').waitFor({ state: 'attached' })
      const palette = (page: Page | FrameLocator) => page.locator('body').evaluate(() => {
        const css = getComputedStyle(document.body)
        return [css.getPropertyValue('--ground').trim(), css.getPropertyValue('--accent').trim(), css.fontFamily]
      })
      assert.deepEqual(await palette(editor), await palette(h.win))
    }
    await h.win.keyboard.press('Escape')
    if (!await h.win.getByTestId('flow-workspace').isVisible()) await openFlowWorkspace(h.win)
    await editor.getByRole('button', { name: /Запустить/ }).click()
    await editor.locator('#status').filter({ hasText: /^Готово$/ }).waitFor({ timeout: 15_000 })
    const runs = path.join(h.home, 'flows', 'runs')
    const journals = readdirSync(runs).filter(file => file.endsWith('.jsonl'))
    assert.equal(journals.length, 1)
    const events = readFileSync(path.join(runs, journals[0]!), 'utf8').trim().split('\n')
      .map(line => JSON.parse(line) as { nodeId?: string; status: string })
    assert.ok(events.some(event => event.nodeId && event.status === 'succeeded'))

    const rendererId = await h.app.evaluate(({ app, BrowserWindow }) => {
      process.once('SIGUSR2', () => app.emit('activate'))
      const [win] = BrowserWindow.getAllWindows()
      if (!win) throw Error('Не найдено окно редактора')
      const id = win.webContents.id
      win.webContents.forcefullyCrashRenderer()
      return id
    })
    const crashes = path.join(h.home, 'logs', 'app-crashes.jsonl')
    assert.ok(await waitFor(async () => existsSync(crashes) && readFileSync(crashes, 'utf8').trim().split('\n').some(line => {
      const record = JSON.parse(line)
      if (record.reason !== 'renderer') return false
      const detail = JSON.parse(record.detail)
      return detail.id === rendererId && typeof detail.reason === 'string' && typeof detail.exitCode === 'number'
    })), 'В файле нет причины падения процесса редактора')
    assert.ok(await waitFor(async () => h.win.isClosed()), 'После падения главное окно должно закрыться')
    const reopened = h.app.waitForEvent('window', { timeout: 15_000 })
    h.app.process().kill('SIGUSR2')
    const restored = await openFlowWorkspace(await reopened)
    const history = restored.getByRole('combobox', { name: 'История запусков' })
    await history.selectOption(journals[0]!.slice(0, -'.jsonl'.length))
    await restored.locator('#status').filter({ hasText: /^Готово$/ }).waitFor()
    assert.match(await restored.locator('#log').innerText(), /Результат/)
  } finally {
    await h.close()
  }
})

it('редактор флоу связывает ответ модели с ходом демона и завершает запуск при закрытом окне', async () => {
  const h = await launch({ name: 'workflow-model' })
  try {
    await h.win.locator('.app[data-conn="up"]').waitFor({ timeout: 20_000 })
    const client = await h.client()
    const name = 'workflow-model'
    await client.request('agent.start', { name, kind: 'claude', cwd: h.workDir(name, { scenario: 'demo-edit' }) })
    let editor = await openFlowWorkspace(h.win)
    const common = { inputType: 'any', outputType: 'any', y: 0 }
    const graph = {
      id: 'test-model', name: 'Тест модели',
      nodes: [
        { ...common, id: 'start', label: 'Старт', x: 0, kind: 'start', config: {} },
        { ...common, id: 'model', label: 'Ответ модели', x: 250, kind: 'model', outputType: 'string', config: { model: name, prompt: 'Ответь словом PULT' } },
      ],
      edges: [{ id: 'next', from: 'start', to: 'model', on: 'success' }],
    }
    await editor.locator('input[type=file]').setInputFiles({
      name: 'test-model.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(graph)),
    })
    const card = editor.getByRole('group', { name: 'Ответ модели', exact: true })
    await card.waitFor()
    assert.equal(await card.locator('.action-summary').textContent(), name + ' · Ответь словом PULT')
    await card.press('Enter')
    await editor.getByLabel('Промпт', { exact: true }).fill('Скажи PULT')
    assert.equal(await card.getAttribute('aria-description'), name + ' · Скажи PULT')
    assert.equal(await card.locator('.action-summary').textContent(), name + ' · Скажи PULT')
    await editor.getByRole('button', { name: /Запустить/ }).click()
    const pending = async () => (await client.request('perm.list', {}) as {pending: {id: string}[]}).pending
    assert.ok(await waitFor(async () => (await pending()).length === 1), 'Модель должна ждать разрешения')
    const [permission] = await pending()
    assert.ok(permission)
    const runs = path.join(h.home, 'flows', 'runs')
    const [file] = readdirSync(runs).filter(f => f.endsWith('.json'))
    assert.ok(file)
    const runId = file.slice(0, -5)
    const state = () => JSON.parse(readFileSync(path.join(runs, file), 'utf8'))
    assert.equal(state().status, 'running')
    const restored = await h.reopen(async () => {
      // Closing the window alone leaves the Electron main process alive on macOS.
      // Suspend it while the daemon completes the turn to verify execution ownership.
      const shell = h.app.process()
      assert.equal(shell.kill('SIGSTOP'), true)
      try {
        await client.request('perm.resolve', {id: permission.id, decision: 'allow', scope: 'once'})
        assert.ok(await waitFor(() => state().status === 'succeeded', 15000), 'Демон не завершил флоу без Electron')
      } finally {
        shell.kill('SIGCONT')
      }
    })
    await restored.locator('.app[data-conn="up"]').waitFor()
    editor = await openFlowWorkspace(restored)
    await editor.getByRole('combobox', {name:'История запусков'}).selectOption(runId)
    await editor.locator('#status').filter({ hasText: /^Готово$|^Ошибка$/ }).waitFor({ timeout: 20_000 })
    const log = await editor.locator('#log').innerText()
    assert.equal(await editor.locator('#status').innerText(), 'Готово', log)
    const reply = await client.request('agent.wait', { name, until: ['idle','done'], timeoutMs: 3000 }) as { turnId?: string; text?: string }
    assert.ok(reply.turnId && reply.text?.includes('99 %'))
    assert.ok(log.includes(reply.turnId), 'Журнал запуска должен указывать тот же ход, что и демон')
    assert.equal(state().output, reply.text)
    const events = (await client.request('events.tail', {since:0, sessionId:name}) as {events: Ev[]}).events
    assert.equal(events.filter(event => event.kind === 'message.user').length, 1, 'Шаг модели запущен повторно')
    const recorded = readFileSync(path.join(runs, runId + '.jsonl'), 'utf8').trim().split('\n')
      .map(line => JSON.parse(line)).filter(event => event.nodeId === 'model' && event.status === 'succeeded')
    assert.equal(recorded.length, 1, 'История должна содержать одну успешную попытку модели')
  } finally {
    await h.close()
  }
})

it('редактор флоу запускает параллельные ветки и передаёт ошибку через отдельный выход', async () => {
  const h = await launch({ name: 'workflow-parallel' })
  try {
    await h.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setSize(1024, 642))
    await h.win.locator('.app[data-conn="up"]').waitFor()
    const editor = await openFlowWorkspace(h.win)
    const block = (id: string, kind: string, x: number, config: Record<string, unknown> = {}) =>
      ({ id, label: id, kind, x, y: 0, inputType: 'any', outputType: 'any', config })
    const child = (id: string, succeeds: boolean) => ({
      id, name: id,
      nodes: [block('input', 'start', 0), succeeds ? block('value', 'constant', 250, { value: id }) : block('value', 'fail', 250, { message: 'fixture failure' })],
      edges: [{ id: 'next', from: 'input', to: 'value', on: 'success' }],
    })
    const parent = {
      id: 'parent', name: 'parent',
      nodes: [block('launch', 'start', 0), block('recover', 'constant', 550, { value: 'handled' })],
      edges: [],
    }
    await editor.locator('body').evaluate(async (_body, graphs) => {
      const bridge = (window.parent as unknown as { pultFlows: { request(method: string, route: string, body: unknown): Promise<unknown> } }).pultFlows
      for (const graph of graphs) await bridge.request('PUT', '/api/library', graph)
    }, [child('alpha', true), child('beta', true), child('broken', false), parent])
    await editor.locator('body').evaluate(() => location.reload())
    await editor.locator('#library').selectOption('parent')
    if (!await editor.locator('#kinds').isVisible()) await editor.locator('#toggle-palette').click()
    await editor.locator('#kinds').getByRole('button', { name: 'Параллельно' }).click()
    const add = editor.getByRole('button', { name: 'Добавить ветку' })
    for (const [index, name] of ['alpha', 'beta'].entries()) {
      await add.click()
      await editor.getByLabel('Ветка ' + (index + 1)).selectOption(name)
    }
    const parallel = editor.getByRole('group', { name: 'Параллельно', exact: true })
    await editor.getByRole('group', { name: 'launch' }).locator('.socket.out').first().click()
    await parallel.locator('.socket.in').click()
    await parallel.locator('.socket.error').click()
    await editor.getByRole('group', { name: 'recover' }).locator('.socket.in').click()
    assert.equal(await editor.getByLabel('Исход').inputValue(), 'error')
    async function run(): Promise<unknown> {
      const runs = path.join(h.home, 'flows', 'runs')
      const before = new Set(readdirSync(runs))
      await editor.getByTestId('flow-run').click()
      let result: { status: string; error?: string; output?: unknown } | undefined
      assert.ok(await waitFor(async () => {
        const fresh = readdirSync(runs).find(f => f.endsWith('.json') && !before.has(f))
        if (!fresh) return false
        result = JSON.parse(readFileSync(path.join(runs, fresh), 'utf8'))
        return result?.status !== 'running'
      }))
      assert.equal(result?.status, 'succeeded', result?.error)
      await editor.getByTestId('flow-run-status').filter({ hasText: 'Готово' }).waitFor()
      return result?.output
    }
    assert.deepEqual(await run(), ['alpha', 'beta'])
    await parallel.press('Enter')
    await editor.getByLabel('Ждать').selectOption('first')
    assert.ok(['alpha', 'beta'].includes(String(await run())))
    await editor.getByLabel('Ждать').selectOption('all')
    await editor.getByLabel('Ветка 2').selectOption('broken')
    assert.equal(await run(), 'handled')
    assert.match(await editor.locator('#log').innerText(), /fixture failure/)

    const target = path.join(h.home, 'export.json')
    await h.app.evaluate(({ session }, dest) => {
      session.defaultSession.once('will-download', (_event, item) => {
        item.setSavePath(dest)
        item.once('done', (_event, state) => {
          Reflect.set(globalThis, 'pultFlowExportState', state)
        })
      })
    }, target)
    await editor.getByRole('button', { name: 'Экспорт' }).click()
    let exportState: string | undefined
    assert.ok(await waitFor(async () => {
      exportState = await h.app.evaluate(() => Reflect.get(globalThis, 'pultFlowExportState') as string | undefined)
      return exportState !== undefined
    }), 'Electron не сообщил о завершении экспорта')
    assert.equal(exportState, 'completed')
    const saved = JSON.parse(readFileSync(target, 'utf8'))
    assert.ok(saved.edges.some((e: { on: string; to: string }) => e.on === 'error' && e.to === 'recover'))
    assert.deepEqual(saved.nodes.find((n: { kind: string }) => n.kind === 'parallel').config.branches, ['alpha', 'broken'])
  } finally {
    await h.close()
  }
})

it('история флоу сохраняет выбранную попытку и настройки обеих одноимённых веток', async () => {
  const h = await launch({ name: 'workflow-attempt-history' })
  try {
    await h.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setSize(1024, 642))
    const editor = await openFlowWorkspace(h.win)
    const node = (id: string, label: string, kind: string, config = {}) =>
      ({id, label, kind, config, x: id === 'start' ? 0 : 240, y: 0, inputType: 'any', outputType: 'any'})
    const child = {
      id: 'check', name: 'Проверка', nodes: [
        node('start', 'Вход', 'start'),
        node('verify', 'Тест сборки', 'fail', {message: 'fixture v1', retries: 1, delayMs: 6000}),
      ], edges: [{id: 'next', from: 'start', to: 'verify', on: 'success'}],
    }
    const parent = {
      id: 'root', name: 'Проверить дважды', nodes: [
        node('start', 'Вход', 'start'),
        node('branches', 'Две проверки', 'parallel', {branches: [child.id, child.id], onBranchError: 'continue'}),
      ], edges: [{id: 'next', from: 'start', to: 'branches', on: 'success'}],
    }
    const saveChild = async (flow: typeof child) => editor.locator('body').evaluate(async (_, recipe) => {
      const bridge = (window.parent as unknown as {pultFlows: {request(m: string, p: string, body: unknown): Promise<unknown>}}).pultFlows
      await bridge.request('PUT', '/api/library', recipe)
    }, flow)
    await saveChild(child)
    await editor.locator('input[type=file]').setInputFiles({
      name: 'root.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(parent)),
    })
    await editor.getByRole('group', {name: 'Две проверки', exact: true}).waitFor()
    await editor.locator('#save').click()
    await editor.locator('#library option[value="root"]').waitFor({state: 'attached'})
    await editor.getByTestId('flow-run').click()
    const picker = editor.locator('#attempt-picker')
    const attempts = picker.locator('option').filter({hasText: 'Тест сборки'})
    await attempts.nth(1).waitFor({state: 'attached'})
    const labels = await attempts.allTextContents()
    assert.notEqual(labels[0], labels[1], 'одинаковые шаги должны показывать разные ветки')
    const id = await attempts.nth(1).getAttribute('value')
    assert.ok(id)
    const snapshot = editor.locator('#run-snapshot')
    await snapshot.locator(':scope > summary').press('Enter')
    await snapshot.getByRole('button', {name: 'Тест сборки', exact: true}).press('Enter')
    assert.equal(await picker.inputValue(), id)
    const detail = editor.locator('#attempt-detail')
    await detail.filter({hasText: 'fixture v1'}).waitFor()
    await editor.getByTestId('flow-run-status').filter({hasText: 'Готово'}).waitFor({timeout: 20000})
    assert.equal(await picker.inputValue(), id, 'окончание повтора не должно уводить с первой попытки')
    assert.equal(await attempts.count(), 4)
    const runs = readdirSync(path.join(h.home, 'flows', 'runs')).filter(f => f.endsWith('.json'))
    assert.equal(runs.length, 1)
    child.nodes[1]!.config = {message: 'fixture v2'}
    await saveChild(child)
    await editor.locator('body').evaluate(() => location.reload())
    const history = editor.getByRole('combobox', {name: 'История запусков'})
    const runId = runs[0]!.slice(0, -5)
    await history.selectOption(runId)
    await picker.selectOption(id)
    assert.match(await detail.innerText(), /fixture v1/)
    assert.doesNotMatch(await detail.innerText(), /fixture v2/)
    await editor.locator('#new').click()
    assert.equal(await history.inputValue(), '')
    await history.selectOption(runId)
    await picker.selectOption(id)
    await detail.filter({hasText: 'fixture v1'}).waitFor()
    await history.selectOption('')
    assert.equal(await detail.isVisible(), false)
    assert.equal(await editor.locator('#log').innerText(), '')
  } finally {
    await h.close()
  }
})
