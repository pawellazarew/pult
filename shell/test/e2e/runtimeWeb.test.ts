import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { Server, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, describe, it } from 'node:test'
import { launch, waitFor } from './harness.js'
import type { Harness } from './harness.js'
import type { RuntimeResult } from '../../../src/runtimes/types.js'

describe('runtime web: user and agent share one isolated browser page', () => {
  let h: Harness
  let server: Server
  let url: string
  const slowAssets = new Set<ServerResponse>()
  const perform = async (action: string, input: Record<string, unknown> = {}): Promise<RuntimeResult> => {
    const c = await h.client()
    return await c.request('runtime.perform', { sessionId: 'web-test', targetId: 'web:web-test', action, input }) as RuntimeResult
  }
  before(async () => {
    server = createServer((req, res) => {
      if (req.url === '/slow-asset') {
        res.writeHead(200, { 'Content-Type': 'image/png' })
        res.flushHeaders()
        slowAssets.add(res)
        res.once('close', () => slowAssets.delete(res))
        return
      }
      if (req.url === '/waiting-for-asset') {
        res.writeHead(200, { 'Content-Type': 'text/html' })
        res.end('<!doctype html><title>DOM ready</title><h1>Page can be inspected</h1><img src="/slow-asset">')
        return
      }
      if (req.url === '/redirect-to-slow-page') { res.writeHead(302, { Location: '/waiting-for-asset' }); res.end(); return }
      if (req.url === '/connection-lost') { req.socket.destroy(); return }
      if (req.url === '/redirect') { res.writeHead(302, { Location: 'file:///etc/passwd' }); res.end(); return }
      res.writeHead(200, { 'Content-Type': 'text/html' })
      res.end('<!doctype html><title>Shared preview</title><h1>Preview test</h1><input aria-label="Message"><button onclick="document.querySelector(\'output\').textContent=\'Clicked by agent\'">Change</button><output>Ready</output><script>window.probe={pult:typeof window.pult,node:typeof require,process:typeof process};console.log("runtime-console-proof")</script>')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
    h = await launch({ name: 'runtime-web' })
    assert.ok(await waitFor(async () => await h.win.getAttribute('.app', 'data-conn') === 'up', 20_000))
    const c = await h.client()
    await c.request('agent.start', { name: 'web-test', kind: 'claude', cwd: h.workDir('web-test') })
    assert.ok(await waitFor(async () => {
      const found = await c.request('runtime.discover', { sessionId: 'web-test' }) as { targets?: Array<{ kind: string; state: string }> }
      return found.targets?.some((target) => target.kind === 'web' && target.state === 'ready') === true
    }))
  })
  after(async () => { await h?.close(); await new Promise<void>((resolve) => server?.close(() => resolve())) })

  it('agent reads the user input from the same WebContents, clicks, captures hidden page', async () => {
    await perform('attach', { url })
    await h.win.getByTestId('runtime-panel').waitFor()
    assert.equal(await h.win.getByTestId('action-error').count(), 0, 'runtime attachment should refresh newly created sessions before navigating')
    // Read the exact app-owned WebContentsView, not a second page with the same URL.
    await h.app.evaluate(async ({ webContents }, base) => {
      const wc = webContents.getAllWebContents().find((item) => item.getURL() === base)
      if (!wc) throw new Error('Shared contents not found')
      await wc.executeJavaScript('document.querySelector("input").value = "manual-same-target-proof";document.querySelector("input").dispatchEvent(new Event("input",{bubbles:true}))')
    }, url)
    const snapshot = await perform('inspect')
    assert.match(snapshot.text ?? '', /manual-same-target-proof/)
    const button = (snapshot['nodes'] as Array<{ ref: string; role: string; name: string }>).find((node) => node.role === 'button' && node.name === 'Change')
    assert.ok(button)
    await perform('tap', { ref: button.ref })
    assert.ok(await waitFor(async () => /Clicked by agent/.test((await perform('inspect')).text ?? '')))
    await h.win.evaluate(async () => { await window.pult!.runtimeView!('web-test', null) })
    const image = await perform('screenshot')
    assert.equal(image.image?.mimeType, 'image/jpeg')
    assert.ok(Number(image['coordinateWidth']) > 0 && Number(image['coordinateHeight']) > 0)
    assert.ok(Number(image['width']) > 0 && Number(image['height']) > 0)
    assert.ok(image.image && Buffer.from(image.image.data, 'base64').length > 500)
    assert.ok((image.image?.data.length ?? 0) < 530_001)
    const logs = await perform('logs')
    assert.match(logs.text ?? '', /runtime-console-proof/)
    // Capture the user's agent-observation mode: its DOM image is the SAME native contents.
    await h.win.getByTestId('runtime-control').click()
    await h.win.getByTestId('runtime-screen').locator('img').waitFor()
    assert.ok(await waitFor(async () => await h.win.getByTestId('runtime-screen').locator('img').evaluate((el) => (el as HTMLImageElement).naturalWidth > 0)))
    await h.screen('runtime-web-shared-preview')
    await h.win.getByTestId('runtime-control').click()
    await h.win.evaluate(async () => { await window.pult!.runtimeView!('web-test', null) })
  })

  it('untrusted page has no Pult bridge or Node, cannot navigate to files or open popups', async () => {
    const proof = await h.app.evaluate(async ({ webContents }, base) => {
      const wc = webContents.getAllWebContents().find((item) => item.getURL() === base)!
      return await wc.executeJavaScript('window.probe') as { pult: string; node: string; process: string }
    }, url)
    assert.deepEqual(proof, { pult: 'undefined', node: 'undefined', process: 'undefined' })
    for (const destination of ['app://pult/index.html', 'file:///etc/passwd', 'javascript:alert(1)', 'data:text/html,hello']) {
      await assert.rejects(perform('navigate', { url: destination }))
    }
    await h.app.evaluate(async ({ webContents }, base) => {
      const wc = webContents.getAllWebContents().find((item) => item.getURL() === base)!
      await wc.executeJavaScript('window.open("https://example.com");location.href="file:///etc/passwd"')
    }, url)
    assert.equal((await perform('inspect'))['url'], url)
    assert.equal(await h.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length), 1)
    const c = await h.client()
    const events = await c.request('events.tail', { limit: 1000 })
    assert.ok(!JSON.stringify(events).includes('image/jpeg'), 'screenshots must not enter the durable journal')
    await perform('detach')
  })
  it('opens a blank web target before the user chooses a URL', async () => {
    await perform('attach')
    assert.equal((await perform('inspect'))['url'], 'about:blank')
    await perform('navigate', { url })
    assert.equal((await perform('inspect'))['url'], url)
    await perform('detach')
  })

  it('reusing a removed session name creates new browser contents and storage', async () => {
    await perform('attach', { url })
    const oldId = await h.app.evaluate(async ({ webContents }, base) => {
      const wc = webContents.getAllWebContents().find((item) => item.getURL() === base)!
      await wc.executeJavaScript('document.cookie="runtimeProof=old;path=/";localStorage.setItem("runtimeProof","old")')
      return wc.id
    }, url)
    const c = await h.client()
    await c.request('agent.rm', { name: 'web-test' })
    await c.request('agent.start', { name: 'web-test', kind: 'claude', cwd: h.workDir('web-test') })
    await perform('attach', { url })
    const fresh = await h.app.evaluate(async ({ webContents }, base) => {
      const wc = webContents.getAllWebContents().find((item) => item.getURL() === base)!
      const storage = await wc.executeJavaScript('({cookie:document.cookie,local:localStorage.getItem("runtimeProof")})') as { cookie: string; local: string | null }
      return { id: wc.id, ...storage }
    }, url)
    assert.notEqual(fresh.id, oldId)
    assert.ok(!fresh.cookie.includes('runtimeProof'))
    assert.equal(fresh.local, null)
    await perform('detach')
  })

  it('lets the agent use the main document while an image is still loading', async () => {
    const target = new URL('/redirect-to-slow-page', url).href
    let page: RuntimeResult | undefined
    const navigation = perform('attach', { url: target }).then(result => { page = result })
    // The test owns the stalled response and releases it even when the assertion fails.
    void navigation.catch(() => {})
    try {
      assert.ok(await waitFor(async () => slowAssets.size > 0), 'the page requested its image')
      assert.ok(await waitFor(async () => page !== undefined, 3_000), 'attach should finish without the image')
      assert.equal(page?.['url'], new URL('/waiting-for-asset', url).href)
      assert.match((await perform('inspect')).text ?? '', /Page can be inspected/)
      assert.ok(slowAssets.size > 0, 'the image is still loading')
    } finally {
      for (const response of slowAssets) response.end()
      await navigation
      await perform('detach')
    }
  })

  it('reports a main-document network error and allows the browser to attach again', async () => {
    await assert.rejects(perform('attach', { url: new URL('/connection-lost', url).href }), /ERR_EMPTY_RESPONSE|ERR_CONNECTION_RESET/)
    await perform('attach', { url })
    assert.match((await perform('inspect')).text ?? '', /Preview test/)
    await perform('detach')
  })

  it('keeps the active chat when another chat attaches a browser', async () => {
    const client = await h.client()
    await client.request('agent.start', { name: 'other-chat', kind: 'claude', cwd: h.workDir('other-chat') })
    const select = (name: string) => h.win.locator(`[data-testid="agent-row"][data-agent="${name}"]`).click()
    const activeChat = h.win.locator('[data-testid="conversation"][data-agent="other-chat"]')
    const browserChat = h.win.locator('[data-testid="conversation"][data-agent="web-test"]')
    const panel = h.win.getByTestId('runtime-panel')
    await select('web-test')
    await browserChat.waitFor()
    if (await panel.isVisible()) await h.win.getByTestId('toggle-runtime').click()
    await panel.waitFor({ state: 'hidden' })
    await select('other-chat')
    await activeChat.waitFor()
    const cursor = await h.win.evaluate(() => Math.max(0, ...window.__pultDebug!.eventIds()))
    await perform('attach', { url })
    const { events } = await client.request('events.tail', { since: cursor, sessionId: 'web-test' }) as {
      events: Array<{ id: number; kind: string; data: { state?: string } }>
    }
    const attached = events.find(event => event.kind === 'runtime.changed' && event.data.state === 'attached')
    assert.ok(attached)
    assert.ok(await waitFor(() => h.win.evaluate((id) => window.__pultDebug!.eventIds().includes(id), attached.id)))
    // Let the renderer process the queued panel update.
    await h.win.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    assert.equal(await activeChat.isVisible(), true, 'background browser must not switch chats')
    assert.equal(await panel.isVisible(), false)

    await select('web-test')
    await browserChat.waitFor()
    await panel.waitFor()
    await select('other-chat')
    await activeChat.waitFor()
    await panel.waitFor({ state: 'hidden' })

    await select('web-test')
    await panel.waitFor()
    const visibleNativeView = () => h.app.evaluate(({ BrowserWindow }, address) => {
      const [win] = BrowserWindow.getAllWindows()
      return win?.contentView.children.some(view => 'webContents' in view
        && (view as import('electron').WebContentsView).webContents.getURL() === address && view.getVisible()) ?? false
    }, url)
    await h.win.getByTestId('runtime-expand').click()
    await client.request('runtime.takeover', { sessionId: 'web-test', targetId: 'web:web-test' })
    assert.ok(await waitFor(visibleNativeView), 'native browser is visible in the owning chat')

    const presentation = await h.app.evaluate(async ({ BrowserWindow }, address) => {
      const [win] = BrowserWindow.getAllWindows()
      const view = win!.contentView.children.find(child => 'webContents' in child
        && (child as import('electron').WebContentsView).webContents.getURL() === address) as import('electron').WebContentsView
      const wc = view.webContents
      wc.focus()
      await wc.executeJavaScript('document.querySelector("input").focus()')
      const changes: boolean[] = []
      const setVisible = view.setVisible
      view.setVisible = (value) => { changes.push(value); setVisible.call(view, value) }
      try {
        await win!.webContents.executeJavaScript(`(() => {
          const slot = document.querySelector('[data-testid="runtime-screen"]')
          const rect = slot.getBoundingClientRect()
          return window.pult.runtimeView('web-test', {
            x: Math.round(rect.left + slot.clientLeft), y: Math.round(rect.top + slot.clientTop),
            width: slot.clientWidth, height: slot.clientHeight
          })
        })()`)
        await wc.insertText('kept focus')
        const input = await wc.executeJavaScript('document.querySelector("input").value') as string
        return { changes, input }
      } finally { view.setVisible = setVisible }
    }, url)
    assert.ok(!presentation.changes.includes(false), 'laying out the live browser must not hide it during manual input')
    assert.equal(presentation.input, 'kept focus')

    // The expanded browser is modal. An explicit session link can still switch chats.
    await h.app.evaluate(({ app }) => {
      (app as unknown as { emit(event: string, ...args: unknown[]): boolean }).emit('open-url', { preventDefault() {} }, 'pult://session/other-chat')
    })
    await activeChat.waitFor()
    await panel.waitFor({ state: 'hidden' })
    assert.ok(await waitFor(async () => !await visibleNativeView()), 'no native browser overlay is left in the original chat')
    await perform('detach')
  })

})
