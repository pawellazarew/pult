import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { build } from 'esbuild'
import { launch, REPO, waitFor } from './harness.js'
import type { Harness } from './harness.js'
import type { Page } from 'playwright-core'

describe('dictation: browser capture and draft lifecycle', () => {
  let h: Harness
  let page: Page
  before(async () => {
    h = await launch({ name: 'dictation' })
    const window = h.app.waitForEvent('window')
    await h.app.evaluate(async ({ BrowserWindow }) => {
      const win = new BrowserWindow({ width: 850, height: 650, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } })
      await win.loadURL('about:blank')
    })
    page = await window
    const bundle = await build({ stdin: { contents: `
      import React, { useState } from 'react';
      import { createRoot } from 'react-dom/client';
      import { Dictation, DictationPreview } from './ui/src/components/Dictation.tsx';
      import { appendDictation } from './ui/src/model/speech.ts';
      const base = document.createElement('base');
      base.href = 'app://pult/';
      document.head.append(base);
      let delayed = false, resolveText, resolveWorklet;
      window.testSpeech = { stopped: 0, requests: 0, cancel: 0, ready: true, delay: () => delayed = true, finish: () => { delayed = false; resolveText?.('голосом') },
        audio: (frames, level) => { for (let i = 0; i < frames; i++) port.onmessage({ data: new Float32Array(320).fill(level) }) },
        delayWorklet: false, workletPending: false, loadWorklet: () => resolveWorklet?.() };
      window.pult = { speech: {
        status: async () => ({ runtime: true, ready: window.testSpeech.ready, downloading: false, received: 0, total: 148000000 }),
        prepare: async () => {}, install: async () => { window.testSpeech.ready = true },
        cancel: async () => { window.testSpeech.cancel++ },
        analysisModels: async () => ['test-text:latest'],
        analyze: async (model, text) => {
          window.testSpeech.analysis = { model, text };
          if (window.testSpeech.failAnalysis) throw new Error('Analysis unavailable');
          return 'Голосом.';
        },
        transcribe: async (_wav, _language, model) => { window.testSpeech.recognitionModel = model; window.testSpeech.requests++; if (delayed) return new Promise(r => resolveText = r); return 'голосом' }
      }};
      const tracks = () => [{ label: 'MacBook Microphone', stop: () => { window.testSpeech.stopped++ }, onended: null }];
      Object.defineProperty(navigator, 'mediaDevices', { value: {
        getUserMedia: async () => { const t = tracks(); return { getTracks: () => t, getAudioTracks: () => t } },
        enumerateDevices: async () => [{ kind: 'audioinput', deviceId: 'mac', label: 'MacBook Microphone' }],
        addEventListener() {}, removeEventListener() {}
      }});
      let port;
      window.AudioWorkletNode = class {
        port = { onmessage: null, postMessage: () => queueMicrotask(() => this.port.onmessage({ data: 'flushed' })), close() {} };
        constructor() { port = this.port }
        connect() {}
        disconnect() {}
      };
      window.AudioContext = class {
        audioWorklet = { addModule: async () => {
          if (window.testSpeech.delayWorklet) {
            window.testSpeech.workletPending = true;
            await new Promise(resolve => resolveWorklet = resolve);
            window.testSpeech.workletPending = false;
          }
        } };
        createMediaStreamSource() { return { connect() {}, disconnect() {} } }
        resume = async () => {};
        close = async () => {};
      };
      function App() {
        const [draft, setDraft] = useState('Мой текст'); const [busy, setBusy] = useState(false); const [session, setSession] = useState(0); const [segments, setSegments] = useState([]);
        return <><textarea data-testid="draft" value={draft} onChange={e => setDraft(e.target.value)} /><button data-testid="send" disabled={busy}>Отправить</button><button data-testid="switch" onClick={() => setSession(s => s + 1)}>Смена</button><DictationPreview segments={segments}/><Dictation key={session} disabled={false} onBusy={setBusy} onPreview={setSegments} onText={t => setDraft(d => appendDictation(d, t))}/></>;
      }
      document.body.innerHTML = '<div id="root"></div>'; createRoot(document.getElementById('root')).render(<App/>);
    `, resolveDir: REPO, loader: 'tsx' }, bundle: true, write: false, outfile: '/tmp/pult-dictation-harness.js', platform: 'browser', format: 'iife', jsx: 'automatic' })
    await page.addScriptTag({ content: bundle.outputFiles[0].text })
    await page.getByTestId('dictation-toggle').waitFor()
  })
  after(async () => {
    await h?.app.evaluate(({ BrowserWindow }) => {
      for (const win of BrowserWindow.getAllWindows()) if (win.webContents.getURL() === 'about:blank') win.destroy()
    }).catch(() => {})
    await h?.close()
  })
  it('shows phrases while recording, drains the tail and preserves the edited draft', async () => {
    await page.getByTestId('dictation-toggle').click()
    await page.getByRole('button', { name: 'Завершить диктовку' }).waitFor()
    assert.equal(await page.getByTestId('send').isDisabled(), true)
    await page.getByTestId('draft').fill('Допечатал')
    await page.evaluate(() => {
      const speech = (window as any).testSpeech
      speech.audio(80, 0.1)
      speech.audio(25, 0)
    })
    await page.getByTestId('dictation-preview').getByText('голосом').waitFor()
    assert.equal(await page.getByTestId('draft').inputValue(), 'Допечатал')
    assert.equal(await page.getByTestId('send').isDisabled(), true)
    assert.equal(await page.evaluate(() => (window as any).testSpeech.stopped), 1)
    await page.evaluate(() => (window as any).testSpeech.audio(30, 0.1))
    await page.getByTestId('dictation-toggle').click()
    assert.ok(await waitFor(async () => await page.getByTestId('draft').inputValue() === 'Допечатал голосом голосом'))
    assert.equal(await page.getByTestId('dictation-preview').count(), 0)
    assert.ok(await waitFor(() => page.getByTestId('send').isEnabled()))
    assert.equal(await page.evaluate(() => (window as any).testSpeech.stopped), 2)
  })
  it('ordinary Space release does not end click recording; Escape discards it', async () => {
    await page.getByTestId('dictation-toggle').click()
    await page.getByRole('button', { name: 'Завершить диктовку' }).waitFor()
    await page.getByTestId('draft').focus()
    await page.keyboard.press('Space')
    assert.equal(await page.getByRole('button', { name: 'Завершить диктовку' }).count(), 1)
    const editedDraft = await page.getByTestId('draft').inputValue()
    await page.evaluate(() => (window as any).testSpeech.audio(250, 0.1))
    await page.getByTestId('dictation-preview').waitFor()
    await page.keyboard.press('Escape')
    assert.ok(await waitFor(() => page.getByTestId('send').isEnabled()))
    assert.equal(await page.getByTestId('dictation-preview').count(), 0)
    assert.equal(await page.getByTestId('draft').inputValue(), editedDraft)
    assert.equal(await page.evaluate(() => (window as any).testSpeech.requests), 3)
    await page.getByTestId('draft').fill('Допечатал голосом')
  })
  it('push-to-talk ends on release and session switch discards a late transcript', async () => {
    await page.evaluate(() => (window as any).testSpeech.delay())
    await page.keyboard.down('Control'); await page.keyboard.down('Shift'); await page.keyboard.down('Space')
    await page.getByRole('button', { name: 'Завершить диктовку' }).waitFor()
    await page.evaluate(() => (window as any).testSpeech.audio(30, 0.1))
    await page.keyboard.up('Space'); await page.keyboard.up('Shift'); await page.keyboard.up('Control')
    assert.ok(await waitFor(async () => await page.evaluate(() => (window as any).testSpeech.requests) === 4))
    await page.getByTestId('switch').click()
    await page.evaluate(() => (window as any).testSpeech.finish())
    assert.equal(await page.getByTestId('draft').inputValue(), 'Допечатал голосом')
    assert.ok(await waitFor(() => page.getByTestId('send').isEnabled()))
  })
  it('releases the microphone if Escape arrives while capture is loading', async () => {
    const stopped = await page.evaluate(() => {
      const speech = (window as any).testSpeech
      speech.delayWorklet = true
      return speech.stopped
    })
    await page.getByTestId('dictation-toggle').click()
    assert.ok(await waitFor(() => page.evaluate(() => (window as any).testSpeech.workletPending)))
    await page.keyboard.press('Escape')
    assert.ok(await waitFor(() => page.getByTestId('send').isEnabled()))
    assert.equal(await page.evaluate(() => (window as any).testSpeech.stopped), stopped + 2)
    await page.evaluate(() => {
      const speech = (window as any).testSpeech
      speech.delayWorklet = false
      speech.loadWorklet()
    })
    assert.ok(await waitFor(() => page.getByRole('button', { name: 'Диктовать сообщение' }).isEnabled()))
  })
  it('loads the shipped worklet under the app CSP and flushes real Chromium PCM', async () => {
    const result = await h.win.evaluate(async () => {
      const context = new AudioContext({ sampleRate: 16_000 })
      const oscillator = context.createOscillator()
      try {
        await context.audioWorklet.addModule(new URL('dictation-worklet.js', document.baseURI).href)
        const node = new AudioWorkletNode(context, 'pult-dictation')
        oscillator.connect(node).connect(context.destination)
        const chunks: Float32Array[] = []
        const flushed = new Promise<void>((resolve, reject) => {
          const timeout = setTimeout(() => reject(new Error('Worklet produced no audio')), 5_000)
          node.port.onmessage = ({ data }) => {
            if (data === 'flushed') { clearTimeout(timeout); resolve(); return }
            chunks.push(data)
            if (chunks.length === 2) node.port.postMessage('flush')
          }
        })
        oscillator.start()
        await context.resume()
        await flushed
        node.port.close()
        node.disconnect()
        return { rate: context.sampleRate, count: chunks.length, valid: chunks.every((c) => c instanceof Float32Array && c.length > 0 && c.length <= 320) }
      } finally { oscillator.disconnect(); await context.close() }
    })
    assert.equal(result.rate, 16_000)
    assert.ok(result.count >= 2 && result.valid)
  })
  it('missing model opens a concrete download proposal without recording', async () => {
    await page.evaluate(() => { (window as any).testSpeech.ready = false })
    await page.getByTestId('dictation-toggle').click()
    await page.getByRole('button', { name: 'Скачать модель · 148 МБ' }).waitFor()
    assert.ok(await waitFor(() => page.getByTestId('send').isEnabled()))
    const client = await h.client()
    await client.request('agent.start', { name: 'voice', kind: 'claude', cwd: h.workDir('voice', { scenario: 'simple' }) })
    await h.win.bringToFront()
    await h.win.locator('[data-testid="agent-row"][data-agent="voice"]').click()
    await h.win.getByRole('button', { name: 'Настройки диктовки' }).click()
    await h.win.getByTestId('settings-nav-voice').waitFor()
    if (await h.win.evaluate(async () => (await window.pult!.speech!.status()).runtime)) await h.win.getByRole('button', { name: 'Скачать модель · 148 МБ' }).waitFor()
    else await h.win.getByText('Обнови приложение Пульта: в этой сборке нет распознавания.').waitFor()
    await h.win.screenshot({ path: `${REPO}/shell/test-results/dictation-settings.png` })
    const model = h.win.getByLabel('Модель распознавания')
    await model.selectOption('tiny')
    assert.ok(await waitFor(() => h.win.evaluate(() => JSON.parse(localStorage.getItem('pult.dictation') ?? '{}').model === 'tiny')))
    await model.selectOption('base')
  })
  it('uses the selected recognition and analysis models and keeps the raw transcript if analysis fails', async () => {
    await page.bringToFront()
    await page.getByLabel('Модель распознавания').selectOption('small')
    await page.getByLabel('Модель анализа текста').selectOption('test-text:latest')
    await page.getByRole('button', { name: 'Закрыть настройки диктовки' }).click()
    await page.evaluate(() => { (window as any).testSpeech.ready = true })

    await page.getByTestId('dictation-toggle').click()
    await page.getByRole('button', { name: 'Завершить диктовку' }).waitFor()
    await page.evaluate(() => (window as any).testSpeech.audio(30, 0.1))
    await page.getByTestId('dictation-toggle').click()
    assert.ok(await waitFor(async () => (await page.getByTestId('draft').inputValue()).endsWith('Голосом.')))
    assert.deepEqual(await page.evaluate(() => {
      const speech = (window as any).testSpeech
      speech.failAnalysis = true
      return { recognition: speech.recognitionModel, analysis: speech.analysis }
    }), { recognition: 'small', analysis: { model: 'test-text:latest', text: 'голосом' } })

    await page.getByTestId('dictation-toggle').click()
    await page.getByRole('button', { name: 'Завершить диктовку' }).waitFor()
    await page.evaluate(() => (window as any).testSpeech.audio(30, 0.1))
    await page.getByTestId('dictation-toggle').click()
    assert.ok(await waitFor(async () => (await page.getByTestId('draft').inputValue()).endsWith('Голосом. голосом')))
    await page.getByRole('alert').getByText('Анализ не удался. В черновик добавлена исходная расшифровка.').waitFor()
  })
})
