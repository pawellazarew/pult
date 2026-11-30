import assert from 'node:assert/strict'
import { it } from 'node:test'
import { pcmWav, appendDictation, chooseMicrophone } from '../src/model/speech.js'
import { SpeechSegments } from '../src/model/speechSegments.js'

it('mixes stereo, clamps samples, and writes mono PCM16 at 16 kHz', () => {
  const wav = pcmWav([new Float32Array([-2, 0, 2, NaN]), new Float32Array([-2, 1, 2, 0])])
  const view = new DataView(wav.buffer)
  assert.equal(new TextDecoder().decode(wav.subarray(0, 4)), 'RIFF')
  assert.equal(view.getUint32(24, true), 16000)
  assert.equal(view.getUint32(40, true), 8)
  assert.deepEqual(Array.from({ length: 4 }, (_, i) => view.getInt16(44 + 2 * i, true)), [-32768, 16384, 32767, 0])
})
it('never records from excluded devices; explicit preference wins and survives device ID changes', () => {
  const devices = [{ deviceId: 'default', label: 'Default - AirPods' }, { deviceId: 'air', label: 'AirPods' }, { deviceId: 'new-id', label: 'MacBook' }]
  assert.equal(chooseMicrophone(devices, 'MacBook', 'AirPods'), 'new-id')
  assert.equal(chooseMicrophone(devices, 'AirPods', 'airpods'), 'air')
  assert.equal(chooseMicrophone(devices, 'Unplugged USB', 'AIRPODS'), 'new-id')
  assert.equal(chooseMicrophone(devices.slice(0, 2), '', 'airpods'), null)
  assert.equal(chooseMicrophone(devices, '', ''), 'default')
})
it('dictation preserves a draft including text typed during recognition', () => {
  assert.equal(appendDictation('Уже набрано', ' ещё текст '), 'Уже набрано ещё текст')
  assert.equal(appendDictation('Строка\n', 'голос'), 'Строка\nголос')
  assert.equal(appendDictation('', 'голос'), 'голос')
})

it('emits after a pause and drains the last phrase once on finish', () => {
  const segments = new SpeechSegments()
  const speech = new Float32Array(320).fill(0.1)
  const quiet = new Float32Array(320)
  for (let i = 0; i < 80; i++) assert.equal(segments.push(speech), undefined)
  for (let i = 0; i < 24; i++) assert.equal(segments.push(quiet), undefined)
  assert.equal(segments.push(quiet)?.length, (80 + 25) * 320)
  for (let i = 0; i < 30; i++) assert.equal(segments.push(speech), undefined)
  assert.equal(segments.finish()?.length, 30 * 320)
  assert.equal(segments.finish(), undefined)
})

it('bounds uninterrupted speech to five seconds without repeating frames', () => {
  const segments = new SpeechSegments()
  for (let i = 0; i < 249; i++) assert.equal(segments.push(new Float32Array(320).fill(0.1)), undefined)
  const boundary = segments.push(new Float32Array(320).fill(0.2))
  assert.equal(boundary?.length, 80_000)
  assert.equal(boundary?.at(-1), Math.fround(0.2))
  for (let i = 0; i < 10; i++) segments.push(new Float32Array(320).fill(0.3))
  const tail = segments.finish()
  assert.equal(tail?.length, 3_200)
  assert.equal(tail?.[0], Math.fround(0.3))
})

it('keeps quiet pre-roll for the first syllable and skips an all-silent recording', () => {
  const segments = new SpeechSegments()
  for (let i = 0; i < 100; i++) assert.equal(segments.push(new Float32Array(320)), undefined)
  assert.equal(segments.finish(), undefined)
  for (let i = 0; i < 100; i++) segments.push(new Float32Array(320))
  segments.push(new Float32Array(320).fill(0.1))
  assert.equal(segments.finish()?.length, 3_520)
})
