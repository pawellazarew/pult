import { getLanguage } from '../../../src/i18n/core.js'
import { t as tr } from '../lib/i18n.js'
// Свёртка потока событий одной сессии в ленту разговора. ЧИСТАЯ: вход — лента и событие, выход —
// новая лента (или та же, если событие ничего не меняет — React не перерисует).
//
// Что куда ложится (docs/12 §3 п.2):
//   message.user                → реплика человека;
//   message.delta … message.done → реплика модели: дельты копятся в «идущей» реплике, `done`
//                                 заменяет её текст окончательным (он и есть правда, дельты — предпросмотр);
//   tool.called → tool.finished → свёрнутая строка инструмента;
//   agent.spawned → agent.finished → вложенный блок субагента; события с `parentId` = id его
//                                 `tool_use` ложатся внутрь (цепочка любой глубины тем же правилом);
//   permission.requested/resolved → карточка разрешения прямо в ленте;
//   net.blocked, provider.blocked, limit.hit, status.changed failed|interrupted → строка-причина.

import type { PromptAttachment } from '../../../src/core/promptAttachments.js'
import type { PultEvent } from './types.js'
import { num, obj, str } from './types.js'
import { parseOffers } from './permissions.js'
import type { PermissionOffers } from '../../../src/adapters/types.js'
import { browserNote, describeChanges } from '../../../src/sessions/settings.js'
import type { ConfigureChanges } from '../../../src/sessions/settings.js'
import { accessChangeLine } from './access.js'

/** `stopped` — ход прервали или он провалился, а свой конец (`tool_result`) так и не пришёл. */
export type ItemState = 'running' | 'ok' | 'error' | 'stopped'

interface Base {
  /** Ключ для React: стабилен на всю жизнь элемента. */
  key: string
  /** id события, которое элемент завело. */
  id: number
  ts: string
}

export interface UserItem extends Base { type: 'user'; text: string; questionId?: number; attachments?: readonly PromptAttachment[] }
/** Only stable bounded metadata is accepted from history; no native bytes or arbitrary extra fields survive. */
export function parseUserAttachments(raw: unknown): PromptAttachment[] {
  if (!Array.isArray(raw)) return []
  const result: PromptAttachment[] = []
  for (const value of raw.slice(0, 20)) {
    const a = obj(value)
    if (!a || typeof a['path'] !== 'string' || !a['path'].startsWith('/') || /[\0\r\n]/.test(a['path']) || a['path'].length > 16_384
      || typeof a['name'] !== 'string' || !a['name'].trim() || a['name'].length > 512 || /[\0\r\n]/.test(a['name'])
      || typeof a['bytes'] !== 'number' || !Number.isSafeInteger(a['bytes']) || a['bytes'] < 0 || (a['kind'] !== 'file-reference' && a['bytes'] > 25 * 1024 * 1024)
      || typeof a['mime'] !== 'string' || !a['mime'] || a['mime'].length > 128 || (a['kind'] !== 'file' && a['kind'] !== 'directory' && a['kind'] !== 'file-reference')) continue
    result.push({ path: a['path'], name: a['name'], bytes: a['bytes'], mime: a['mime'], kind: a['kind'] })
  }
  return result
}

export interface ModelItem extends Base {
  type: 'model'
  text: string
  /** Идут дельты, `message.done` ещё не пришёл. */
  streaming: boolean
  /** `message.done` с ошибкой платформы (`error` на конверте). */
  error?: string
  /** Codex: id элемента — по нему дельты находят свою реплику. */
  itemId?: string
  model?: string
  questions?: Array<{ title: string; options: string[] | null }>
  questionEventId?: number
  questionAnswered?: boolean
}
export interface ToolItem extends Base {
  type: 'tool'
  toolUseId: string
  name: string
  input: Record<string, unknown>
  state: ItemState
  /** Коротко, что вернул инструмент (для раскрытой строки). */
  result?: string
  endTs?: string
  exitCode?: number
  /** Номер `tool.finished`: по нему раскрытая строка догружает вывод (`events.get`). */
  images?: string[]
  endId?: number
  /** Из лёгкой истории (src/core/history.ts): вход урезан и/или вывода нет — полное по `events.get`. */
  elided?: boolean
}
export interface AgentItem extends Base {
  type: 'agent'
  toolUseId: string
  background?: { id: string; type: string; toolUseId?: string; summary?: string; lastEventId?: number }
  subagentType?: string
  description?: string
  model?: string
  state: ItemState
  endTs?: string
  items: ConvItem[]
}
export interface PermItem extends Base {
  type: 'perm'
  permId: string
  toolName: string
  toolUseId?: string
  input: Record<string, unknown>
  /** `expired` — запрос прошлого запуска демона: ответить на него уже нельзя (см. expirePermissions). */
  state: 'pending' | 'allow' | 'deny' | 'expired'
  by?: string
  message?: string
  /** M8d: «В этой сессии» / «Всегда …», предложенные провайдером (пока ждёт). */
  offers?: PermissionOffers
  /** Показанный вход не равен исполняемому (src/perm/broker.ts). */
  concealed?: true
  /** M8d: с какой шириной разрешили — `session` | `rule` (нет — один раз) и правило, если `rule`. */
  scope?: 'session' | 'rule'
  rule?: { kind: string; label: string }
}
export interface NoticeItem extends Base {
  type: 'notice'
  tone: 'fail' | 'wait' | 'info'
  title: string
  text?: string
  /** Сброс лимита, эпоха в секундах — время рисует компонент. */
  resetsAt?: number
}

export type ConvItem = UserItem | ModelItem | ToolItem | AgentItem | PermItem | NoticeItem

export interface Conversation {
  readonly items: readonly ConvItem[]
  readonly lastId: number
}

export const EMPTY_CONVERSATION: Conversation = { items: [], lastId: 0 }

// --- путь к «области»: корень ленты или блок субагента -----------------------

/** Путь индексов до блока субагента с этим toolUseId (или null — нет такого). */
function findAgentPath(items: readonly ConvItem[], toolUseId: string): number[] | null {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i] as ConvItem
    if (it.type !== 'agent') continue
    if ((!it.key.startsWith('bg:') && it.toolUseId === toolUseId) || it.background?.toolUseId === toolUseId) return [i]
    const inner = findAgentPath(it.items, toolUseId)
    if (inner) return [i, ...inner]
  }
  return null
}

/** Заменить список элементов области по пути (копируя только ветку пути). */
function withScope(items: readonly ConvItem[], path: number[], fn: (scope: readonly ConvItem[]) => readonly ConvItem[]): ConvItem[] {
  if (path.length === 0) return fn(items) as ConvItem[]
  const [head, ...rest] = path as [number, ...number[]]
  const agent = items[head] as AgentItem
  const next = items.slice()
  next[head] = { ...agent, items: withScope(agent.items, rest, fn) }
  return next
}

function scopeAt(items: readonly ConvItem[], path: number[]): readonly ConvItem[] {
  let cur = items
  for (const i of path) cur = (cur[i] as AgentItem).items
  return cur
}

/** Найти элемент по предикату в любой области: путь области + индекс в ней. */
function locate(items: readonly ConvItem[], pred: (it: ConvItem) => boolean, path: number[] = []): { path: number[]; index: number } | null {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i] as ConvItem
    if (pred(it)) return { path, index: i }
    if (it.type === 'agent') {
      const inner = locate(it.items, pred, [...path, i])
      if (inner) return inner
    }
  }
  return null
}

function replaceAt(items: readonly ConvItem[], where: { path: number[]; index: number }, fn: (it: ConvItem) => ConvItem): ConvItem[] {
  return withScope(items, where.path, (scope) => {
    const next = scope.slice()
    next[where.index] = fn(scope[where.index] as ConvItem)
    return next
  })
}

/** Текст результата инструмента: строка или массив блоков `{type:'text', text}`; обрезан. */
export function resultText(content: unknown, limit = 4000): string | undefined {
  let s: string | undefined
  if (typeof content === 'string') s = content
  else if (Array.isArray(content)) {
    s = content
      .map((b) => { const o = obj(b); return o && typeof o['text'] === 'string' ? o['text'] : '' })
      .filter(Boolean)
      .join('\n')
  }
  if (!s) return undefined
  return s.length > limit ? `${s.slice(0, limit)}…` : s
}

/**
 * Вход инструмента для раскрытия «Полный ввод и вывод»: поле на строку `ключ: значение`. Многострочная строка
 * (команда с heredoc, текст файла у Write, old_string/new_string у Edit) идёт блоком `ключ: |` — своими строками
 * с отступом 2, а не одной строкой с `\n` внутри, как у JSON.stringify. Остальное — JSON, вложенное — с отступом.
 */
export function toolInputText(input: Record<string, unknown>): string {
  if (!Object.keys(input).length) return '{}'
  const indent = (s: string): string => s.split('\n').map((l) => `  ${l}`).join('\n')
  return Object.entries(input).map(([k, v]) => {
    if (typeof v === 'string' && v.includes('\n')) return `${k}: |\n${indent(v)}`
    const json = JSON.stringify(v, null, 2) ?? String(v)
    return json.includes('\n') ? `${k}:\n${indent(json)}` : `${k}: ${json}`
  }).join('\n')
}

function scopePath(items: readonly ConvItem[], parentId: string | undefined): number[] {
  if (!parentId) return []
  const agentPath = findAgentPath(items, parentId)
  if (agentPath) return agentPath
  const task = locate(items, it => it.type === 'agent' && it.background?.id === parentId)
  return task ? [...task.path,task.index] : []
}

const push = (conv: Conversation, ev: PultEvent, item: ConvItem, parentId?: string): Conversation => ({
  lastId: ev.id,
  items: withScope(conv.items, scopePath(conv.items, parentId), (scope) => [...scope, item]),
})

type ItemLocation = NonNullable<ReturnType<typeof locate>>

function itemAt(items: readonly ConvItem[], location: ItemLocation): ConvItem {
  return scopeAt(items, location.path)[location.index]!
}

function findInScope(items: readonly ConvItem[], parentId: string | undefined, test: (it: ConvItem) => boolean): ItemLocation | null {
  if (!parentId) return locate(items, test)
  const path = scopePath(items, parentId)
  const scope = scopeAt(items, path)
  for (let i = scope.length - 1; i >= 0; i--) if (test(scope[i]!)) return {path, index: i}
  return null
}

function taskState(status: unknown): ItemState | undefined {
  switch (status) {
    case 'running': return 'running'
    case 'completed': return 'ok'
    case 'failed': return 'error'
    case 'interrupted':
    case 'stopped': return 'stopped'
    default: return undefined
  }
}

function backgroundKey(items: readonly ConvItem[], parentPath: number[], id: string): string {
  const ancestors: string[] = []
  for (const index of parentPath) {
    const parent = items[index] as AgentItem
    ancestors.push(parent.toolUseId)
    items = parent.items
  }
  return `bg:${JSON.stringify([...ancestors,id])}`
}

/** One task may first appear in a snapshot and only later acquire its provider tool id. */
function upsertBackground(conv: Conversation, ev: PultEvent, data: Record<string, unknown>, state: ItemState): Conversation {
  const id = str(data['id'])
  if (!id) return conv
  const parentId = str(data['parentId']) ?? ev.parentId
  const toolUseId = str(data['toolUseId']) ?? (ev.provider === 'codex' ? id : undefined)
  const sameTask = (it: ConvItem): boolean => it.type === 'agent' && it.background?.id === id
  let items = conv.items
  let at = findInScope(items, parentId, sameTask)
  const existing = at ? itemAt(items,at) as AgentItem : undefined
  const sameCall = (it: ConvItem): boolean => !!toolUseId && (it.type === 'tool' || it.type === 'agent') &&
    (it.type === 'agent' && it.background ? it.background.toolUseId === toolUseId : it.toolUseId === toolUseId)
  let call = toolUseId ? findInScope(items, parentId, sameCall) : null
  // Identity can arrive after both the anonymous task and a normal provider card.
  if (at && call && itemAt(items, at) !== itemAt(items, call)) {
    const duplicate = at
    items = withScope(items, duplicate.path, scope => scope.filter((_,i) => i !== duplicate.index))
    at = null
    call = findInScope(items, parentId, sameCall)
  }
  at ??= call
  const prev = at ? itemAt(items, at) : undefined
  const agent = prev?.type === 'agent' ? prev : existing
  const description = str(data['description']) || agent?.description
  const type = str(data['type']) || agent?.background?.type || 'task'
  const summary = str(data['summary']) || agent?.background?.summary
  const alias = toolUseId || agent?.background?.toolUseId
  const background = {id, type, ...(alias ? {toolUseId:alias} : {}), ...(summary ? {summary} : {}), lastEventId:ev.id}
  const projected: AgentItem = {
    ...(agent ?? {key:backgroundKey(items, at?.path ?? scopePath(items,parentId), id), id:prev?.id ?? ev.id, ts:prev?.ts ?? ev.ts,
      toolUseId:`background:${id}`, type:'agent', items:prev?.type === 'tool' ? [prev] : []}),
    state, background, ...(agent && prev?.type === 'tool' ? {items:[...agent.items,prev]} : {}), ...(description ? {description} : {}),
  }
  if (state === 'running') delete projected.endTs
  else projected.endTs = ev.ts
  if (at) return {lastId:ev.id, items:replaceAt(items, at, () => projected)}
  return push({...conv,items}, ev, projected, parentId)
}

function applyBackgroundSnapshot(conv: Conversation, ev: PultEvent): Conversation {
  const raw = ev.data['tasks']
  if (!Array.isArray(raw) && ev.data['count'] !== 0) return {...conv,lastId:ev.id}
  const live = new Set<string>()
  let next = conv
  for (const value of Array.isArray(raw) ? raw : []) {
    const task = obj(value)
    const id = str(task?.['id'])
    if (!task || !id) continue
    live.add(id)
    next = upsertBackground(next, ev, task, 'running')
  }
  const closeMissing = (scope: readonly ConvItem[]): ConvItem[] => scope.map(item => {
    if (item.type !== 'agent') return item
    const children = closeMissing(item.items)
    const changed = children.some((child,i) => child !== item.items[i])
    const absent = item.background && !live.has(item.background.id) && item.state === 'running'
    if (!changed && !absent) return item
    return {...item, ...(changed ? {items:children} : {}), ...(absent ? {state:'stopped' as const,endTs:ev.ts} : {})}
  })
  return {lastId:ev.id,items:withScope(next.items, scopePath(next.items,ev.parentId), closeMissing)}
}

// --- причины провала ------------------------------------------------------------

const NET_REASON: Record<string, string> = {
  blocked_country: tr('страна выхода в списке-страже'),
  not_allowed_country: tr('страны выхода нет в списке разрешённых'),
  unknown_location: tr('страну выхода определить не удалось'),
  proxy_dead: tr('прокси не отвечает'),
  no_proxy: tr('режим required, а прокси не задан'),
  api_retry_storm: tr('провайдер не отвечает: повторы подряд'),
}

export function netBlockedText(data: Record<string, unknown>): { title: string; text: string } {
  const reason = str(data['reason']) ?? 'unknown'
  const loc = str(data['loc'])
  const guard = Array.isArray(data['guard']) ? (data['guard'] as unknown[]).filter((x) => typeof x === 'string').join(', ') : ''
  const retries = num(data['retries'])
  const why = NET_REASON[reason] ?? reason
  const parts = [
    loc ? tr`выход: ${loc}` : null,
    guard ? `${data['guardMode'] === 'allow' ? tr('разрешены') : tr('страж')}: ${guard}` : null,
    retries !== undefined ? tr`повторов: ${retries}` : null,
  ].filter(Boolean)
  const todo = reason === 'proxy_dead' ? tr('подними прокси или переключи профиль сети')
    : reason === 'no_proxy' ? tr('укажи network.<провайдер>.proxy или mode "off" в config.json')
    : reason === 'not_allowed_country' ? tr('смени выход VPN на страну из списка или поправь «Настройки» → «Страж сети» и повтори реплику')
    : tr('подними VPN и повтори реплику')
  return { title: tr`Сеть заблокирована стражем — ${why}`, text: `${parts.length ? parts.join(' · ') + ' — ' : ''}${todo}` }
}

// --- свёртка ---------------------------------------------------------------------

export function applyConversation(conv: Conversation, ev: PultEvent): Conversation {
  if (ev.id <= conv.lastId) return conv
  const d = ev.data ?? {}
  const parentId = ev.parentId
  const key = `e${ev.id}`
  const base = { key, id: ev.id, ts: ev.ts }

  switch (ev.kind) {
    case 'message.user': {
      const text = str(d['text']) ?? ''
      const attachments = parseUserAttachments(d['attachments'])
      const questionId = num(d['questionId'])
      if (questionId !== undefined) conv = { ...conv, items: conv.items.map((it) => it.type === 'model' && it.questionEventId === questionId ? { ...it, questionAnswered: true } : it) }
      return push(conv, ev, { ...base, type: 'user', text, ...(attachments.length ? { attachments } : {}), ...(questionId !== undefined ? { questionId } : {}) })
    }

    case 'message.delta': {
      const text = typeof d['text'] === 'string' ? d['text'] : ''
      if (!text) return { ...conv, lastId: ev.id }
      const itemId = str(d['itemId'])
      const path = scopePath(conv.items, parentId)
      const scope = scopeAt(conv.items, path)
      const last = scope[scope.length - 1]
      if (last && last.type === 'model' && last.streaming && (itemId === undefined || last.itemId === undefined || last.itemId === itemId)) {
        return {
          lastId: ev.id,
          items: withScope(conv.items, path, (s) => {
            const next = s.slice()
            next[next.length - 1] = { ...last, text: last.text + text }
            return next
          }),
        }
      }
      return push(conv, ev, { ...base, type: 'model', text, streaming: true, ...(itemId ? { itemId } : {}) }, parentId)
    }

    case 'message.done': {
      const text = typeof d['text'] === 'string' ? d['text'] : ''
      const itemId = str(d['itemId'])
      const error = str(d['error'])
      const model = str(d['model'])
      const questions = !parentId && Array.isArray(d['questions']) ? d['questions'] as ModelItem['questions'] : undefined
      const path = scopePath(conv.items, parentId)
      const scope = scopeAt(conv.items, path)
      // Идущая реплика этой области: последняя по itemId (codex) или просто последняя идущая.
      let idx = -1
      for (let i = scope.length - 1; i >= 0; i--) {
        const it = scope[i] as ConvItem
        if (it.type === 'model' && it.streaming && (itemId === undefined || it.itemId === undefined || it.itemId === itemId)) { idx = i; break }
      }
      if (idx >= 0) {
        const open = scope[idx] as ModelItem
        const done: ModelItem = {
          ...open, text: text || open.text, streaming: false, ...(questions?.length ? { questions, questionEventId: ev.id } : {}),
          ...(error ? { error } : {}), ...(model ? { model } : {}),
        }
        return {
          lastId: ev.id,
          items: withScope(conv.items, path, (s) => {
            const next = s.slice()
            if (!done.text.trim() && !error && !questions?.length) next.splice(idx, 1)
            else next[idx] = done
            return next
          }),
        }
      }
      if (!text.trim() && !error && !questions?.length) return { ...conv, lastId: ev.id }
      return push(conv, ev, {
        ...base, type: 'model', text, streaming: false, ...(questions?.length ? { questions, questionEventId: ev.id } : {}),
        ...(itemId ? { itemId } : {}), ...(error ? { error } : {}), ...(model ? { model } : {}),
      }, parentId)
    }

    case 'background.changed':
      return applyBackgroundSnapshot(conv, ev)
    case 'background.task': {
      const state = taskState(d['status'])
      return state ? {...upsertBackground(conv, ev, d, state), lastId:ev.id} : {...conv,lastId:ev.id}
    }

    case 'tool.called': {
      const toolUseId = str(d['toolUseId']) ?? key
      const owner = findInScope(conv.items, parentId, it => it.type === 'agent' && it.background?.toolUseId === toolUseId)
      if (owner) {
        const tool: ToolItem = {...base,type:'tool',toolUseId,name:str(d['name']) ?? 'tool',input:obj(d['input']) ?? {},state:'running'}
        return {lastId:ev.id,items:replaceAt(conv.items,owner,it => {
          const agent = it as AgentItem
          return {...agent,items:[...agent.items,tool]}
        })}
      }
      return push(conv, ev, {
        ...base, type: 'tool', toolUseId,
        name: str(d['name']) ?? 'tool',
        input: obj(d['input']) ?? {},
        state: 'running',
        ...(d['inputElided'] === true ? { elided: true } : {}),
      }, parentId)
    }

    case 'tool.finished': {
      const toolUseId = str(d['toolUseId'])
      const isError = d['isError'] === true || (num(d['exitCode']) ?? 0) !== 0 || d['status'] === 'failed'
      const result = resultText(d['content'])
      const exitCode = num(d['exitCode'])
      const images = Array.isArray(d['images']) ? d['images'].filter((x): x is string => typeof x === 'string') : []
      const where = toolUseId ? locate(conv.items, (it) => it.type === 'tool' && it.toolUseId === toolUseId) : null
      const patch = {
        state: (d['status'] === 'interrupted' || d['status'] === 'stopped' ? 'stopped' : isError ? 'error' : 'ok') as ItemState,
        endTs: ev.ts,
        endId: ev.id,
        ...(result !== undefined ? { result } : {}),
        ...(images.length ? { images } : {}),
        ...(exitCode !== undefined ? { exitCode } : {}),
        ...(d['elided'] === true ? { elided: true } : {}),
      }
      if (toolUseId && (ev.provider === 'codex' || isError)) {
        const owner = findInScope(conv.items, parentId, it => it.type === 'agent' && it.background?.toolUseId === toolUseId)
        if (owner) conv = {...conv,items:replaceAt(conv.items,owner,it => ({...(it as AgentItem),state:patch.state,endTs:ev.ts}))}
      }
      if (where) return { lastId: ev.id, items: replaceAt(conv.items, where, (it) => ({ ...(it as ToolItem), ...patch })) }
      if (toolUseId) {
        const owner = findInScope(conv.items,parentId,it => it.type === 'agent' && it.background?.toolUseId === toolUseId)
        if (owner) return {lastId:ev.id,items:replaceAt(conv.items,owner,it => {
          const agent = it as AgentItem
          const tool: ToolItem = {...base,type:'tool',toolUseId,name:str(d['name']) ?? 'tool',input:{},...patch}
          return {...agent,items:[...agent.items,tool]}
        })}
      }
      // Конец без начала (у codex часть элементов начала не пишет): строка сразу законченная.
      return push(conv, ev, {
        ...base, type: 'tool', toolUseId: toolUseId ?? key,
        name: str(d['name']) ?? 'tool', input: {}, ...patch,
      }, parentId)
    }

    case 'agent.spawned': {
      const toolUseId = str(d['toolUseId']) ?? key
      const subagentType = str(d['subagentType'])
      const description = str(d['description'])
      const model = str(d['model'])
      const owner = findInScope(conv.items,parentId,it => it.type === 'agent' && it.background?.toolUseId === toolUseId)
      if (owner) return {lastId:ev.id,items:replaceAt(conv.items,owner,it => ({...(it as AgentItem),
        ...(subagentType ? {subagentType} : {}), ...(description ? {description} : {}), ...(model ? {model} : {})}))}
      return push(conv, ev, {
        ...base, type: 'agent', toolUseId, state: 'running', items: [],
        ...(subagentType ? { subagentType } : {}), ...(description ? { description } : {}), ...(model ? { model } : {}),
      }, parentId)
    }

    case 'agent.finished': {
      const toolUseId = str(d['toolUseId'])
      if (!toolUseId) return { ...conv, lastId: ev.id }
      const path = findAgentPath(conv.items, toolUseId)
      if (!path) return { ...conv, lastId: ev.id }
      const isError = d['isError'] === true
      const parentPath = path.slice(0, -1)
      const index = path[path.length - 1] as number
      return {
        lastId: ev.id,
        items: replaceAt(conv.items, { path: parentPath, index }, (it) => ({
          ...(it as AgentItem), state: taskState(d['status']) ?? (isError ? 'error' : 'ok'), endTs: ev.ts,
        })),
      }
    }

    case 'permission.requested': {
      const permId = str(d['id'])
      if (!permId) return { ...conv, lastId: ev.id }
      const toolUseId = str(d['toolUseId'])
      const offers = parseOffers(d['offers'])
      return push(conv, ev, {
        ...base, key: `perm-${permId}-${ev.id}`, type: 'perm', permId,
        toolName: str(d['toolName']) ?? 'tool',
        ...(toolUseId ? { toolUseId } : {}),
        input: obj(d['input']) ?? {},
        ...(offers ? { offers } : {}),
        ...(d['concealed'] === true ? { concealed: true as const } : {}),
        state: 'pending',
      })
    }

    case 'permission.resolved': {
      const permId = str(d['id'])
      if (!permId) return { ...conv, lastId: ev.id }
      const where = locate(conv.items, (it) => it.type === 'perm' && it.permId === permId && it.state === 'pending')
      if (!where) return { ...conv, lastId: ev.id }
      const decision = d['decision'] === 'allow' ? 'allow' : 'deny'
      const by = str(d['by'])
      const message = str(d['message'])
      const scope = decision === 'allow' && (d['scope'] === 'session' || d['scope'] === 'rule') ? d['scope'] : undefined
      const r = obj(d['rule'])
      const rule = scope === 'rule' && r && str(r['label']) ? { kind: str(r['kind']) ?? 'execpolicy', label: str(r['label']) as string } : undefined
      return {
        lastId: ev.id,
        items: replaceAt(conv.items, where, (it) => ({
          ...(it as PermItem), state: decision, ...(by ? { by } : {}), ...(message ? { message } : {}),
          ...(scope ? { scope } : {}), ...(rule ? { rule } : {}),
        })),
      }
    }

    case 'net.blocked': {
      const t = netBlockedText(d)
      return push(conv, ev, { ...base, type: 'notice', tone: 'fail', title: t.title, text: t.text })
    }

    case 'provider.blocked': {
      const provider = str(d['provider']) ?? ev.provider
      const text = str(d['text'])
      return push(conv, ev, {
        ...base, type: 'notice', tone: 'fail',
        title: tr`Провайдер ${provider} остановлен целиком`,
        ...(text ? { text } : {}),
      })
    }

    case 'limit.hit': {
      const resetsAt = num(d['resetsAt'])
      const type = str(d['rateLimitType'])
      // Предупреждение (старые журналы писали его как лимит): «израсходован на N%», а не «исчерпан».
      if (str(d['status']) === 'allowed_warning') {
        const windows = obj(d['windows'])
        const w = type && windows ? obj(windows[type]) : undefined
        const u = w ? num(w['utilization']) : undefined
        return push(conv, ev, {
          ...base, type: 'notice', tone: 'wait',
          title: tr`Лимит ${ev.provider}${type === 'seven_day' ? tr(' на неделю') : type === 'five_hour' ? tr(' на 5 ч') : ''} израсходован${u !== undefined ? tr` на ${Math.round(u * 100)}%` : ''} — работать можно`,
          ...(resetsAt !== undefined ? { resetsAt } : {}),
        })
      }
      return push(conv, ev, {
        ...base, type: 'notice', tone: 'wait',
        title: tr`Лимит ${ev.provider} исчерпан${type ? ` (${type})` : ''}`,
        ...(resetsAt !== undefined ? { resetsAt } : {}),
      })
    }

    case 'browser.install': {
      // О3: ход пошёл без браузера (`skipped`: не поставился, режим bypassPermissions) или Codex применит смену
      // браузера после перезапуска демона (`pending`). Установка у демона (`started|done|failed`) — без заметки.
      const state = str(d['state'])
      if (state !== 'skipped' && state !== 'pending') return { ...conv, lastId: ev.id }
      return push(conv, ev, {
        ...base, type: 'notice', tone: 'wait',
        title: state === 'skipped' ? tr('Ход без браузера') : tr('Браузер — после перезапуска демона'),
        text: str(d['reason']) ?? '',
      })
    }

    case 'session.started':
      if (d['reason'] !== 'active_writer_fork') return { ...conv, lastId: ev.id }
      return push(conv, ev, {
        ...base, type: 'notice', tone: 'info',
        title: tr('Пульт продолжил чат в копии истории'),
        text: tr('Исходный чат открыт в другом процессе Codex. Новые сообщения сохраняются в этой копии.'),
      })

    case 'session.configured': {
      // M8f: модель, усилие или режим сменили — тихая строка «… — со следующего хода» (и о браузере, если он выключен
      // или возвращён режимом).
      // Ход идёт не на тех настройках, что в подвале (идут фоновые задачи), — заметка адаптера словами.
      const notice = str(d['notice'])
      // Шаг A: полный доступ не действует (нет согласия) или провайдер запущен не в том режиме — красным: это о правах.
      const accessNote = str(d['access'])
      if (notice) return push(conv, ev, { ...base, type: 'notice', tone: accessNote === 'mismatch' ? 'fail' : 'wait', title: notice })
      const changes = (obj(d['changes']) ?? {}) as ConfigureChanges
      const when = str(d['when']) === 'after_background' ? 'after_background' : 'next_turn'
      const note = browserNote(changes)
      // Шаг A: смена доступа — своя строка «Доступ: Правки в папке → Полный доступ» (одна на смену, кадр 05), при
      // понижении во время хода — «… · применится, когда закончится текущий ход» (кадр 11). Прочее (модель, усилие) — ниже.
      const acc = accessChangeLine(changes, d['pending'] === true, when)
      if (acc) {
        const { approval: _a, ...rest } = changes
        const other = describeChanges(rest, when)
        const extra = [other, note].filter(Boolean).join(' · ')
        return push(conv, ev, { ...base, type: 'notice', tone: acc.full ? 'fail' : 'info', title: acc.title, ...(extra ? { text: extra } : {}) })
      }
      const title = describeChanges(changes, when)
      if (!title) return { ...conv, lastId: ev.id }
      return push(conv, ev, { ...base, type: 'notice', tone: 'info', title, ...(note ? { text: note } : {}) })
    }

    case 'turn.stalled': {
      // Сторож тишины демона (О2): ход давно молчит. Ход не обрывается — решает человек: «Стоп» или ждать.
      const ms = num(d['silentForMs'])
      return push(conv, ev, {
        ...base, type: 'notice', tone: 'wait', title: tr('Похоже, завис'),
        text: tr`${ms !== undefined ? tr`ход молчит ${Math.max(1, Math.round(ms / 60_000))} мин` : tr('ход давно молчит')} — останови его «Стоп» или подожди`,
      })
    }

    case 'status.changed': {
      const status = str(d['status'])
      if (status === 'interrupted') {
        return settle(push(conv, ev, { ...base, type: 'notice', tone: 'info', title: tr('Ход остановлен') }), ev.id, ev.ts)
      }
      if (status === 'failed') {
        // Провал, о котором уже сказала строка стража или остановки провайдера, второй раз не пишем.
        if (d['reason'] === 'net_blocked') return settle(conv, ev.id, ev.ts)
        const last = conv.items[conv.items.length - 1]
        if (last && last.type === 'notice' && last.tone === 'fail' && ev.id - last.id <= 5) return settle(conv, ev.id, ev.ts)
        const text = str(d['message']) ?? str(d['error']) ?? str(d['errorCode'])
        return settle(push(conv, ev, { ...base, type: 'notice', tone: 'fail', title: tr('Ход не удался'), ...(text ? { text } : {}) }), ev.id, ev.ts)
      }
      // Ход закончился — все «идущие» реплики и инструменты этого хода больше не идут.
      if (status === 'idle' || status === 'done') return settle(conv, ev.id)
      return { ...conv, lastId: ev.id }
    }

    default:
      return { ...conv, lastId: ev.id }
  }
}

/**
 * Ход закончен (готов, остановлен, провален): незакрытая реплика перестаёт «печатать».
 * Обычный конец (`idle`) инструменты не трогает — их закрывает свой конец. Но у прерванного или
 * проваленного хода своего конца может не быть вовсе: `stop` убивает процесс claude, и
 * `tool_result` для открытых инструментов и субагентов уже не придёт — спиннер крутился бы
 * вечно (и после рестарта тоже: свёртка журнала воспроизводит то же). Поэтому `stoppedAt`
 * (время конца хода) переводит всё ещё `running` в `stopped`.
 */
function settle(conv: Conversation, id: number, stoppedAt?: string): Conversation {
  let changed = false
  const fix = (items: readonly ConvItem[]): ConvItem[] => items.map((it) => {
    if (it.type === 'model' && it.streaming) { changed = true; return { ...it, streaming: false } }
    if (it.type === 'tool' && stoppedAt && it.state === 'running') { changed = true; return { ...it, state: 'stopped', endTs: stoppedAt } }
    if (it.type === 'agent') {
      if (it.background && stoppedAt) return it
      const inner = fix(it.items)
      const innerChanged = inner.some((x, i) => x !== it.items[i])
      const stop = stoppedAt !== undefined && it.state === 'running'
      if (stop) changed = true
      if (!innerChanged && !stop) return it
      return { ...it, ...(innerChanged ? { items: inner } : {}), ...(stop ? { state: 'stopped' as const, endTs: stoppedAt } : {}) }
    }
    return it
  })
  const items = fix(conv.items)
  return changed ? { items, lastId: id } : { ...conv, lastId: id }
}

export function foldConversation(events: readonly PultEvent[], start: Conversation = EMPTY_CONVERSATION): Conversation {
  let c = start
  for (const ev of events) c = applyConversation(c, ev)
  return c
}

/** Сколько всего элементов (с вложенными) — для тестов и счётчиков. */
export function countItems(items: readonly ConvItem[]): number {
  let n = 0
  for (const it of items) n += 1 + (it.type === 'agent' ? countItems(it.items) : 0)
  return n
}

/**
 * M8e: что кладёт в буфер «Копировать» у реплики — ИСХОДНЫЙ текст (Markdown как набран или как пришёл), а не
 * нарисованное. У реплики модели, которая ещё печатает, и у прочих строк ленты кнопки нет — `null`.
 */
export function messageSource(it: ConvItem): string | null {
  if (it.type === 'user') return it.text || null
  if (it.type === 'model' && !it.streaming && it.text) return it.text
  return null
}

/** Короткая подпись инструмента для свёрнутой строки — та же, что у строки фазы хода (демон считает её сам). */
export { toolSummary } from '../../../src/sessions/turnPhase.js'

/**
 * Форматтер длительности на язык: `toLocaleString` с опциями заводит новый Intl.NumberFormat на КАЖДЫЙ вызов, и
 * в ленте на сотни строк инструментов это была заметная доля открытия большого чата (замер 06.11.2026).
 */
const secondsFormat = new Map<string, Intl.NumberFormat>()

/** Длительность в секундах по-русски: «0,3 с», а не «0.3 с» (`toFixed` всегда пишет точку). */
export function formatSeconds(ms: number): string {
  const locale = getLanguage() === 'ru' ? 'ru-RU' : 'en-US'
  let f = secondsFormat.get(locale)
  if (!f) { f = new Intl.NumberFormat(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 }); secondsFormat.set(locale, f) }
  return tr`${f.format(ms / 1000)} с`
}

/**
 * Демон стартовал заново: все ещё «ждущие» карточки разрешений в ленте — от прошлого запуска.
 * Их брокер умер вместе с процессом (после аварии `permission.resolved` так и не пишется), и
 * кнопки на такой карточке ушли бы в новый брокер. Карточка гаснет в `expired` — без кнопок.
 */
export function expirePermissions(conv: Conversation): Conversation {
  return expirePermissionsBefore(conv, Number.POSITIVE_INFINITY)
}

/**
 * Гасит неотвеченные карточки, заведённые раньше события `beforeId` (обычно — последнего
 * `daemon.started`): запрос прошлого запуска демона ответить уже нельзя. Лента из истории не видит
 * перезапусков (их события в сессии демона), поэтому граница приходит снаружи — из снимка.
 */
export function expirePermissionsBefore(conv: Conversation, beforeId: number): Conversation {
  let changed = false
  const fix = (items: readonly ConvItem[]): ConvItem[] => items.map((it) => {
    if (it.type === 'perm' && it.state === 'pending' && it.id < beforeId) { changed = true; return { ...it, state: 'expired' } }
    if (it.type === 'agent') {
      const inner = fix(it.items)
      if (it.background && (it.background.lastEventId ?? it.id) < beforeId && it.state === 'running') {
        changed = true
        return {...it,state:'stopped',items:inner.map(child => child.type === 'tool' && child.state === 'running' ? {...child,state:'stopped'} : child)}
      }
      return inner.some((x, i) => x !== it.items[i]) ? { ...it, items: inner } : it
    }
    return it
  })
  const items = fix(conv.items)
  return changed ? { ...conv, items } : conv
}


/** Question and reply can arrive on separate history pages. Reconcile after joining them. */
export function reconcileAsyncAnswers(items: readonly ConvItem[]): readonly ConvItem[] {
  const answered = new Set(items.flatMap(it => it.type === 'user' && it.questionId !== undefined ? [it.questionId] : []))
  if (!items.some(it => it.type === 'model' && !it.questionAnswered && it.questionEventId !== undefined && answered.has(it.questionEventId))) return items
  return items.map(it => it.type === 'model' && it.questionEventId !== undefined && answered.has(it.questionEventId) ? { ...it, questionAnswered: true } : it)
}
