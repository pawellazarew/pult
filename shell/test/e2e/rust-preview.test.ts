import assert from 'node:assert/strict'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { launch, REPO, waitFor } from './harness.js'
import type { Harness } from './harness.js'

const rustBinary = process.env['PULT_RUST_BIN']

test('Rust preview starts from the window and shows a new Codex conversation', { skip: !rustBinary, timeout: 45_000 }, async () => {
  const scratch = mkdtempSync('/tmp/pult-window-')
  const home = join(scratch, 'home')
  const account = join(scratch, 'account')
  const project = join(scratch, 'project')
  const bin = join(scratch, 'bin')
  const codex = join(bin, 'codex')
  const fixtures = join(REPO, 'rust/tests/fixtures')
  let h: Harness | undefined
  try {
    for (const dir of [home, account, join(account, 'native'), project, bin]) mkdirSync(dir, { mode: 0o700 })
    copyFileSync(join(fixtures, 'codex_daemon.py'), codex)
    chmodSync(codex, 0o700)
    copyFileSync(join(fixtures, 'codex_worker.py'), join(bin, 'codex_worker.py'))
    h = await launch({
      name: 'rust-preview',
      home,
      env: {
        HOME: account, PULT_RUST_PREVIEW: '1', PULT_RUST_BIN: rustBinary!,
        PULT_CODEX_BIN: codex, PULT_CURL_BIN: join(fixtures, 'curl_loc_fi.sh'),
      },
    })
    const { win } = h
    win.setDefaultTimeout(5000)
    assert.ok(await waitFor(async () => await win.getAttribute('.app', 'data-conn') === 'up'))
    const status = await win.evaluate(() => window.pult?.call('daemon.status')) as { backend: string; pid: number }
    assert.equal(status.backend, 'rust')
    assert.equal(status.pid, h.daemonPid())

    writeFileSync(h.paths.config, JSON.stringify({ network: { guard: { mode: 'allow', countries: ['FI'] } } }), { mode: 0o600 })
    await win.keyboard.press('Meta+N')
    const draft = win.getByTestId('draft')
    await draft.waitFor()
    await h.stubPickFolder(project)
    await draft.getByTestId('draft-chip-folder').click()
    await win.getByTestId('draft-folder-other').click()
    await draft.getByTestId('draft-chip-model').click()
    await win.locator('[data-testid="draft-model-item"][data-value="codex:"]').click()
    await draft.getByTestId('draft-chip-access').click()
    await win.locator('[data-testid="draft-access-item"][data-value="read-only"]').click()
    await draft.getByTestId('draft-input').fill('Rust window smoke')
    await draft.getByTestId('draft-input').press('Enter')

    const conversation = win.getByTestId('conversation')
    await conversation.getByText('done', { exact: true }).waitFor()
    await h.reopen()
    h.win.setDefaultTimeout(5000)
    await h.win.getByTestId('agent-row').click()
    await h.win.getByTestId('conversation').getByText('done', { exact: true }).waitFor()
    assert.equal(h.daemonPid(), status.pid)
  } finally {
    await h?.close()
    rmSync(scratch, { recursive: true, force: true })
  }
})
