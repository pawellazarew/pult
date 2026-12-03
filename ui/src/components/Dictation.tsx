import { t } from '../lib/i18n.js'
import { useEffect, useRef, useState } from 'react'
import type { ReactElement } from 'react'
import type { SpeechStatus } from '../../../shell/src/contract.js'
import type { SpeechModel } from '../../../shell/src/speech-models.js'
import { defaultSpeechModel, isSpeechModel, speechModels } from '../../../shell/src/speech-models.js'
import { errorText } from '../bridge.js'
import { chooseMicrophone, pcmWav } from '../model/speech.js'
import { speechCapture } from '../model/speechCapture.js'
import { SpeechSegments } from '../model/speechSegments.js'
import { Icon } from './common.js'
import './dictation.css'

type Phase = 'idle' | 'starting' | 'recording' | 'transcribing' | 'analyzing'
type Recording = {
  stream: MediaStream | null
  capture: Awaited<ReturnType<typeof speechCapture>>
  timer: number
  save(): Promise<void>
}
type Preferences = { microphone: string; never: string; language: 'ru' | 'en' | 'auto'; model: SpeechModel; analysisModel: string }
const defaults: Preferences = { microphone: '', never: 'AirPods', language: 'ru', model: defaultSpeechModel, analysisModel: '' }
function preferences(): Preferences {
  try {
    const value = JSON.parse(localStorage.getItem('pult.dictation') ?? '{}') as Partial<Preferences>
    return {
      microphone: typeof value.microphone === 'string' ? value.microphone : defaults.microphone,
      never: typeof value.never === 'string' ? value.never : defaults.never,
      language: value.language === 'en' || value.language === 'auto' ? value.language : defaults.language,
      model: isSpeechModel(value.model) ? value.model : defaultSpeechModel,
      analysisModel: typeof value.analysisModel === 'string' ? value.analysisModel : '',
    }
  } catch { return defaults }
}

export function Dictation({ disabled, onText, onBusy, onPreview, settingsOnly = false }: { settingsOnly?: boolean; disabled: boolean; onText(text: string): void; onBusy(busy: boolean): void; onPreview?(segments: readonly string[]): void }): ReactElement | null {
  const api = typeof window === 'undefined' ? undefined : window.pult?.speech
  const [phase, setPhase] = useState<Phase>('idle')
  const [settings, setSettings] = useState(settingsOnly)
  const [prefs, setPrefs] = useState(preferences)
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([])
  const selectableModels = Boolean(api?.analysisModels)
  const model = selectableModels ? prefs.model : defaultSpeechModel
  const [modelStatus, setModelStatus] = useState<{ model: SpeechModel; status: SpeechStatus } | null>(null)
  const status = modelStatus?.model === model ? modelStatus.status : null
  const [analysisModels, setAnalysisModels] = useState<string[] | null>(null)
  const [loadingAnalysisModels, setLoadingAnalysisModels] = useState(false)
  const [analysisUnavailable, setAnalysisUnavailable] = useState(false)
  const [notice, setNotice] = useState('')
  const [seconds, setSeconds] = useState(0)
  const [activeMic, setActiveMic] = useState('')
  const run = useRef(0)
  const active = useRef<Recording | null>(null)
  const openingMic = useRef<MediaStream | null>(null)
  const state = useRef(phase); state.current = phase
  const live = useRef({ disabled, prefs, onText, onBusy, onPreview }); live.current = { disabled, prefs, onText, onBusy, onPreview }
  const update = (next: Phase): void => { state.current = next; setPhase(next); live.current.onBusy(next !== 'idle') }
  const refreshAnalysisModels = async (): Promise<void> => {
    if (!api?.analysisModels) return
    setLoadingAnalysisModels(true)
    try {
      setAnalysisModels(await api.analysisModels())
      setAnalysisUnavailable(false)
    } catch {
      setAnalysisModels([])
      setAnalysisUnavailable(true)
    } finally { setLoadingAnalysisModels(false) }
  }
  const releaseMic = (recording: Recording): void => {
    clearInterval(recording.timer)
    for (const track of recording.stream?.getTracks() ?? []) {
      track.onended = null
      track.stop()
    }
    recording.stream = null
  }
  const releaseOpeningMic = (stream: MediaStream | null): void => {
    if (!stream || openingMic.current !== stream) return
    openingMic.current = null
    stream.getTracks().forEach((track) => track.stop())
  }
  const cancel = (): void => {
    ++run.current
    releaseOpeningMic(openingMic.current)
    const recording = active.current
    active.current = null
    if (recording) {
      releaseMic(recording)
      recording.capture.close()
      void api?.cancel().catch(() => {})
    }
    live.current.onPreview?.([])
    update('idle')
  }
  const stop = (): void => {
    if (state.current === 'starting') { cancel(); return }
    const recording = active.current
    if (state.current !== 'recording' || !recording) return
    update('transcribing')
    const flushed = recording.capture.finish()
    releaseMic(recording)
    void flushed.then(async () => {
      if (active.current !== recording) return
      await recording.save()
    }).catch((e: unknown) => {
      if (active.current === recording) setNotice(errorText(e))
    }).finally(() => {
      if (active.current !== recording) return
      active.current = null
      recording.capture.close()
      live.current.onPreview?.([])
      update('idle')
    })
  }
  const listDevices = async (): Promise<MediaDeviceInfo[]> => {
    const all = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput')
    setDevices(all)
    return all
  }
  const start = async (): Promise<void> => {
    if (!api || live.current.disabled || state.current !== 'idle' || document.querySelector('[role=dialog]')) return
    const id = ++run.current
    update('starting'); setNotice(''); setSeconds(0)
    let stream: MediaStream | null = null
    try {
      const p = live.current.prefs
      const ready = await api.status(model)
      if (run.current !== id) return
      setModelStatus({ model, status: ready })
      if (!ready.ready || !ready.runtime) { if (document.querySelector('[data-testid="open-settings"]')) window.dispatchEvent(new CustomEvent('pult:settings', { detail: 'voice' })); else setSettings(true); update('idle'); return }
      await api.prepare()
      if (run.current !== id) return
      // Grant reveals labels; immediately release the probe before opening the chosen input.
      const probe = await navigator.mediaDevices.getUserMedia({ audio: true, video: false })
      probe.getTracks().forEach((t) => t.stop())
      if (run.current !== id) return
      const devices = await listDevices()
      if (run.current !== id) return
      const chosen = chooseMicrophone(devices, p.microphone, p.never)
      if (chosen === null) throw new Error(t('Нет подходящего микрофона. Подключи другой или измени список «Не использовать».'))
      stream = await navigator.mediaDevices.getUserMedia({ audio: { deviceId: { exact: chosen }, channelCount: 1, echoCancellation: true }, video: false })
      if (run.current !== id) { stream.getTracks().forEach((t) => t.stop()); return }
      openingMic.current = stream
      setActiveMic(stream.getAudioTracks()[0]?.label ?? t('Микрофон'))
      const segments = new SpeechSegments()
      const preview: string[] = []
      let pending = Promise.resolve()
      let attempted = false
      let failed = false
      const transcribe = (samples: Float32Array | undefined): void => {
        if (!samples) return
        attempted = true
        pending = pending.then(async () => {
          if (run.current !== id) return
          const text = (await api.transcribe(pcmWav([samples]), p.language, model)).trim()
          if (!text || run.current !== id) return
          preview.push(text)
          live.current.onPreview?.([...preview])
        }).catch((e: unknown) => {
          if (run.current !== id) return
          failed = true
          setNotice(errorText(e))
        })
      }
      const capture = await speechCapture(stream, (samples) => {
        if (run.current === id) transcribe(segments.push(samples))
      }, () => {
        if (run.current === id) { cancel(); setNotice(t('Запись прервалась. Попробуй ещё раз.')) }
      })
      if (run.current !== id) {
        capture.close()
        return
      }
      openingMic.current = null
      for (const track of stream.getTracks()) track.onended = () => { if (run.current === id) { cancel(); setNotice(t('Микрофон отключён. Запись отменена.')) } }
      const began = Date.now()
      const timer = window.setInterval(() => {
        const elapsed = Math.floor((Date.now() - began) / 1000)
        setSeconds(elapsed)
        if (elapsed >= 120) stop()
      }, 250)
      active.current = {
        stream, capture, timer,
        async save() {
          transcribe(segments.finish())
          await pending
          if (run.current !== id) return
          if (preview.length) {
            let text = preview.join(' ')
            if (p.analysisModel && api.analyze) {
              update('analyzing')
              try {
                text = await api.analyze(p.analysisModel, text)
              } catch {
                if (run.current === id) setNotice(t('Анализ не удался. В черновик добавлена исходная расшифровка.'))
              }
            }
            if (run.current === id) live.current.onText(text)
          } else if (!failed) setNotice(attempted ? t('Речь не распознана. Попробуй ещё раз.') : t('Не слышно речи. Проверь выбранный микрофон.'))
        },
      }
      update('recording')
    } catch (e) {
      releaseOpeningMic(stream)
      if (run.current === id) { cancel(); setNotice(errorText(e)) }
    }
  }
  const actions = useRef({ start, stop, cancel }); actions.current = { start, stop, cancel }
  useEffect(() => {
    if (settingsOnly) return
    const observer = new MutationObserver(() => { if (state.current !== 'idle' && document.querySelector('[aria-modal="true"]')) actions.current.cancel() })
    observer.observe(document.body, { childList: true, subtree: true })
    let held = false
    const down = (e: KeyboardEvent): void => {
      if (e.code === 'Space' && e.ctrlKey && e.shiftKey && !e.metaKey && !e.altKey) {
        e.preventDefault(); e.stopPropagation()
        if (!e.repeat && state.current === 'idle') { held = true; void actions.current.start() }
      } else if (e.key === 'Escape' && state.current !== 'idle') {
        e.preventDefault(); e.stopPropagation(); actions.current.cancel()
      }
    }
    const up = (e: KeyboardEvent): void => { if (e.code === 'Space' && held) { held = false; actions.current.stop() } }
    const blur = (): void => { held = false; if (state.current !== 'idle') actions.current.cancel() }
    window.addEventListener('keydown', down, true); window.addEventListener('keyup', up, true); window.addEventListener('blur', blur)
    return () => {
      observer.disconnect()
      window.removeEventListener('keydown', down, true); window.removeEventListener('keyup', up, true); window.removeEventListener('blur', blur)
      actions.current.cancel()
    }
  }, [api])
  useEffect(() => { if (disabled && state.current !== 'idle') cancel() }, [disabled])
  useEffect(() => {
    if (!settings || !api) return
    let current = true
    let checking = false
    const refresh = async (): Promise<void> => {
      if (checking) return
      checking = true
      try {
        const status = await api.status(model)
        if (current) setModelStatus({ model, status })
      } catch (e) {
        if (current) setNotice(errorText(e))
      } finally { checking = false }
    }
    void refresh()
    const timer = window.setInterval(() => { void refresh() }, 800)
    const changed = (): void => { void listDevices().catch(() => {}) }
    navigator.mediaDevices?.addEventListener('devicechange', changed)
    return () => { current = false; clearInterval(timer); navigator.mediaDevices?.removeEventListener('devicechange', changed) }
  }, [settings, api, model])
  useEffect(() => { if (settings) void refreshAnalysisModels() }, [settings, api])
  const save = (next: Preferences): void => { setPrefs(next); try { localStorage.setItem('pult.dictation', JSON.stringify(next)); window.dispatchEvent(new Event('pult:speech-preferences')) } catch { /* preferences still work for this window */ } }
  useEffect(() => {
    const sync = (): void => setPrefs(preferences())
    window.addEventListener('pult:speech-preferences', sync)
    return () => window.removeEventListener('pult:speech-preferences', sync)
  }, [])
  if (!api) return settingsOnly ? <p>{t("Обнови приложение Пульта, чтобы включить диктовку.")}</p> : null
  const modelSize = Math.round(speechModels[model].bytes / 1_000_000)
  return <div className={`dictation${settingsOnly ? " dictation-inline" : ""}`}>
    {!settingsOnly && <>
    <button type="button" className={`btn dictation-mic${phase === 'recording' ? ' recording' : ''}`} disabled={disabled || phase === 'starting' || phase === 'transcribing' || phase === 'analyzing'}
      aria-label={phase === 'recording' ? t('Завершить диктовку') : t('Диктовать сообщение')} aria-pressed={phase === 'recording'} data-testid="dictation-toggle"
      title={phase === 'recording' ? t('Завершить диктовку') : t('Диктовать сообщение')}
      aria-description={phase === 'recording' ? `${activeMic}${t("· до 2 минут")}` : undefined} onClick={() => phase === 'recording' ? stop() : void start()}>
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10v2a7 7 0 0 0 14 0v-2M12 19v3m-4 0h8"/></svg>
      {phase === 'recording' ? t`${seconds} с · Готово` : phase === 'analyzing' ? t('Анализирую…') : phase === 'transcribing' ? t('Распознаю…') : phase === 'starting' ? t('Подключаю…') : null}
    </button>
    <button type="button" className="btn dictation-options" aria-label={t("Настройки диктовки")} aria-expanded={settings} disabled={phase !== 'idle'} onClick={() => { if (document.querySelector('[data-testid="open-settings"]')) window.dispatchEvent(new CustomEvent('pult:settings', { detail: 'voice' })); else setSettings(!settings) }}><Icon name="chevd" /></button>
    {phase !== 'idle' && <button type="button" className="btn" onClick={cancel} title={t("Отменить диктовку (Esc)")}>{t("Отмена")}</button>}
    </>}
    {settings && <section className="dictation-settings" aria-label={t("Диктовка")}>
      <div className="dictation-heading" hidden={settingsOnly}><strong>{t("Диктовка на устройстве")}</strong><button type="button" className="btn" aria-label={t("Закрыть настройки диктовки")} onClick={() => setSettings(false)} hidden={settingsOnly}>×</button></div>
      <p>{t("Голос распознаётся на Mac и попадает в черновик. Отправляешь сообщение ты.")}</p>
      {selectableModels && <label>{t('Модель распознавания')}<select value={model} onChange={(e) => {
        if (isSpeechModel(e.target.value)) { setNotice(''); save({ ...prefs, model: e.target.value }) }
      }}>
        {(Object.keys(speechModels) as SpeechModel[]).map((id) => <option key={id} value={id}>Whisper {id} · {t`${Math.round(speechModels[id].bytes / 1_000_000)} МБ`}</option>)}
      </select></label>}
      {status && !status.runtime ? <p role="status">{t("Обнови приложение Пульта: в этой сборке нет распознавания.")}</p> : status && !status.ready ? <>
        <p>{t('Модель скачивается с Hugging Face и работает на русском и английском.')}</p>
        <button type="button" className="btn" disabled={status.downloading} onClick={() => {
          setNotice('')
          setModelStatus({ model, status: { ...status, downloading: true } })
          void api.install(model).catch((e: unknown) => {
            if (live.current.prefs.model === prefs.model) setNotice(errorText(e))
          })
        }}>
          {status.downloading ? t`Скачиваю ${Math.floor(status.received / 1_000_000)} / ${modelSize} МБ…` : t`Скачать модель · ${modelSize} МБ`}
        </button>
      </> : <p role="status">{status?.ready ? t('Модель готова · работает без интернета') : t('Проверяю модель…')}</p>}
      {selectableModels && <div>
        <label>{t('Модель анализа текста')}<select value={prefs.analysisModel} onChange={(e) => save({ ...prefs, analysisModel: e.target.value })}>
          <option value="">{t('Без анализа')}</option>
          {prefs.analysisModel && !analysisModels?.includes(prefs.analysisModel) && <option value={prefs.analysisModel}>{prefs.analysisModel}</option>}
          {analysisModels?.map((id) => <option key={id} value={id}>{id}</option>)}
        </select></label>
        <p>{t('После записи локальная модель Ollama вычитывает расшифровку перед вставкой в черновик.')}</p>
        <button type="button" className="btn" disabled={loadingAnalysisModels} onClick={() => void refreshAnalysisModels()}>{loadingAnalysisModels ? t('Ищу модели Ollama…') : t('Обновить список моделей Ollama')}</button>
        {analysisUnavailable ? <p role="status">{t('Запусти Ollama, чтобы выбрать модель анализа.')}</p> : analysisModels?.length === 0 && <p role="status">{t('Добавь локальную текстовую модель в Ollama.')}</p>}
        {prefs.analysisModel && analysisModels && !analysisModels.includes(prefs.analysisModel) && <p role="status">{t('Выбранная модель анализа сейчас недоступна.')}</p>}
      </div>}
      <label>{t("Язык")}<select value={prefs.language} onChange={(e) => save({ ...prefs, language: e.target.value as Preferences['language'] })}><option value="ru">{t("Русский")}</option><option value="en">English</option><option value="auto">{t("Определить автоматически")}</option></select></label>
      <label>{t("Микрофон")}<select value={prefs.microphone} onChange={(e) => save({ ...prefs, microphone: e.target.value })}><option value="">{t("Автоматически")}</option>{prefs.microphone && !devices.some((d) => d.label === prefs.microphone) && <option value={prefs.microphone}>{prefs.microphone}{t("· не подключён")}</option>}{devices.filter((d) => d.deviceId !== 'default' && d.label).map((d) => <option key={d.deviceId} value={d.label}>{d.label}</option>)}</select></label>
      <button type="button" className="btn" onClick={() => { void (async () => { await api.prepare(); const probe = await navigator.mediaDevices.getUserMedia({ audio: true }); probe.getTracks().forEach((t) => t.stop()); await listDevices() })().catch((e: unknown) => setNotice(errorText(e))) }}>{t("Показать микрофоны")}</button>
      <label>{t("Не использовать")}<input value={prefs.never} placeholder={t("AirPods, название гарнитуры")} onChange={(e) => save({ ...prefs, never: e.target.value })}/></label>
      <p>{t("Части названий через запятую. Выбранный вручную микрофон имеет приоритет. Если подходящего нет, запись не начнётся.")}</p>
      <p>{t("Удерживай Ctrl+Shift+Space в окне Пульта. Esc или уход из окна отменяют запись.")}</p>
    </section>}
    {notice && <div className="dictation-notice" role="alert"><span>{notice}</span><button type="button" className="btn" aria-label={t("Закрыть сообщение диктовки")} onClick={() => setNotice('')}>×</button></div>}
  </div>
}

export function DictationPreview({ segments }: { segments: readonly string[] }): ReactElement | null {
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (box.current) box.current.scrollTop = box.current.scrollHeight
  }, [segments])
  if (!segments.length) return null
  return <div ref={box} className="dictation-preview" role="log" aria-label={t('Предпросмотр диктовки')} data-testid="dictation-preview">
    {segments.map((text, index) => <span key={index}>{index > 0 ? ' ' : ''}{text}</span>)}
  </div>
}
