import assert from 'node:assert/strict'
import { it } from 'node:test'
import { mkdtemp, rm, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { speechWav, LocalSpeech } from '../../src/speech.js'
import { SpeechAnalysis } from '../../src/speech-analysis.js'
import { pcmWav } from '../../../ui/src/model/speech.js'
it('rejects corrupt, oversized and non-WAV IPC audio', () => {
  const valid = pcmWav([new Float32Array(1600)])
  assert.equal(speechWav(valid).length, valid.length)
  assert.throws(() => speechWav('a path'))
  assert.throws(() => speechWav(new Uint8Array(4_000_000)))
  const corrupt = valid.slice(); corrupt[24] = 0
  assert.throws(() => speechWav(corrupt))
  assert.throws(() => speechWav(pcmWav([new Float32Array(20)])))
})
it('missing runtime/model is actionable, never creates recordings or downloads on status', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pult-speech-test-'))
  try {
    const speech = new LocalSpeech(join(dir, 'missing'), dir)
    const status = await speech.status()
    assert.equal(status.runtime, false); assert.equal(status.ready, false)
    assert.equal(status.total, 147_951_465)
    assert.equal((await speech.status('small')).total, 487_601_967)
    assert.throws(() => speech.status('../custom.bin'), /модель/)
    assert.throws(() => speech.status('constructor'), /модель/)
    await assert.rejects(speech.install(), /Обнови/)
    await assert.rejects(speech.transcribe(pcmWav([new Float32Array(1600)]), 'ru'), /Сначала/)
    await assert.rejects(speech.transcribe(pcmWav([new Float32Array(1600)]), '--bad'), /язык/)
    assert.deepEqual(await readdir(dir), [])
  } finally { await rm(dir, { recursive: true, force: true }) }
})

it('analyzes the transcript with the selected local model and rejects cloud aliases', async () => {
  const calls: string[] = []
  const analysis = new SpeechAnalysis(async (url, init) => {
    calls.push(String(url))
    if (String(url).endsWith('/api/tags')) return Response.json({ models: [
      { name: 'local:latest', size: 1024, capabilities: ['completion'] },
      { name: 'remote:latest', size: 1024, remote_host: 'https://ollama.com' },
      { name: 'cloud:cloud', size: 1024 },
      { name: 'embedding:latest', size: 1024, capabilities: ['embedding'] },
    ] })
    const body = JSON.parse(String(init?.body))
    assert.equal(body.model, 'local:latest')
    assert.equal(body.prompt, 'привет мир')
    assert.equal(body.stream, false)
    return Response.json({ response: 'Привет, мир!', done: true, done_reason: 'stop' })
  })
  assert.deepEqual(await analysis.models(), ['local:latest'])
  await assert.rejects(analysis.analyze('remote:latest', 'привет мир'), /недоступна/)
  assert.equal(calls.length, 2)
  assert.equal(await analysis.analyze('local:latest', 'привет мир'), 'Привет, мир!')
  assert.equal(calls.at(-1), 'http://127.0.0.1:11434/api/generate')
})
