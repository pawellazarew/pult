import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { redactString } from '../core/log.js'
import { isApprovalMode } from '../adapters/types.js'
import type { ScheduleInput, ScheduleRun, ScheduleTiming, TaskSchedule } from '../core/taskSchedule.js'
import { atomicWrite } from '../service/fsutil.js'
import { ManagerError } from '../sessions/manager.js'
import { normalizeTitle, titleLength } from '../sessions/registry.js'

export interface ScheduleFolder { path: string; dev: string; ino: string }

interface StoredSchedule extends TaskSchedule {
  folder: ScheduleFolder
  consentRev?: number
}

const HISTORY_LIMIT = 15
const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
const START_WINDOW = 30_000

function invalid(message: string): never {
  throw new ManagerError('invalid_params', message)
}

export function nextOccurrence(timing: ScheduleTiming, after: number): number | null {
  if (timing.kind === 'once') return timing.at > after ? timing.at : null
  const [hours, minutes] = timing.time.split(':').map(Number) as [number, number]
  const day = new Date(after)
  for (let offset = 0; offset <= 7; offset++) {
    // Construct the calendar day independently of the target hour, including across DST.
    const candidate = new Date(day.getFullYear(), day.getMonth(), day.getDate() + offset, 12)
    if (timing.kind === 'weekly' && !timing.days.includes(candidate.getDay())) continue
    candidate.setHours(hours, minutes, 0, 0)
    if (candidate.getTime() > after) return candidate.getTime()
  }
  return null
}

export function parseSchedule(p: Record<string, unknown>, now: number): ScheduleInput {
  const { prompt, cwd, provider, approval, timing } = p
  const title = normalizeTitle(p['title'])
  if (!title || titleLength(title) > 60) invalid('title must have 1–60 characters')
  if (typeof prompt !== 'string' || !prompt.trim() || Buffer.byteLength(prompt) > 8192 || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(prompt)) invalid('prompt must have 1–8192 bytes')
  if (typeof cwd !== 'string' || cwd.length > 4096 || !isAbsolute(cwd) || cwd.includes('\0')) invalid('cwd must be an absolute folder path')
  if (provider !== 'codex' && provider !== 'claude' && provider !== 'zcode') invalid('unknown provider')
  if (!isApprovalMode(approval) || approval === 'inherit') invalid('choose an explicit approval mode')
  if (typeof timing !== 'object' || timing === null) invalid('choose a schedule')
  const { kind, at, time, days } = timing as Record<string, unknown>
  const base = { title, prompt: prompt.trim(), cwd, provider, approval } satisfies Omit<ScheduleInput, 'timing'>
  if (kind === 'once' && typeof at === 'number' && Number.isSafeInteger(at) && at > now && at <= now + 3660 * DAY) {
    return { ...base, timing: { kind, at } }
  }
  if ((kind === 'daily' || kind === 'weekly') && typeof time === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(time)) {
    if (kind === 'daily') return { ...base, timing: { kind, time } }
    if (Array.isArray(days) && days.length >= 1 && days.length <= 7 && days.every(d => Number.isInteger(d) && d >= 0 && d <= 6)) {
      return { ...base, timing: { kind, time, days: [...new Set<number>(days)].sort() } }
    }
  }
  return invalid('choose a future date or a valid recurring time')
}

interface ScheduleOptions {
  file: string
  now?: () => number
  authorize(input: ScheduleInput, params: Record<string, unknown>): { folder: ScheduleFolder; consentRev?: number }
  launch(task: StoredSchedule, requestId: string): Promise<{ session: string; error?: string }>
  sessionFor(requestId: string, name?: string): string | undefined
  onError(error: unknown): void
}

export function createScheduleService(opts: ScheduleOptions) {
  const now = opts.now ?? Date.now
  let records: StoredSchedule[]
  try {
    records = JSON.parse(readFileSync(opts.file, 'utf8')) as StoredSchedule[]
    if (!Array.isArray(records)) throw new Error('Invalid schedules file')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
    records = []
  }
  let closed = false
  const save = (next: StoredSchedule[]): void => {
    atomicWrite(opts.file, JSON.stringify(next) + '\n', 0o600)
    records = next
  }
  const change = (task: StoredSchedule): void => save(records.map(r => r.id === task.id ? task : r))
  const get = (id: unknown): StoredSchedule => {
    const task = records.find(r => r.id === id)
    if (!task) throw new ManagerError('not_found', 'schedule not found')
    return task
  }
  const note = (task: StoredSchedule, run: ScheduleRun, nextAt = task.nextAt): void => {
    change({ ...task, nextAt, runs: [run, ...task.runs].slice(0, HISTORY_LIMIT) })
  }
  const attempt = async (task: StoredSchedule, at: number, manual: boolean, nextAt: number | null): Promise<void> => {
    if (task.runs.some(r => r.status === 'starting')) throw new ManagerError('invalid_params', 'schedule is already starting')
    const run: ScheduleRun = { id: randomUUID(), at, manual, status: 'starting' }
    note(task, run, nextAt)
    let result: ScheduleRun
    try {
      const started = await opts.launch(task, run.id)
      result = { ...run, session: started.session, status: started.error ? 'failed' : 'started',
        ...(started.error ? { error: redactString(started.error).slice(0, 400) } : {}) }
    } catch (e) {
      const session = opts.sessionFor(run.id)
      result = { ...run, status: 'failed', error: redactString(e instanceof Error ? e.message : String(e)).slice(0, 400),
        ...(session ? { session } : {}) }
    }
    if (closed) return
    const current = get(task.id)
    change({ ...current, runs: current.runs.map(r => r.id === run.id ? result : r) })
  }
  const recover = (): void => {
    if (!records.some(t => t.runs.some(r => r.status === 'starting'))) return
    save(records.map(t => ({ ...t, runs: t.runs.map(r => {
      if (r.status !== 'starting') return r
      const session = opts.sessionFor(r.id)
      return { ...r, status: 'interrupted', ...(session ? { session } : {}) }
    }) })))
  }
  const tick = (allowLaunch = true): void => {
    const ts = now()
    for (const task of records) {
      if (!task.enabled || task.nextAt === null || task.nextAt > ts) continue
      const runs: ScheduleRun[] = []
      let due: number | null = task.nextAt
      if (task.timing.kind !== 'once' && due < ts - HISTORY_LIMIT * 8 * DAY) {
        due = nextOccurrence(task.timing, ts - HISTORY_LIMIT * 8 * DAY)
      }
      while (due !== null && due <= ts) {
        runs.unshift({ id: randomUUID(), at: due, manual: false, status: 'missed' })
        due = nextOccurrence(task.timing, due)
      }
      const latest = runs[0]
      const launch = latest && allowLaunch && ts - latest.at <= START_WINDOW && !task.runs.some(r => r.status === 'starting')
      const updated = { ...task, runs: [...(launch ? runs.slice(1) : runs), ...task.runs].slice(0, HISTORY_LIMIT) }
      if (launch) void attempt(updated, latest.at, false, due).catch(opts.onError)
      else change({ ...updated, nextAt: due })
    }
  }
  // Keep the stored identity and consent revision private to the daemon.
  return {
    list: (): TaskSchedule[] => records.map(({ folder: _folder, consentRev: _consent, ...task }) => ({
      ...task, runs: task.runs.map(({ session, ...run }) => {
        const current = session && opts.sessionFor(run.id, session)
        return current ? { ...run, session: current } : run
      }),
    })),
    put(p: Record<string, unknown>): void {
      const current = p['id'] === undefined ? undefined : get(p['id'])
      if (!current && records.length >= 20) invalid('schedule limit reached (20)')
      const ts = now()
      const input = parseSchedule(p, ts)
      const saved: StoredSchedule = {
        ...input, ...opts.authorize(input, p),
        id: current?.id ?? randomUUID(),
        enabled: current?.enabled ?? true,
        runs: current?.runs ?? [],
        nextAt: current?.enabled === false ? null : nextOccurrence(input.timing, ts),
      }
      if (current) change(saved)
      else save([...records, saved])
    },
    enable(id: unknown, enabled: unknown): void {
      if (typeof enabled !== 'boolean') invalid('enabled must be a boolean')
      const task = get(id)
      if (task.enabled === enabled) return
      change({ ...task, enabled, nextAt: enabled ? nextOccurrence(task.timing, now()) : null })
    },
    remove(id: unknown): void {
      const task = get(id)
      if (task.runs.some(r => r.status === 'starting')) invalid('schedule is already starting')
      save(records.filter(r => r.id !== task.id))
    },
    async run(id: unknown): Promise<void> {
      const task = get(id)
      await attempt(task, now(), true, task.nextAt)
    },
    recover,
    tick,
    close(): void { closed = true },
  }
}
