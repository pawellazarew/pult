import { t as tr } from './i18n.js'
import { refreshLanguage } from './language.js'
import { getLanguage, isLanguageSetting } from '../../src/i18n/core.js'
// main-процесс окна Пульта (docs/12 §2). Тонкая оболочка: находит пакет pult, поднимает демона
// тем же кодом, что и CLI (`ensureDaemon` пакета), держит одно соединение клиента `shell`, отдаёт
// интерфейс из `<пакет>/dist/ui` по `app://pult/` и пропускает к демону только белый список методов.
// Ещё держит значок в строке меню macOS (модель меню — tray.ts): он живёт и без окна, — и
// принимает ссылки `pult://` (pultUrl.ts, docs/14 О3).
//
// Токен демона живёт только здесь: рендерер его не видит и подключиться к сокету не может (путь
// сокета и PULT_HOME виден ему в daemon.status/doctor.run — это не секрет: без токена рукопожатие
// не пройдёт, а песочница рендерера unix-сокетов не открывает).

import { packFlowValue, unpackFlowValue, dropFlowTransfer, type FlowEnvelope } from '../../src/flows/transfer.js'
import { appendFileSync, mkdirSync, renameSync, existsSync, realpathSync, readFileSync, writeFileSync, statSync, accessSync, constants as fsConstants } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  app, BrowserWindow, clipboard, crashReporter, dialog, ipcMain, Menu, nativeImage, Notification, powerMonitor, protocol, session, shell, systemPreferences, Tray, WebContentsView,
} from 'electron'
import type { IpcMainEvent, IpcMainInvokeEvent, MenuItemConstructorOptions, NativeImage, WebContents } from 'electron'
import { readScopedImage } from '../../src/core/images.js'
import { isRustPreview, rustPreviewHome } from '../../src/core/rustPreview.js'
import { LocalSpeech } from './speech.js'
import { SpeechAnalysis } from './speech-analysis.js'
import { Maintenance } from './maintenance.js'
import { execAsync } from '../../src/env/exec.js'
import { observeProviderTool } from '../../src/env/providerIdentity.js'
import { buildChildEnv } from '../../src/env/allowlist.js'
import { redactString } from '../../src/core/log.js'
import { HtmlPreviews, HTML_PREVIEW_SCHEME } from './htmlPreview.js'
import { localFile } from './localFile.js'
import { listWorkspaceFiles, readWorkspaceFile } from '../../src/core/fileBrowser.js'
import { referencesFile } from '../../src/core/fileReferences.js'
import { APP_INDEX, APP_ORIGIN, APP_SCHEME, appHeaders, mimeOf, resolveAppPath } from './appPath.js'
import { parseBackoff } from './backoff.js'
import { readClipboardImageBytes, saveClipboardImage, SaveRate } from './clipboardImage.js'
import type { ClipboardItemsLike, SaveImageResult } from './clipboardImage.js'
import { readClipboardPaths } from './clipboardPaths.js'
import { importAttachment, importStoredAttachment, previewAttachment } from './attachmentStore.js'
import { BRIDGE_VERSION, IPC, isAllowedMethod, sanitizeParams, SUBSCRIBE_VIA_BRIDGE } from './contract.js'
import type { CallReply, ConnState, DaemonStatus, NavTarget, NotifyTarget } from './contract.js'
import { externalUrl } from './externalUrl.js'
import { DaemonLink } from './link.js'
import { RuntimeWeb, isCreatingRuntimeWeb } from './runtimeWeb.js'
import { runtimeSessionId, runtimeViewAuthorized, runtimeWebPartition } from './runtimeWebPolicy.js'
import { startRuntimeHost } from './runtimeHost.js'
import { locatePackage, resolveNode } from './locate.js'
import { isNotifyKind, notificationSound } from './notifySound.js'
import { createNotificationRouter, sanitizeTarget } from './notifications.js'
import { EventEmitter } from 'node:events'
import { checkPultUrl, LINK_GAP_MS, LinkGate, LinkRate, linkFromArgv, linkTarget, matchKnownPath, PULT_SCHEME } from './pultUrl.js'
import type { FsProbe } from './locate.js'
import { menuLabel, pendingFrom, sessionsFrom, trayModel } from './tray.js'
import type { TrayAction, TrayInput, TrayItem, TrayModel } from './tray.js'

type ClientModule = typeof import('../../src/cli/client.js')
type StartModule = typeof import('../../src/cli/startOnDemand.js')
type PathsModule = typeof import('../../src/core/paths.js')

const HERE = path.dirname(fileURLToPath(import.meta.url))
const TEST_MODE = process.env['PULT_TEST'] === '1'
const TEST_BACKGROUND_WINDOW = TEST_MODE && process.env['PULT_TEST_BACKGROUND_WINDOW'] === '1'
const RUST_PREVIEW_HOME = isRustPreview() ? rustPreviewHome() : null

// Схема регистрируется ДО ready: standard + secure дают окну настоящий origin `app://pult`,
// на котором работают CSP 'self' и модульные скрипты.
const htmlPreviews = new HtmlPreviews()

protocol.registerSchemesAsPrivileged([
  { scheme: HTML_PREVIEW_SCHEME, privileges: { standard: true, secure: true } },
  { scheme: APP_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, codeCache: true } },
])

const realFs: FsProbe = {
  isFile: (p) => { try { return statSync(p).isFile() } catch { return false } },
  isExecutable: (p) => {
    try { accessSync(p, fsConstants.X_OK); return statSync(p).isFile() } catch { return false }
  },
  read: (p) => { try { return readFileSync(p, 'utf8') } catch { return null } },
}

function log(msg: string, extra?: Record<string, unknown>): void {
  process.stderr.write(`pult-shell: ${msg}${extra ? ' ' + JSON.stringify(extra) : ''}\n`)
}

let mainWindow: BrowserWindow | null = null
let link: DaemonLink | null = null
function crashRecord(reason: string, detail: string): void {
  try {
    const dir = path.join(pultHome || process.env.PULT_HOME || path.join(app.getPath('home'), '.pult'), 'logs')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const file = path.join(dir, 'app-crashes.jsonl')
    if (existsSync(file) && statSync(file).size > 2_000_000) renameSync(file, file + '.1')
    appendFileSync(file, JSON.stringify({ time: new Date().toISOString(), reason, detail: redactString(detail.slice(0,16000)) }) + '\n', {mode: 0o600})
  } catch { /* A failed disk must not mask the original crash. */ }
}
process.on('uncaughtExceptionMonitor', err => crashRecord('main', err.stack || err.message))
app.on('render-process-gone', (_event, contents, detail) => {
  if (detail.reason === 'clean-exit') return
  crashRecord('renderer', JSON.stringify({id:contents.id, ...detail}))
  if (mainWindow?.webContents === contents) mainWindow.destroy()
})
app.on('child-process-gone', (_event, detail) => {
  if (detail.reason !== 'clean-exit') crashRecord('child', JSON.stringify(detail))
})
let uiRoot = ''
/** PULT_HOME — из paths() пакета, как у демона; пусто до boot. */
let speech: LocalSpeech | null = null
const speechAnalysis = new SpeechAnalysis()
let microphoneUntil = 0
let pultHome = ''
let maintenance: Maintenance | null = null
let daemonActionBusy = false
let setPackageLanguage: ((value: 'ru' | 'en') => void) | null = null
let tray: Tray | null = null
let runtimeWeb: RuntimeWeb | null = null
let stopRuntimeHost: (() => void) | null = null

type TestNotice = { id: string; title?: string; body?: string; target: NotifyTarget; kind?: string; sound?: string; silent?: boolean }
type NotificationTestGlobals = {
  __pultTestNotifications?: TestNotice[]
  __pultTestNotificationClick?: (id: string) => boolean
}
const testNotices = new Map<string, WeakRef<EventEmitter>>()
const notifications = createNotificationRouter({
  create(options) {
    if (!TEST_MODE) return new Notification(options)
    // Тот же жизненный цикл и обработчик click, без настоящего Notification Center в e2e.
    // WeakRef не удерживает объект: сильную ссылку обязан держать production-маршрутизатор.
    const n = Object.assign(new EventEmitter(), { id: options.id, show() {} })
    testNotices.set(n.id, new WeakRef(n))
    return n
  },
  open: (target) => openAt(target),
  ...(process.platform === 'darwin' && !TEST_MODE ? { history: () => Notification.getHistory() } : {}),
  warn: (message) => log(message),
})
if (TEST_MODE) {
  ;(globalThis as NotificationTestGlobals).__pultTestNotificationClick = (id) => {
    const n = testNotices.get(id)?.deref()
    if (!n) return false
    n.emit('click')
    testNotices.delete(id)
    return true
  }
}
const saveRate = new SaveRate(1000)

/** Только наше окно и только наша страница: IPC из чужого фрейма молча отвергается. */
function trusted(e: IpcMainEvent | IpcMainInvokeEvent): boolean {
  const url = e.senderFrame?.url ?? ''
  return url.startsWith(`${APP_ORIGIN}/`) && BrowserWindow.fromWebContents(e.sender) !== null
}

function broadcast(channel: string, ...args: unknown[]): void {
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed() && !w.webContents.isDestroyed()) w.webContents.send(channel, ...args)
  }
}

function fail(code: string, message: string): CallReply {
  return { ok: false, error: { code, message } }
}

function toReply(e: unknown): CallReply {
  const code = typeof (e as { code?: unknown })?.code === 'string' ? (e as { code: string }).code : 'internal'
  return fail(code, (e as Error)?.message ?? String(e))
}

function registerAppProtocol(): void {
  protocol.handle(HTML_PREVIEW_SCHEME, (req) => htmlPreviews.response(req.url))
  const notFound = (): Response => new Response('not found', { status: 404, headers: { 'content-type': 'text/plain' } })
  protocol.handle(APP_SCHEME, (req) => {
    const file = resolveAppPath(uiRoot, req.url)
    if (!file) return notFound()
    let real: string
    try { real = realpathSync(file) } catch { return notFound() }
    // Симлинк внутри dist/ui, указывающий наружу, — тоже выход за корень.
    const rel = path.relative(uiRoot, real)
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return notFound()
    const type = mimeOf(real)
    if (!type || !realFs.isFile(real)) return notFound()
    return new Response(readFileSync(real), { status: 200, headers: appHeaders(type) })
  })
}

function createWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 900,
    minHeight: 560,
    show: false,
    focusable: !TEST_BACKGROUND_WINDOW,
    title: RUST_PREVIEW_HOME ? 'Pult Rust' : tr('Пульт'),
    backgroundColor: '#0E141B',
    webPreferences: {
      preload: path.join(HERE, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      navigateOnDragDrop: false,
      spellcheck: false,
      devTools: !app.isPackaged || TEST_MODE,
    },
  })
  if (RUST_PREVIEW_HOME) win.on('page-title-updated', event => event.preventDefault())
  win.once('ready-to-show', () => TEST_BACKGROUND_WINDOW ? win.showInactive() : win.show())
  win.on('focus', () => { void link?.checkConnection() })
  win.on('closed', () => {
    speech?.cancel()
    speechAnalysis.cancel()
    microphoneUntil = 0
    if (mainWindow === win) mainWindow = null
  })
  const wcId = win.webContents.id
  win.webContents.once('destroyed', () => link?.unsubscribePrefix(`${wcId}:`))
  void win.loadURL(APP_INDEX)
  return win
}

function showWindow(): BrowserWindow {
  if (!mainWindow || mainWindow.isDestroyed()) mainWindow = createWindow()
  if (mainWindow.isMinimized()) mainWindow.restore()
  if (TEST_BACKGROUND_WINDOW) mainWindow.showInactive()
  else {
    mainWindow.show()
    mainWindow.focus()
  }
  return mainWindow
}

/** Открыть окно и повести его к сессии, запросу или диалогу новой сессии (уведомление, строка меню, ссылка). */
function openAt(t: NavTarget): void {
  const w = showWindow()
  if (!t.sessionId && !t.permId && !t.newSession && !t.inbox) return
  // Окно могли закрыть: showWindow создал новое, и страница ещё грузится. Кадр, отправленный
  // сейчас, ушёл бы до preload и потерялся — окно открылось бы не на той сессии. Ждём конца
  // загрузки; дальше до подписки интерфейса кадр держит preload.
  if (w.webContents.isLoading()) w.webContents.once('did-finish-load', () => w.webContents.send(IPC.navigate, t))
  else w.webContents.send(IPC.navigate, t)
}

// ------------------------------------------------------------------ ссылки pult:// (docs/14 О3)
// macOS шлёт `open-url` (в том числе до `ready`, если ссылка и запустила приложение), Linux —
// второй экземпляр с адресом в argv или адрес в argv первого. Всё сходится в `openLink`: разбор
// (pultUrl.ts), предел частоты, отказ — строка в лог без самой ссылки, годная — в ворота до конца
// boot(). На выходе из ворот папка `pult://new` сверяется с проектами и сессиями демона.

type LinkTestGlobals = {
  __pultTestLinks?: Array<{ via: string; ok: boolean; reason?: string; target?: NavTarget }>
  __pultTestLinkDelivered?: NavTarget[]
  __pultTestProtocolClient?: boolean
}

// Тестовый прогон может сжать окно предела частоты, чтобы шаги e2e не ждали по полторы секунды.
const linkGapEnv = TEST_MODE ? Number(process.env['PULT_TEST_LINK_GAP_MS']) : NaN
const linkRate = new LinkRate(Number.isFinite(linkGapEnv) && linkGapEnv >= 0 ? linkGapEnv : LINK_GAP_MS)
/** Ждать демона ради сверки папки — не дольше: холодный старт службы укладывается в секунды. */
const LINK_VET_WAIT_MS = 15_000

const linkGate = new LinkGate<NavTarget>((t) => {
  void vetLinkPath(t).then((v) => {
    if (TEST_MODE) ((globalThis as LinkTestGlobals).__pultTestLinkDelivered ??= []).push(v)
    // Без `steal`: окно встаёт впереди, когда человек сам переключится, — значок в доке подпрыгнет.
    // Чужая ссылка не должна выхватывать клавиатуру у приложения, в котором человек печатает.
    if (process.platform === 'darwin' && !TEST_MODE) app.focus()
    openAt(v)
  })
}, (why) => {
  log(why === 'overwritten' ? tr('ссылка pult:// вытеснена следующей до старта окна') : tr('ссылка pult:// потеряна: окно не поднялось'))
})

const realpathOrNull = (p: string): string | null => { try { return realpathSync(p) } catch { return null } }

/** Проекты и папки сессий демона; демон не поднялся за LINK_VET_WAIT_MS или отказал — `null`. */
async function knownFolders(): Promise<string[] | null> {
  const deadline = Date.now() + LINK_VET_WAIT_MS
  while (link && link.current.state !== 'up' && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100))
  const l = link
  if (!l || l.current.state !== 'up') return null
  try {
    const [pl, al] = await Promise.all([l.call('project.list', {}), l.call('agent.list', {})])
    const projects = (pl as { projects?: Array<{ path?: unknown }> } | null)?.projects ?? []
    const sessions = (al as { sessions?: Array<{ cwd?: unknown }> } | null)?.sessions ?? []
    return [...projects.map((p) => p.path), ...sessions.map((s) => s.cwd)].filter((p): p is string => typeof p === 'string')
  } catch {
    return null
  }
}

/**
 * Папка ссылки → знакомая папка или ничего. Сессия в чужой папке исполняет её хуки и настройки
 * проекта, поэтому незнакомую папку окно не подставляет: `pathRejected`, выбирает человек.
 */
async function vetLinkPath(t: NavTarget): Promise<NavTarget> {
  const ns = t.newSession
  if (!ns?.path) return t
  const { path: p, ...rest } = ns
  const known = await knownFolders()
  const hit = known ? matchKnownPath(p, known, realpathOrNull) : null
  if (!hit) log(tr('ссылка pult://: папка не из проектов и сессий — выбирает человек'), { checked: known !== null })
  return { ...t, newSession: hit ? { ...rest, path: hit } : { ...rest, pathRejected: true } }
}

/** Принять ссылку. `false` — отвергнута или отброшена пределом частоты (окно тогда поднимает вызывающий). */
function openLink(raw: unknown, via: 'open-url' | 'argv'): boolean {
  const r = checkPultUrl(raw)
  const rec = (e: NonNullable<LinkTestGlobals['__pultTestLinks']>[number]): void => {
    if (TEST_MODE) ((globalThis as LinkTestGlobals).__pultTestLinks ??= []).push(e)
  }
  if (!r.ok) {
    rec({ via, ok: false, reason: r.reason })
    // Саму ссылку не пишем: в реплике может быть личное. Длины хватит, чтобы узнать свою.
    log(tr('ссылка pult:// отвергнута'), { via, reason: r.reason, length: typeof raw === 'string' ? raw.length : null })
    return false
  }
  if (!linkRate.allow(Date.now())) {
    rec({ via, ok: false, reason: tr('частая ссылка') })
    log(tr('ссылка pult:// отброшена: предыдущая пришла только что'), { via, type: r.link.type })
    return false
  }
  rec({ via, ok: true, target: linkTarget(r.link) })
  log(tr('ссылка pult://'), { via, type: r.link.type })
  linkGate.offer(linkTarget(r.link))
  return true
}

// ------------------------------------------------------------------ строка меню (docs/12 §2)
// Значок со счётчиком ждущих запросов и меню: что ждёт человека, какие сессии есть, «Открыть
// Пульт», «Выйти». Обновляется по событиям демона и по смене связи — одним обновлением на пачку
// (TRAY_COALESCE_MS), тремя вызовами: `daemon.status`, `agent.list`, `perm.list`. Опроса нет.

const TRAY_COALESCE_MS = 200
/**
 * События, после которых меню и значок на доке устарели. О2: лимит и стражи — новые непрочитанные
 * ошибки. Отметку «видел» (`agent.seen`) демон событием не пишет: её из окна ловит обработчик `call`.
 */
const TRAY_EVENTS = new Set([
  'status.changed', 'permission.requested', 'permission.resolved', 'session.started', 'session.ended', 'daemon.started',
  'limit.hit', 'net.blocked', 'provider.blocked',
  // Сторож тишины: «похоже, завис» — непрочитанная ошибка, значок на доке растёт.
  'turn.stalled',
])
/** Методы окна, после которых меняется непрочитанное — значок на доке пересчитывается сразу. */
const TRAY_METHODS = new Set(['agent.seen', 'agent.retry', 'agent.rm'])

let trayTimer: ReturnType<typeof setTimeout> | null = null
let trayBusy = false
let trayAgain = false
let traySubscribed = false
let trayLast: TrayModel | null = null

type TrayTestGlobals = {
  __pultTestTray?: TrayModel
  __pultTestTrayIcon?: { empty: boolean; template: boolean; width: number; height: number; scales: number[] }
  __pultTestTrayClick?: (id: string) => boolean
}

function trayIcon(): NativeImage {
  // Рядом с dist/main.js: в рабочей копии — shell/build, в собранном приложении — build/ внутри
  // app.asar (electron-builder кладёт его по `files`). Вариант @2x nativeImage находит сам по имени.
  const icon = nativeImage.createFromPath(path.join(HERE, '..', 'build', 'trayTemplate.png'))
  // Имя на `Template` уже делает значок шаблонным (цвет подставляет система); явно — на случай
  // переименования файла.
  icon.setTemplateImage(true)
  return icon
}

function createTray(): void {
  const icon = trayIcon()
  const info = { empty: icon.isEmpty(), template: icon.isTemplateImage(), ...icon.getSize(), scales: icon.getScaleFactors() }
  if (info.empty) log(tr('трей: значок не загрузился'), { dir: path.join(HERE, '..', 'build') })
  tray = new Tray(icon)
  log(tr('трей поднят'), info)
  if (TEST_MODE) {
    const g = globalThis as TrayTestGlobals
    g.__pultTestTrayIcon = info
    // e2e жмёт пункт меню по id: нативное меню Playwright не открыть.
    g.__pultTestTrayClick = (id: string): boolean => {
      const item = trayLast?.items.find((i): i is Extract<TrayItem, { kind: 'item' }> => i.kind === 'item' && i.id === id)
      if (!item?.action || !item.enabled) return false
      runTrayAction(item.action)
      return true
    }
  }
  applyTray(trayModel({ conn: link?.current ?? { state: 'connecting', attempt: 0 }, status: null, sessions: null, pending: null }))
}

function runTrayAction(a: TrayAction): void {
  if (a.kind === 'quit') {
    // Выходит только оболочка: before-quit закрывает соединение, демон и сессии живут дальше.
    app.quit()
    return
  }
  if (!link) return
  // Клик в строке меню приложение не активирует: без этого окно встало бы позади текущего.
  // Тестовый прогон фокус у человека не отбирает.
  if (process.platform === 'darwin' && !TEST_MODE) app.focus({ steal: true })
  openAt(a.target)
}

function toMenuItem(i: TrayItem): MenuItemConstructorOptions {
  if (i.kind === 'separator') return { type: 'separator' }
  if (i.kind === 'header') return { type: 'header', label: menuLabel(i.label) }
  const action = i.action
  return {
    label: menuLabel(i.label),
    enabled: i.enabled,
    ...(i.sublabel ? { sublabel: i.sublabel, toolTip: i.sublabel } : {}),
    ...(action ? { click: () => runTrayAction(action) } : {}),
  }
}

function applyTray(m: TrayModel): void {
  if (!tray || tray.isDestroyed()) return
  trayLast = m
  // Значок на доке — та же модель, что и меню: одно обновление на пачку событий (docs/14 О2).
  if (process.platform === 'darwin') app.dock?.setBadge(m.badge)
  tray.setTitle(m.title, { fontType: 'monospacedDigit' })
  tray.setToolTip(m.tooltip)
  tray.setContextMenu(Menu.buildFromTemplate(m.items.map(toMenuItem)))
  if (TEST_MODE) (globalThis as TrayTestGlobals).__pultTestTray = m
}

/** Обновить меню. События идут пачками (ход — десятки кадров): одно обновление на пачку. */
function scheduleTray(): void {
  if (!tray || trayTimer) return
  trayTimer = setTimeout(() => { trayTimer = null; void refreshTray() }, TRAY_COALESCE_MS)
}

async function refreshTray(): Promise<void> {
  refreshLanguage(pultHome, app.getLocale())
  setPackageLanguage?.(getLanguage())
  if (!tray || !link) return
  if (trayBusy) { trayAgain = true; return }
  trayBusy = true
  try {
    const l = link
    const input: TrayInput = { conn: l.current, status: null, sessions: null, pending: null }
    if (l.current.state === 'up') {
      const [st, ls, pl] = await Promise.allSettled([l.call('daemon.status'), l.call('agent.list', {}), l.call('perm.list', {})])
      const status = st.status === 'fulfilled' ? (st.value as DaemonStatus) : null
      input.status = status
      input.sessions = ls.status === 'fulfilled' ? sessionsFrom(ls.value) : null
      input.pending = pl.status === 'fulfilled' ? pendingFrom(pl.value) : null
      // Подписка — одна на жизнь оболочки, с курсора «сейчас»: прошлое журнала меню не нужно,
      // списки только что прочитаны. После переподключения пропущенное доигрывает DaemonLink.
      if (!traySubscribed && status && Number.isInteger(status.lastEventId)) {
        traySubscribed = true
        l.subscribe('tray', status.lastEventId, (ev) => { if (TRAY_EVENTS.has(ev.kind)) scheduleTray() })
      }
    }
    // Связь могла уйти, пока шли вызовы: модель строится по состоянию на конец, а не на начало.
    input.conn = l.current
    applyTray(trayModel(input))
  } finally {
    trayBusy = false
    if (trayAgain) { trayAgain = false; scheduleTray() }
  }
}

function stopTray(): void {
  if (trayTimer) { clearTimeout(trayTimer); trayTimer = null }
  tray?.destroy()
  tray = null
}

function hardenWebContents(): void {
  app.on('web-contents-created', (_e, contents: WebContents) => {
    // RuntimeWeb installs its own navigation policy before the first URL is loaded.
    if (isCreatingRuntimeWeb()) return
    contents.on('will-navigate', (ev) => ev.preventDefault())
    contents.on('will-redirect', (ev) => ev.preventDefault())
    contents.on('will-attach-webview', (ev) => ev.preventDefault())
    contents.setWindowOpenHandler(() => ({ action: 'deny' }))
  })
}

/** cwd берём у демона, не от renderer. Даже знакомый sessionId не даёт доступ к чужому media. */
async function imageForSession(sessionId: unknown, source: unknown) {
  if (!link || !pultHome || typeof sessionId !== 'string' || typeof source !== 'string') throw new Error(tr('Изображение недоступно'))
  const result = await link.call('agent.list', {}) as { sessions?: Array<{ name?: unknown; cwd?: unknown }> }
  const rec = result.sessions?.find((s) => s.name === sessionId)
  if (!rec || typeof rec.cwd !== 'string') throw new Error(tr('Сессия недоступна'))
  return readScopedImage({ home: pultHome, sessionId, cwd: rec.cwd, codexHome: process.env['CODEX_HOME'] }, source)
}

function registerIpc(): void {
  ipcMain.handle('pult:flows', async (e, method: string, route: string, body: unknown) => {
    if (!trusted(e) || e.sender !== mainWindow?.webContents || e.senderFrame !== e.sender.mainFrame || e.senderFrame.url !== APP_INDEX) throw Error('Недоверенное окно')
    if (method === 'POST' && route === '/api/crash') {
      const crash = body as {message?:string;stack?:string} | null
      crashRecord('flows', String(crash?.stack || crash?.message || 'Unknown error'))
      return {}
    }
    if (!pultHome || !link) throw Error('Пульт ещё не готов')
    const payload = packFlowValue(pultHome, 'request', body)
    try {
      const result = await link.call('flow.request', {method, path:route, ...payload, envelope:true}) as FlowEnvelope
      return unpackFlowValue(pultHome, 'response', result)
    } finally { if (payload.transfer) dropFlowTransfer(pultHome, 'request', payload.transfer) }
  })
  ipcMain.on(IPC.reloadWindow, (e) => { if (trusted(e)) e.sender.reload() })
  ipcMain.on(IPC.languageGet, (e) => { e.returnValue = trusted(e) ? { language: getLanguage(), override: isLanguageSetting(process.env['PULT_LANG']) ? process.env['PULT_LANG'] : null } : { language: 'en', override: null } })
  ipcMain.handle(IPC.speech, async (e, action: unknown, payload: unknown, argument: unknown, model: unknown): Promise<CallReply> => {
    if (!trusted(e)) return { ok: false, error: { code: 'untrusted', message: tr('Недоверенное окно') } }
    try {
      speech ??= new LocalSpeech(app.isPackaged ? path.join(process.resourcesPath, 'speech/whisper-cli') : path.join(HERE, '../build/speech/whisper-cli'), path.join(pultHome, 'models/speech'))
      let result: unknown
      if (action === 'status') result = await speech.status(payload)
      else if (action === 'install') result = await speech.install(payload)
      else if (action === 'cancel') {
        speech.cancel()
        speechAnalysis.cancel()
      } else if (action === 'transcribe') result = await speech.transcribe(payload, argument, model)
      else if (action === 'analysisModels') result = await speechAnalysis.models()
      else if (action === 'analyze') result = await speechAnalysis.analyze(payload, argument)
      else if (action === 'prepare') {
        const allowed = process.platform !== 'darwin' || await systemPreferences.askForMediaAccess('microphone')
        if (!allowed) throw new Error(tr('Разреши Пульту микрофон в Системных настройках → Конфиденциальность и безопасность → Микрофон.'))
        microphoneUntil = Date.now() + 15_000
      } else throw new Error(tr('Неизвестная команда диктовки'))
      return { ok: true, result }
    } catch (error) { return { ok: false, error: { code: 'speech', message: error instanceof Error ? error.message : tr('Ошибка диктовки') } } }
  })
  ipcMain.handle(IPC.runtimeView, async (e, sessionId: unknown, bounds: unknown): Promise<CallReply> => {
    if (!trusted(e)) return fail('forbidden', tr('Вызов не из окна Пульта'))
    try {
      const id = runtimeSessionId(sessionId)
      if (!runtimeWeb) throw new Error(tr('Пульт ещё не готов'))
      // Hiding is restrictive and must not wait for daemon IO or controller lookup.
      if (bounds === null) { await runtimeWeb.setView(id, null); return { ok: true, result: null } }
      if (!link) throw new Error(tr('Пульт ещё не готов'))
      await runtimeWeb.requestView(id, bounds, async () => {
        const result = await link!.call('agent.list', {}) as { sessions?: Array<{ name?: unknown; createdAt?: unknown }> }
        const record = result.sessions?.find((s) => s.name === id)
        if (!record || typeof record.createdAt !== 'string') throw new Error(tr('Сессия недоступна'))
        const instanceId = record.createdAt
        return { instanceId, authorize: () => runtimeViewAuthorized(id, instanceId,
          () => link!.call('runtime.discover', { sessionId: id }) as Promise<{ controllers?: Record<string, string> }>,
          () => link!.call('agent.list', {}) as Promise<{ sessions?: Array<{ name?: unknown; createdAt?: unknown }> }>,
        ) }
      })
      return { ok: true, result: null }
    } catch (err) { return toReply(err) }
  })
  ipcMain.handle(IPC.runtimePreview, async (e, sessionId: unknown, metadataOnly: unknown): Promise<CallReply> => {
    if (!trusted(e)) return fail('forbidden', tr('Вызов не из окна Пульта'))
    try {
      const id = runtimeSessionId(sessionId)
      if (!link || !runtimeWeb) throw new Error(tr('Пульт ещё не готов'))
      const result = await link.call('agent.list', {}) as { sessions?: Array<{ name?: unknown; createdAt?: unknown }> }
      const record = result.sessions?.find((s) => s.name === id)
      if (!record || typeof record.createdAt !== 'string') throw new Error(tr('Сессия недоступна'))
      if (metadataOnly !== undefined && typeof metadataOnly !== 'boolean') throw new Error(tr('Неверная команда'))
      return { ok: true, result: metadataOnly ? await runtimeWeb.metadata(id, record.createdAt) : await runtimeWeb.preview(id, record.createdAt) }
    } catch (err) { return toReply(err) }
  })
  ipcMain.on(IPC.testMode, (e) => { e.returnValue = trusted(e) ? TEST_MODE : false })
  ipcMain.on(IPC.connectionGet, (e) => { e.returnValue = trusted(e) && link ? link.current : null })

  const workspace = async (sessionId: unknown): Promise<{ cwd: string }> => {
    if (!link || typeof sessionId !== 'string') throw new Error(tr('Сессия недоступна'))
    const result = await link.call('agent.list', {}) as { sessions?: Array<{ name?: unknown; cwd?: unknown }> }
    const rec = result.sessions?.find((s) => s.name === sessionId)
    if (!rec || typeof rec.cwd !== 'string') throw new Error(tr('Сессия недоступна'))
    return { cwd: rec.cwd }
  }
  ipcMain.handle(IPC.listFiles, async (e, sessionId: unknown, source: unknown = '.', hidden: unknown = false): Promise<CallReply> => {
    if (!trusted(e)) return fail('forbidden', tr('Вызов не из окна Пульта'))
    try {
      if (typeof source !== 'string' || typeof hidden !== 'boolean') throw new Error(tr('Неверная папка'))
      return { ok: true, result: await listWorkspaceFiles(await workspace(sessionId), source, hidden) }
    } catch { return fail('files_unavailable', tr('Не удалось прочитать папку проекта')) }
  })
  ipcMain.handle(IPC.previewFile, async (e, sessionId: unknown, source: unknown): Promise<CallReply> => {
    if (!trusted(e)) return fail('forbidden', tr('Вызов не из окна Пульта'))
    try {
      if (typeof source !== 'string' || typeof sessionId !== 'string' || !link) throw new Error(tr('Неверный файл'))
      const scope = { ...await workspace(sessionId), imageSession: { home: pultHome, sessionId, codexHome: process.env['CODEX_HOME'] } }
      try { return { ok: true, result: htmlPreviews.attach(sessionId, await readWorkspaceFile(scope, source)) } } catch {
        // Files outside the workspace are only previewed when the conversation actually linked them.
        const history = await link.call('agent.read', { name: sessionId, format: 'json' }) as { events?: Array<{ kind?: string; data?: Record<string, unknown> }> }
        if (!referencesFile(history.events ?? [], source)) throw new Error(tr('Файл вне проекта'))
        return { ok: true, result: htmlPreviews.attach(sessionId, await readWorkspaceFile({ ...scope, allowedFiles: [source] }, source)) }
      }
    } catch { return fail('file_unavailable', tr('Файл недоступен: он перемещён, вне проекта или доступ к нему закрыт')) }
  })

  ipcMain.handle(IPC.call, async (e, method: unknown, params: unknown): Promise<CallReply> => {
    if (!trusted(e)) return fail('forbidden', tr('вызов не из окна Пульта'))
    if (!isAllowedMethod(method)) return fail('method_not_allowed', tr`метод ${String(method)} окну не разрешён`)
    if (SUBSCRIBE_VIA_BRIDGE.has(method)) return fail('use_subscribe', tr`${method} — только через window.pult.subscribe`)
    if (params !== undefined && (typeof params !== 'object' || params === null || Array.isArray(params))) {
      return fail('invalid_params', tr('params — объект'))
    }
    if (!link) return fail('no_daemon', tr('демон недоступен'))
    try {
      const result = await link.call(method, sanitizeParams(method, params as Record<string, unknown> | undefined))
      if (method === 'settings.set') { refreshLanguage(pultHome, app.getLocale()); setPackageLanguage?.(getLanguage()) }
      if (TRAY_METHODS.has(method) || method === 'settings.set') scheduleTray()
      return { ok: true, result }
    } catch (err) {
      return toReply(err)
    }
  })

  ipcMain.handle(IPC.subscribe, (e, subId: unknown, since: unknown): boolean => {
    if (!trusted(e) || typeof subId !== 'string' || subId.length > 64 || !link) return false
    const wc = e.sender
    const cursor = typeof since === 'number' && Number.isFinite(since) && since >= 0 ? since : 0
    link.subscribe(`${wc.id}:${subId}`, cursor, (ev) => {
      if (!wc.isDestroyed()) wc.send(IPC.event, subId, ev)
    })
    return true
  })

  ipcMain.handle(IPC.unsubscribe, (e, subId: unknown): void => {
    if (!trusted(e) || typeof subId !== 'string' || !link) return
    link.unsubscribe(`${e.sender.id}:${subId}`)
  })

  ipcMain.handle(IPC.startDaemon, async (e): Promise<CallReply> => {
    if (!trusted(e) || !link) return fail('forbidden', tr('вызов не из окна Пульта'))
    if (daemonActionBusy) return fail('busy', tr('Действие с демоном уже выполняется.'))
    daemonActionBusy = true
    try { await link.startDaemon(); return { ok: true, result: null } } catch (err) { return toReply(err) }
    finally { daemonActionBusy = false }
  })

  ipcMain.handle(IPC.stopDaemon, async (e): Promise<CallReply> => {
    if (!trusted(e) || !link) return fail('forbidden', tr('вызов не из окна Пульта'))
    if (daemonActionBusy) return fail('busy', tr('Действие с демоном уже выполняется.'))
    daemonActionBusy = true
    try {
      const win = BrowserWindow.fromWebContents(e.sender)
      const opts = {
        type: 'warning' as const, buttons: [tr('Остановить'), tr('Отмена')], defaultId: 1, cancelId: 1,
        message: tr('Остановить демона Пульта?'),
        detail: tr('Все агенты остановятся, текущие ходы прервутся. Окно останется открытым — запустить демона можно кнопкой.'),
      }
      const { response } = win ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts)
      if (response !== 0) return { ok: true, result: false }
      await link.stopDaemon()
      return { ok: true, result: true }
    } catch (error) { return toReply(error) }
    finally { daemonActionBusy = false }
  })

  ipcMain.handle(IPC.restartDaemon, async (e): Promise<CallReply> => {
    if (!trusted(e) || !link) return fail('forbidden', tr('вызов не из окна Пульта'))
    if (daemonActionBusy) return fail('busy', tr('Действие с демоном уже выполняется.'))
    daemonActionBusy = true
    try {
      const win = BrowserWindow.fromWebContents(e.sender)
      const opts = { type: 'warning' as const, buttons: [tr('Перезапустить'), tr('Отмена')], defaultId: 1, cancelId: 1,
        message: tr('Перезапустить демона Пульта?'), detail: tr('Текущие ходы прервутся. Разговоры сохранятся, окно подключится к новому процессу.') }
      const { response } = win ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts)
      if (response !== 0) return { ok: true, result: false }
      await link.restartDaemon()
      return { ok: true, result: true }
    } catch (error) { return toReply(error) }
    finally { daemonActionBusy = false }
  })
  ipcMain.handle(IPC.maintenanceInfo, (e): CallReply => trusted(e) && maintenance ? { ok: true, result: maintenance.info() } : fail('forbidden', tr('вызов не из окна Пульта')))
  ipcMain.handle(IPC.runDoctor, async (e): Promise<CallReply> => {
    if (!trusted(e) || !maintenance) return fail('forbidden', tr('вызов не из окна Пульта'))
    try { return { ok: true, result: await maintenance.doctor() } } catch (error) { return toReply(error) }
  })
  ipcMain.handle(IPC.providerTools, async (e): Promise<CallReply> => {
    if (!trusted(e) || !maintenance) return fail('forbidden', tr('вызов не из окна Пульта'))
    try { return { ok: true, result: await maintenance.providers() } } catch (error) { return toReply(error) }
  })
  ipcMain.handle(IPC.providerAction, async (e, provider: unknown, action: unknown): Promise<CallReply> => {
    if (!trusted(e) || !maintenance) return fail('forbidden', tr('вызов не из окна Пульта'))
    if ((provider !== 'claude' && provider !== 'codex') || (action !== 'install' && action !== 'update' && action !== 'login')) return fail('invalid_params', tr('Неверное действие CLI.'))
    try {
      const prepared = await maintenance.prepare(provider, action)
      const win = BrowserWindow.fromWebContents(e.sender)
      const opts = { type: 'question' as const, buttons: [tr('Открыть Терминал'), tr('Отмена')], defaultId: 1, cancelId: 1,
        message: tr`Действие с CLI ${provider}`, detail: (prepared.uncertain ? tr('Исход предыдущего действия неизвестен. Проверь Терминал перед повтором.') + '\n\n' : '') + tr`Команда выполнится на этом Mac в отдельном окне Терминала.
${prepared.plan.command}` }
      const { response } = win ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts)
      if (response !== 0) return { ok: true, result: null }
      return { ok: true, result: await maintenance.start(provider, action, prepared) }
    } catch (error) { return toReply(error) }
  })
  ipcMain.handle(IPC.providerOperation, (e, id: unknown): CallReply => {
    if (!trusted(e) || !maintenance) return fail('forbidden', tr('вызов не из окна Пульта'))
    if (typeof id !== 'string' || !/^[0-9a-f]{24}$/.test(id)) return fail('invalid_params', tr('Неверное действие CLI.'))
    try { return { ok: true, result: maintenance.operation(id) } } catch (error) { return toReply(error) }
  })

  ipcMain.handle(IPC.pickFolder, async (e): Promise<string | null> => {
    if (!trusted(e)) return null
    const win = BrowserWindow.fromWebContents(e.sender)
    const opts = { properties: ['openDirectory' as const, 'createDirectory' as const], title: tr('Папка агента') }
    const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
    return r.canceled ? null : (r.filePaths[0] ?? null)
  })

  ipcMain.handle(IPC.revealPath, (e, p: unknown): void => {
    if (!trusted(e) || typeof p !== 'string' || !path.isAbsolute(p) || p.includes('\0')) return
    shell.showItemInFolder(p)
  })

  ipcMain.handle(IPC.readImage, async (e, sessionId: unknown, source: unknown): Promise<CallReply> => {
    if (!trusted(e)) return fail('forbidden', tr('вызов не из окна Пульта'))
    try {
      const image = await imageForSession(sessionId, source)
      return { ok: true, result: { dataUrl: `data:${image.mimeType};base64,${image.bytes.toString('base64')}`, name: image.name } }
    } catch { return fail('image_unavailable', tr('Изображение недоступно: файл отсутствует, вне папки проекта или формат не поддерживается')) }
  })

  ipcMain.handle(IPC.openFile, async (e, raw: unknown): Promise<CallReply> => {
    if (!trusted(e)) return fail('forbidden', tr('вызов не из окна Пульта'))
    try {
      const file = localFile(raw)
      if (TEST_MODE) ((globalThis as { __pultTestFiles?: unknown[] }).__pultTestFiles ??= []).push(file)
      else if (file.action === 'reveal') shell.showItemInFolder(file.path)
      else { const error = await shell.openPath(file.path); if (error) throw new Error(error) }
      return { ok: true, result: file.action === 'open' ? 'opened' : 'revealed' }
    } catch { return fail('file_unavailable', tr('Файл недоступен: он удалён, перемещён или нет доступа')) }
  })

  ipcMain.handle(IPC.saveImage, async (e, sessionId: unknown, source: unknown): Promise<CallReply> => {
    if (!trusted(e)) return fail('forbidden', tr('вызов не из окна Пульта'))
    try {
      const image = await imageForSession(sessionId, source)
      const win = BrowserWindow.fromWebContents(e.sender)
      const opts = { title: tr('Сохранить изображение'), defaultPath: image.name }
      const selected = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts)
      if (selected.canceled || !selected.filePath) return { ok: true, result: false }
      writeFileSync(selected.filePath, image.bytes)
      return { ok: true, result: true }
    } catch { return fail('image_unavailable', tr('Не удалось сохранить изображение')) }
  })

  ipcMain.handle(IPC.openImage, async (e, sessionId: unknown, source: unknown): Promise<CallReply> => {
    if (!trusted(e)) return fail('forbidden', tr('вызов не из окна Пульта'))
    try {
      const image = await imageForSession(sessionId, source)
      if (TEST_MODE) ((globalThis as { __pultTestOpened?: string[] }).__pultTestOpened ??= []).push(image.path)
      else { const error = await shell.openPath(image.path); if (error) throw new Error(error) }
      return { ok: true, result: null }
    } catch { return fail('image_unavailable', tr('Не удалось открыть изображение')) }
  })

  ipcMain.handle(IPC.copyText, (e, text: unknown): void => {
    if (!trusted(e) || typeof text !== 'string' || text.length > 100_000) return
    // Тестовый прогон системный буфер не трогает: e2e читает скопированное из main.
    if (TEST_MODE) { (globalThis as { __pultTestClipboard?: string }).__pultTestClipboard = text; return }
    clipboard.writeText(text)
  })

  ipcMain.handle(IPC.openExternal, async (e, raw: unknown): Promise<void> => {
    if (!trusted(e)) return
    // Адрес — из текста модели, то есть чужой: пропускаем только http(s) и mailto (externalUrl.ts).
    const url = externalUrl(raw)
    if (!url) return
    // Тестовый прогон браузер не открывает: e2e читает открытое из main.
    if (TEST_MODE) { ((globalThis as { __pultTestOpened?: string[] }).__pultTestOpened ??= []).push(url); return }
    await shell.openExternal(url)
  })

  const clipboardPathsForAttachments = async (): Promise<string[]> => {
    // Тестовый прогон системный буфер не читает: e2e кладёт «скопированные файлы» в main.
    if (TEST_MODE) return [...((globalThis as { __pultTestClipboardPaths?: string[] }).__pultTestClipboardPaths ?? [])]
    return readClipboardPaths({
      async read(type) {
        for (const item of await clipboard.read()) {
          if (!item.types.includes(type)) continue
          const v = await item.getType(type)
          return v instanceof Blob ? await v.text() : ''
        }
        return ''
      },
    }, process.platform)
  }
  ipcMain.handle(IPC.clipboardPaths, async (e): Promise<string[]> => trusted(e) ? await clipboardPathsForAttachments() : [])

  // Окно 0.1.16: картинка из буфера → PNG в PULT_HOME/attachments/<сессия> (clipboardImage.ts). От окна — только имя
  // сессии (проверяется по правилу имён демона); путь решает main, байты — из системного буфера.
  ipcMain.handle(IPC.clipboardImage, async (e, session: unknown): Promise<SaveImageResult> => {
    if (!trusted(e)) return { error: tr('вызов не из окна Пульта') }
    if (!pultHome) return { error: tr('Пульт ещё не готов') }
    if (!saveRate.take(Date.now())) return { error: tr('не чаще одной картинки в секунду') }
    // Тестовый прогон системный буфер не читает и не пишет: e2e кладёт байты картинки в main, дальше — тот же путь
    // (ClipboardItem → заголовок → nativeImage → PNG → файл).
    const testBytes = (globalThis as { __pultTestClipboardImage?: Uint8Array }).__pultTestClipboardImage
    const board: ClipboardItemsLike = TEST_MODE
      ? { read: async () => (testBytes ? [{ types: ['image/png'], getType: async () => new Blob([new Uint8Array(testBytes)], { type: 'image/png' }) }] : []) }
      : clipboard
    // nativeImage перекодирует в PNG: метаданные (EXIF, геометка) не уходят. Декодирует — только после проверки
    // размера по заголовку (бомба распаковки).
    const r = saveClipboardImage({
      home: pultHome,
      session,
      bytes: await readClipboardImageBytes(board),
      decode: (b) => nativeImage.createFromBuffer(b),
    })
    if ('error' in r) log(tr('картинка из буфера не сохранена'), { error: r.error })
    return r
  })

  ipcMain.handle(IPC.attachmentImport, (e, session: unknown, item: unknown) => {
    if (!trusted(e)) return { error: tr('Вызов не из окна Пульта.') }
    return importStoredAttachment({ home: pultHome, session, item })
  })

  // Не exposed строковым методом рендерера: preload получает path у настоящего File через webUtils.
  ipcMain.handle(IPC.attachmentFiles, (e, session: unknown, item: unknown) => {
    if (!trusted(e)) return { error: tr('Вызов не из окна Пульта.') }
    return importAttachment({ home: pultHome, session, item })
  })
  // Источник выбирается системой, а не строкой из страницы.
  ipcMain.handle(IPC.attachmentClipboard, async (e, session: unknown) => {
    if (!trusted(e)) return [{ error: tr('Вызов не из окна Пульта.') }]
    const sources = await clipboardPathsForAttachments()
    if (sources.length > 20) return [{ error: tr('Можно добавить не больше 20 файлов за один раз.') }]
    return sources.map((source) => importAttachment({ home: pultHome, session, item: { path: source } }))
  })

  ipcMain.handle(IPC.attachmentPreview, (e, session: unknown, source: unknown) => {
    if (!trusted(e)) return { error: tr('Вызов не из окна Пульта.') }
    return previewAttachment({ home: pultHome, session, source, decode: (bytes) => nativeImage.createFromBuffer(bytes) })
  })

  ipcMain.handle(IPC.notify, (e, title: unknown, body: unknown, target: unknown, kind: unknown, sound: unknown): boolean => {
    if (!trusted(e) || typeof title !== 'string' || typeof body !== 'string') return false
    // Пока окно в фокусе, уведомление — шум: человек и так смотрит на Пульт.
    if (BrowserWindow.getFocusedWindow()) return false
    const t = sanitizeTarget(target)
    if (!TEST_MODE && !Notification.isSupported()) return false
    const options = { title: title.slice(0, 120), body: body.slice(0, 400), ...notificationSound(kind, sound) }
    const id = notifications.show(options, t)
    if (TEST_MODE) ((globalThis as NotificationTestGlobals).__pultTestNotifications ??= []).push({ id, ...options, target: t, ...(isNotifyKind(kind) ? { kind } : {}) })
    return true
  })
}

async function boot(): Promise<void> {
  refreshLanguage(process.env['PULT_HOME'] || path.join(app.getPath('home'), '.pult'), app.getLocale())
  const located = locatePackage(process.env, realFs, { packaged: app.isPackaged })
  if ('error' in located) {
    // В лог тоже: диалог в безголовом прогоне (check-app) никто не видит, а причина нужна.
    log(tr('пакет не найден'), { error: located.error })
    linkGate.drop()
    dialog.showErrorBox(tr('Пульт не найден'), located.error)
    app.exit(1)
    return
  }
  const pkg = located.root
  uiRoot = realpathSync(path.join(pkg, 'dist', 'ui'))
  log(tr('пакет найден'), { root: pkg, via: located.via, bridge: BRIDGE_VERSION })

  // Код протокола — из самого пакета (один источник правды), а не копия в оболочке.
  const load = async <T>(rel: string): Promise<T> => (await import(pathToFileURL(path.join(pkg, 'dist', rel)).href)) as T
  const clientMod = await load<ClientModule>('cli/client.js')
  const startMod = await load<StartModule>('cli/startOnDemand.js')
  const pathsMod = await load<PathsModule>('core/paths.js')
  const paths = pathsMod.paths(process.env)
  // Не `paths.attachments`: окно 0.1.16 может стоять при пакете старше, чей layout этого поля не знает.
  pultHome = paths.home
  refreshLanguage(pultHome, app.getLocale())
  // Dynamically loaded package helpers have their own module instance of the locale.
  try {
    const locale = await load<typeof import('../../src/i18n/core.js')>('i18n/core.js')
    setPackageLanguage = locale.setLanguage
    setPackageLanguage(getLanguage())
  } catch { /* older packages predate localization */ }
  const nodePath = resolveNode(process.env, paths.nodePath, realFs)
  const locate = await load<typeof import('../../src/env/locate.js')>('env/locate.js')
  const login = await load<typeof import('../../src/env/loginShell.js')>('env/loginShell.js')
  const maintenanceInfo = { home: paths.home, packageRoot: pkg, node: nodePath, logs: paths.logs, serviceLog: paths.serviceLog }
  maintenance = new Maintenance({
    info: maintenanceInfo,
    env: process.env,
    run: (file, args, timeoutMs) => execAsync(file, args, { timeoutMs, maxBuffer: 4 * 1024 * 1024,
      env: buildChildEnv(process.env, { extra: { PULT_HOME: paths.home, PULT_LANG: getLanguage(), ...(RUST_PREVIEW_HOME ? { PULT_RUST_PREVIEW: '1' } : {}), ...(TEST_MODE ? { PULT_TEST: '1', PULT_SERVICE_DIR: process.env['PULT_SERVICE_DIR'] ?? path.join(paths.home, 'svc') } : {}) } }) }),
    inventory: async () => {
      const pathEntries = TEST_MODE ? (process.env['PATH'] ?? '').split(':') : await login.loginShellPath(paths.envCache)
      const providers = await Promise.all((['claude', 'codex'] as const).map(async provider => {
        const override = process.env[provider === 'claude' ? 'PULT_CLAUDE_BIN' : 'PULT_CODEX_BIN']
        const at = override ? { name: provider, path: path.resolve(override), viaPath: false, triedCount: 1 }
          : TEST_MODE ? { name: provider, path: null, viaPath: false, triedCount: 0 } : locate.locateToolPath(provider, { pathEntries })
        return observeProviderTool({ ...at, realpath: null, version: null, versionExitCode: null },
          (file, args) => execAsync(file, args, { timeoutMs: 5_000, maxBuffer: 64 * 1024, env: buildChildEnv(process.env, { path: pathEntries.join(':') }) }))
      }))
      const npm = await locate.locateToolAsync('npm', { pathEntries })
      return { claude: providers[0]!, codex: providers[1]!, npm, pathEntries, home: process.env['HOME'] ?? app.getPath('home') }
    },
    network: async (provider) => {
      const configModule = await load<typeof import('../../src/core/config.js')>('core/config.js')
      const networkModule = await load<typeof import('../../src/env/net.js')>('env/net.js')
      const { config } = configModule.loadConfig(paths.config)
      const check = await networkModule.checkNetwork(provider, config.network[provider], config.guard, {
        fresh: true, timeoutMs: 5_000,
        ...(TEST_MODE ? { probe: async () => ({ status: 0, stdout: `loc=${process.env['PULT_TEST_NET'] === 'blocked' ? 'RU' : process.env['PULT_TEST_NET_LOC'] ?? 'XX'}\n`, stderr: '' }) } : {}),
      })
      if (!check.ok) throw Object.assign(new Error(tr`Страж сети запретил действие CLI: ${check.reason}`), { code: 'blocked_network' })
      const adapter = provider === 'claude'
        ? await load<typeof import('../../src/adapters/claude/adapter.js')>('adapters/claude/adapter.js')
        : await load<typeof import('../../src/adapters/codex/adapter.js')>('adapters/codex/adapter.js')
      return 'claudeNetworkEnv' in adapter ? adapter.claudeNetworkEnv(check) : adapter.codexNetworkEnv(check)
    },
    launch: async (file) => {
      if (TEST_MODE) {
        // Hermetic UI tests observe the fixed command and complete it without
        // launching real installers, OAuth, Terminal or provider processes.
        ;(globalThis as { __pultTestMaintenanceScripts?: string[] }).__pultTestMaintenanceScripts ??= []
        ;(globalThis as unknown as { __pultTestMaintenanceScripts: string[] }).__pultTestMaintenanceScripts.push(file)
        try { (await import('node:fs')).unlinkSync(path.join(path.dirname(file), 'network.env')) } catch {}
        writeFileSync(path.join(path.dirname(file), 'result'), '0\n', { mode: 0o600 })
        return
      }
      const result = await execAsync('/usr/bin/open', ['-a', 'Terminal', file], { timeoutMs: 10_000, env: buildChildEnv(process.env) })
      if (result.status !== 0) throw new Error(tr('Не удалось открыть Терминал.'))
    },
  })


  link = new DaemonLink({
    connect: () => clientMod.connectClient(paths, { client: 'shell' }),
    ensure: async () => {
      try {
        return await clientMod.connectClient(paths, { client: 'shell' })
      } catch { /* демона нет — поднимаем */ }
      if (!nodePath && !RUST_PREVIEW_HOME) {
        throw Object.assign(new Error(tr('node >= 22 не найден: задай PULT_NODE или поставь службу (pult daemon install)')), { code: 'no_node' })
      }
      const r = await startMod.ensureDaemon(paths, {
        client: 'shell',
        ...(nodePath ? { nodePath } : {}),
        env: process.env,
        warn: (s) => log(s.trim()),
      })
      return r.client
    },
    backoff: parseBackoff(process.env['PULT_SHELL_BACKOFF'], TEST_MODE),
    onState: (s: ConnState) => { broadcast(IPC.connection, s); scheduleTray() },
    log,
  })

  runtimeWeb = new RuntimeWeb({
    window: () => mainWindow,
    createView: (id, instanceId) => new WebContentsView({ webPreferences: {
      partition: runtimeWebPartition(id, instanceId), contextIsolation: true, sandbox: true,
      nodeIntegration: false, nodeIntegrationInWorker: false, nodeIntegrationInSubFrames: false,
      webSecurity: true, allowRunningInsecureContent: false, webviewTag: false,
      navigateOnDragDrop: false, backgroundThrottling: false, disableDialogs: true, spellcheck: false, devTools: !app.isPackaged || TEST_MODE,
    } }),
    onEscape: (sessionId) => { if (mainWindow && !mainWindow.isDestroyed()) { mainWindow.webContents.focus(); mainWindow.webContents.send(IPC.runtimeEscape, sessionId) } },
    onAttach: (sessionId) => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(IPC.navigate, { sessionId, runtime: true }) },
  })
  stopRuntimeHost = startRuntimeHost({ link, web: runtimeWeb, log })

  registerAppProtocol()
  session.defaultSession.setPermissionRequestHandler((wc, permission, cb, details) => {
    cb(wc === mainWindow?.webContents && details.isMainFrame && permission === 'media'
      && Date.now() < microphoneUntil && 'mediaTypes' in details && Array.isArray(details.mediaTypes) && details.mediaTypes.length > 0 && details.mediaTypes.every((t) => t === 'audio'))
  })
  session.defaultSession.setPermissionCheckHandler((wc, permission, _origin, details) =>
    wc === mainWindow?.webContents && permission === 'media' && details.isMainFrame
      && Date.now() < microphoneUntil && details.mediaType === 'audio')
  registerIpc()
  await notifications.restore()
  powerMonitor.on('resume', () => { void link?.checkConnection() })
  createTray()
  showWindow()
  // Ссылки, пришедшие до этой строки (холодный старт по ссылке), — теперь, в только что открытое окно.
  linkGate.open()
  void link.start()
}

app.setName(RUST_PREVIEW_HOME ? 'Pult Rust' : 'Pult')
// Тестовый прогон держит профиль Chromium внутри временного PULT_HOME: e2e не трогает профиль
// настоящего окна и не упирается в его блокировку одного экземпляра.
const isolatedProfile = RUST_PREVIEW_HOME ?? (TEST_MODE ? process.env['PULT_HOME'] : null)
if (isolatedProfile) app.setPath('userData', path.join(isolatedProfile, 'shell-data'))
// Тестовый прогон не касается связки ключей macOS ни при каких обстоятельствах.
if (TEST_MODE) app.commandLine.appendSwitch('use-mock-keychain')

// Один экземпляр окна: второй запуск просто поднимает первое (а ссылку из его argv — открывает).
if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  try {
    const dumpDir = path.join(process.env.PULT_HOME || path.join(app.getPath('home'), '.pult'), 'logs', 'crash-dumps')
    mkdirSync(dumpDir, {recursive: true, mode: 0o700})
    app.setPath('crashDumps', dumpDir)
    crashReporter.start({uploadToServer: false})
  } catch (error) { log('Crash reporter unavailable', {error: String(error)}) }
  app.on('second-instance', (_e, argv) => {
    // Отвергнутая или отброшенная ссылка ведёт себя как второй запуск без ссылки: окно поднимается.
    const raw = linkFromArgv(argv)
    if (!(raw && openLink(raw, 'argv')) && link) showWindow()
  })
  // До `ready`: macOS отдаёт ссылку холодного старта сразу, обработчик должен уже висеть.
  app.on('open-url', (e, url) => { e.preventDefault(); openLink(url, 'open-url') })
  const coldLink = linkFromArgv(process.argv.slice(1))
  if (coldLink) openLink(coldLink, 'argv')
  // Обработчик ссылок в системе — только у собранного приложения и не в тестовом прогоне: e2e и
  // `npm start` из рабочей копии не перехватывают pult:// у установленного Пульта. Info.plist
  // (CFBundleURLTypes) пишет electron-builder по `build.protocols`.
  const registerScheme = app.isPackaged && !TEST_MODE && !RUST_PREVIEW_HOME
  if (registerScheme) app.setAsDefaultProtocolClient(PULT_SCHEME)
  if (TEST_MODE) (globalThis as LinkTestGlobals).__pultTestProtocolClient = registerScheme
  hardenWebContents()
  app.whenReady().then(boot).catch((e: unknown) => {
    crashRecord('startup', (e as Error)?.stack || String(e))
    log(tr('старт оболочки провалился'), { error: (e as Error).message })
    linkGate.drop()
    dialog.showErrorBox(tr('Пульт не запустился'), (e as Error).message)
    app.exit(1)
  })
  // Закрыть окно ≠ остановить сессии: демон живёт отдельно, приложение остаётся в доке и в строке
  // меню (macOS) — значок и без окна показывает, кто ждёт тебя. Выход — «Выйти из Пульта» или ⌘Q.
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })
  app.on('activate', () => { if (link) showWindow() })
  app.on('before-quit', () => { speech?.close(); speechAnalysis.cancel(); stopRuntimeHost?.(); runtimeWeb?.close(); stopTray(); link?.close() })
}
