import { useCallback, useEffect, useRef, useState } from 'react'
import type { FormEvent, ReactElement, ReactNode } from 'react'
import type { AllowedMethod, PultBridge } from '../../../shell/src/contract.js'
import type { ScheduleInput, ScheduleRun, ScheduleTiming, TaskSchedule } from '../../../src/core/taskSchedule.js'
import { errorText } from '../bridge.js'
import { getLanguage, t } from '../lib/i18n.js'
import { consentGrants } from '../model/access.js'
import type { ConsentView } from '../model/access.js'
import { APPROVAL_LABEL, APPROVAL_ORDER, approvalHint } from '../model/newAgent.js'
import { ConsentDialog } from './Access.js'
import { Icon } from './common.js'
import './task-schedules.css'

const PROVIDERS = { codex: 'Codex', claude: 'Claude Code', zcode: 'ZCode' } as const
const DAYS = [1, 2, 3, 4, 5, 6, 0]
const TIMES = ['once', 'daily', 'weekly'] as const
const STATUS: Record<ScheduleRun['status'], string> = {
  starting: t('Запускается'), started: t('Запущена'), missed: t('Пропущена'),
  failed: t('Ошибка запуска'), interrupted: t('Запуск прерван'),
}

type Draft = Omit<ScheduleInput, 'timing'> & {
  id?: string
  kind: ScheduleTiming['kind']
  time: string
  date: string
  days: number[]
  confirmed: boolean
}

function draftFor(task?: TaskSchedule): Draft {
  const timing = task?.timing
  const at = timing?.kind === 'once' && timing.at > Date.now() ? new Date(timing.at) : null
  const date = at ? new Date(at.getTime() - at.getTimezoneOffset() * 60_000).toISOString().slice(0, 16) : ''
  return {
    ...(task ? { id: task.id } : {}),
    title: task?.title ?? '', prompt: task?.prompt ?? '', cwd: task?.cwd ?? '',
    provider: task?.provider ?? 'codex', approval: task?.approval ?? 'ask',
    kind: timing?.kind ?? 'daily', time: timing && timing.kind !== 'once' ? timing.time : '09:00',
    days: timing?.kind === 'weekly' ? timing.days : [1, 2, 3, 4, 5],
    date, confirmed: false,
  }
}

const locale = (): string => getLanguage() === 'en' ? 'en-GB' : 'ru-RU'
const dateText = (at: number): string => new Intl.DateTimeFormat(locale(), { dateStyle: 'medium', timeStyle: 'short' }).format(at)
const dayText = (day: number, weekday: 'short' | 'long' = 'short'): string =>
  new Intl.DateTimeFormat(locale(), { weekday, timeZone: 'UTC' }).format(new Date(Date.UTC(2024, 0, 7 + day)))

function timingText(timing: ScheduleTiming): string {
  if (timing.kind === 'once') return dateText(timing.at)
  if (timing.kind === 'daily') return t`Ежедневно в ${timing.time}`
  return `${DAYS.filter(d => timing.days.includes(d)).map(d => dayText(d)).join(', ')} · ${timing.time}`
}

export function TaskSchedules(p: {
  bridge: PultBridge; online: boolean; consent: ConsentView | null; headerActions: ReactNode
  onBack(): void; onOpenChat(name: string): void; onGrantFull(): Promise<ConsentView | string>
}): ReactElement {
  const { bridge, online } = p
  const [tasks, setTasks] = useState<TaskSchedule[] | null>(null)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [loadError, setLoadError] = useState('')
  const [remove, setRemove] = useState<string | null>(null)
  const [grant, setGrant] = useState<{ busy: boolean; error: string | null } | null>(null)
  const seq = useRef(0)
  const heading = useRef<HTMLHeadingElement>(null)
  const titleInput = useRef<HTMLInputElement>(null)
  const createButton = useRef<HTMLButtonElement>(null)
  useEffect(() => { heading.current?.focus() }, [])
  const refresh = useCallback(async (): Promise<void> => {
    const key = ++seq.current
    try {
      const result = await bridge.call('schedule.list', {}) as { schedules: TaskSchedule[] }
      if (key === seq.current) { setTasks(result.schedules); setLoadError('') }
    } catch (e) {
      if (key === seq.current) setLoadError(errorText(e))
    }
  }, [bridge])
  useEffect(() => {
    if (!online) return
    void refresh()
    const timer = setInterval(() => void refresh(), 5_000)
    return () => { clearInterval(timer); seq.current++ }
  }, [online, refresh])

  const send = async (method: AllowedMethod, params: Record<string, unknown>, done?: () => void): Promise<void> => {
    setError('')
    setPending(true)
    try {
      await bridge.call(method, params)
      done?.()
      await refresh()
    } catch (e) { setError(errorText(e)) }
    finally { setPending(false) }
  }
  const edit = (task?: TaskSchedule): void => {
    setError('')
    setRemove(null)
    setDraft(draftFor(task))
    requestAnimationFrame(() => titleInput.current?.focus())
  }
  const closeDraft = (): void => {
    setDraft(null)
    setError('')
    requestAnimationFrame(() => createButton.current?.focus())
  }
  const patch = (change: Partial<Draft>): void => setDraft(d => d && { ...d, ...change })
  const pickFolder = async (): Promise<void> => {
    try {
      const cwd = await bridge.pickFolder()
      if (cwd) patch({ cwd, confirmed: false })
    } catch (e) { setError(errorText(e)) }
  }
  const save = (event: FormEvent): void => {
    event.preventDefault()
    if (!draft || pending || !online) return
    const { id, title, prompt, cwd, provider, approval, kind, date, time, days, confirmed } = draft
    if (!cwd) { setError(t('Выбери папку задачи')); return }
    const timing: ScheduleTiming = kind === 'once' ? { kind, at: new Date(date).getTime() }
      : kind === 'daily' ? { kind, time } : { kind, time, days }
    if (timing.kind === 'once' && !(timing.at > Date.now())) { setError(t('Выбери дату и время в будущем')); return }
    if (timing.kind === 'weekly' && days.length === 0) { setError(t('Выбери хотя бы один день')); return }
    void send('schedule.put', { id, title, prompt, cwd, provider, approval, timing,
      ...(approval === 'full' ? { confirm: confirmed, consentRev: p.consent?.rev } : {}) }, closeDraft)
  }
  const grantAccess = async (): Promise<void> => {
    setGrant({ busy: true, error: null })
    const result = await p.onGrantFull()
    setGrant(typeof result === 'string' ? { busy: false, error: result } : null)
  }
  const enabled = online && !pending
  const fullGranted = draft && consentGrants(p.consent, draft.provider)
  const visibleTasks = tasks?.slice().sort((a, b) => (a.nextAt ?? Number.MAX_SAFE_INTEGER) - (b.nextAt ?? Number.MAX_SAFE_INTEGER))
  return <section className="conv schedule-screen" aria-labelledby="schedule-heading">
    <header className="conv-head">
      <div className="conv-title"><h2 id="schedule-heading" ref={heading} tabIndex={-1}>{t('Расписание')}</h2></div>
      <button type="button" className="btn" onClick={p.onBack}>{t('К беседам')}</button>
      {p.headerActions}
    </header>
    <div className="schedule-body">
      <div className="schedule-toolbar">
        <button ref={createButton} type="button" className="btn btn-primary" disabled={!enabled || !!draft || !tasks} onClick={() => edit()}><Icon name="plus" />{t('Запланировать задачу')}</button>
        <span className="mut">{t('По местному времени')}</span>
      </div>
      {!online && <p role="status">{t('Нет соединения')}</p>}
      {online && !tasks && !loadError && <p role="status">{t('Загружаю расписание…')}</p>}
      {!!loadError && <p role="status" className="t-fail">{loadError}</p>}
      {!!error && <p role="alert" className="t-fail">{error}</p>}
      {draft && <form className="schedule-form" onSubmit={save}>
        <h3>{draft.id ? t('Редактирование задачи') : t('Новая задача')}</h3>
        <fieldset disabled={!enabled}>
          <label className="field"><span className="lbl">{t('Название')}</span><input ref={titleInput} required maxLength={60} value={draft.title} onChange={e => patch({ title: e.target.value })} /></label>
          <label className="field"><span className="lbl">{t('Задача')}</span><textarea required rows={4} value={draft.prompt} onChange={e => patch({ prompt: e.target.value })} /></label>
          <div className="field">
            <span className="lbl">{t('Папка')}</span>
            <div className="schedule-toolbar"><button type="button" className="btn" onClick={() => void pickFolder()}>{t('Выбрать папку')}</button>
              {draft.cwd && <span className="schedule-path">{draft.cwd}</span>}</div>
          </div>
          <div className="schedule-pair">
            <label className="field"><span className="lbl">{t('Провайдер')}</span><select value={draft.provider} onChange={e => patch({ provider: e.target.value as Draft['provider'], confirmed: false })}>
              {Object.entries(PROVIDERS).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
            </select></label>
            <label className="field"><span className="lbl">{t('Режим доступа')}</span><select value={draft.approval} onChange={e => patch({ approval: e.target.value as Draft['approval'], confirmed: false })}>
              {APPROVAL_ORDER.map(mode => <option key={mode} value={mode}>{APPROVAL_LABEL[mode]}</option>)}
            </select></label>
          </div>
          <p className="mut">{approvalHint(draft.provider, draft.approval)}</p>
          {draft.approval === 'full' && (fullGranted
            ? <label className="schedule-check"><input type="checkbox" required checked={draft.confirmed} onChange={e => patch({ confirmed: e.target.checked })} />{t('Подтверждаю полный доступ для запусков этой задачи')}</label>
            : <button type="button" className="btn" onClick={() => setGrant({ busy: false, error: null })}>{t('Разрешить полный доступ')}</button>)}
          <div className="schedule-pair">
            <label className="field"><span className="lbl">{t('Повтор')}</span><select value={draft.kind} onChange={e => patch({ kind: e.target.value as Draft['kind'] })}>
              {TIMES.map((value, index) => <option key={value} value={value}>{[t('Один раз'), t('Ежедневно'), t('По дням недели')][index]}</option>)}
            </select></label>
            {draft.kind === 'once' ? <label className="field"><span className="lbl">{t('Дата и время')}</span><input type="datetime-local" required value={draft.date} onChange={e => patch({ date: e.target.value })} /></label>
              : <label className="field"><span className="lbl">{t('Время')}</span><input type="time" required value={draft.time} onChange={e => patch({ time: e.target.value })} /></label>}
          </div>
          {draft.kind === 'weekly' && <fieldset className="schedule-days"><legend>{t('Дни недели')}</legend>
            {DAYS.map(day => <label key={day} className="schedule-check"><input type="checkbox" aria-label={dayText(day, 'long')} checked={draft.days.includes(day)} onChange={e =>
              patch({ days: e.target.checked ? [...draft.days, day] : draft.days.filter(d => d !== day) })} />{dayText(day)}</label>)}
          </fieldset>}
          <div className="schedule-toolbar">
            <button type="submit" className="btn btn-primary" disabled={draft.approval === 'full' && !fullGranted}>{t('Сохранить')}</button>
            <button type="button" className="btn" onClick={closeDraft}>{t('Отмена')}</button>
          </div>
        </fieldset>
      </form>}
      {!!visibleTasks && visibleTasks.length === 0 && !draft && <p className="mut">{t('Запланированных задач пока нет.')}</p>}
      <ul className="schedule-list">
        {visibleTasks?.map(task => <li key={task.id} className="schedule-card">
          <h3>{task.title}</h3>
          <p className="mut">{PROVIDERS[task.provider]} · {APPROVAL_LABEL[task.approval]} · {timingText(task.timing)}</p>
          <p className="mut schedule-path">{task.cwd}</p>
          <p>{!task.enabled ? t('На паузе') : task.nextAt === null ? t('Ближайших запусков нет') : t`Следующий запуск ${dateText(task.nextAt)}`}</p>
          <div className="schedule-toolbar">
            <button type="button" className="btn" disabled={!enabled} onClick={() => void send('schedule.run', { id: task.id })}>{t('Запустить сейчас')}</button>
            <button type="button" className="btn" disabled={!enabled} onClick={() => void send('schedule.enable', { id: task.id, enabled: !task.enabled })}>{task.enabled ? t('Приостановить') : t('Возобновить')}</button>
            <button type="button" className="btn" disabled={!enabled || !!draft} onClick={() => edit(task)}>{t('Редактировать')}</button>
            <button type="button" className="btn" disabled={!enabled || !!draft} onClick={() => setRemove(task.id)}>{t('Удалить')}</button>
          </div>
          {remove === task.id && <div className="schedule-toolbar">
            <span>{t('Удалить расписание и историю запусков?')}</span>
            <button type="button" className="btn" disabled={!enabled} onClick={() => void send('schedule.remove', { id: task.id }, () => setRemove(null))}>{t('Удалить расписание')}</button>
            <button type="button" className="btn" onClick={() => setRemove(null)}>{t('Отмена')}</button>
          </div>}
          {task.runs.length > 0 && <details className="schedule-history">
            <summary>{t('История запусков')}{task.runs[0]?.status === 'failed' && <span className="t-fail"> · {t('Ошибка запуска')}</span>}</summary>
            <ol>{task.runs.map(run => <li key={run.id}>
              <time dateTime={new Date(run.at).toISOString()}>{dateText(run.at)}</time>
              <span className={run.status === 'failed' ? 't-fail' : 'mut'}>{STATUS[run.status]}{run.manual ? ` · ${t('Вручную')}` : ''}</span>
              {run.session && <button type="button" className="link-btn" onClick={() => { if (run.session) p.onOpenChat(run.session) }}>{t('Открыть чат')}</button>}
              {run.error && <p className="t-fail">{run.error}</p>}
            </li>)}</ol>
          </details>}
        </li>)}
      </ul>
    </div>
    {grant && <ConsentDialog busy={grant.busy} error={grant.error} onGrant={() => void grantAccess()} onKeep={() => setGrant(null)} />}
  </section>
}
