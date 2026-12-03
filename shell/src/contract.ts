import type { RuntimeBounds, RuntimeResult } from '../../src/runtimes/types.js'
import type { FileListing, FilePreview } from '../../src/core/fileBrowserTypes.js'
import type { ProviderFileIdentity } from '../../src/env/providerIdentity.js'
import type { SpeechModel } from './speech-models.js'
export type { FileListing, FilePreview, FileEntry } from '../../src/core/fileBrowserTypes.js'
// Контракт моста `window.pult` (docs/12 §2): то, что видит интерфейс, и белый список методов демона,
// которые main пропускает из окна. Один файл на обе стороны: main и preload реализуют его, ui/
// импортирует ТОЛЬКО типы (import type) — рантайм этого файла в бандл интерфейса не попадает.
//
// Типы протокола берутся из исходников пакета pult (src/), а не переписываются: источник правды
// о конверте события и рукопожатии один.

import type { PultEvent } from '../../src/core/events.js'
import type { DaemonStatus } from '../../src/core/rpc.js'

export type { PultEvent, DaemonStatus }

/** Версия моста. Меняется при несовместимой правке контракта: интерфейс сверяет её на старте. */
export const BRIDGE_VERSION = 1

/**
 * Методы демона, которые окно вправе звать через `call`. Всё прочее main отвергает с кодом
 * `method_not_allowed`, не доходя до демона. Нарочно НЕТ:
 *   - `perm.request` — разрешение просит только заглушка `mcp-ask` под именем живой сессии (инвариант 5);
 *   - `events.emit` — служебный метод тестов, писать в журнал окну незачем;
 *   - `daemon.stop` — только отдельным вызовом моста `stopDaemon()` с подтверждением в системном диалоге.
 */
export const ALLOWED_METHODS = [
  'temporary.list', 'temporary.start', 'temporary.read', 'temporary.draft',
  'temporary.configure', 'temporary.prompt', 'temporary.stop', 'temporary.remove',
  'daemon.status',
  // Owner memory administration. Credential issuance and scoped context controls stay private.
  'memory.projects', 'memory.list', 'memory.search', 'memory.get', 'memory.history',
  'memory.add', 'memory.update', 'memory.forget',
  'runtime.discover', 'runtime.perform', 'runtime.takeover', 'runtime.release',
  'runtime.setup.request', 'runtime.setup.resolve', 'runtime.setup.list',
  'doctor.run',
  'providers.check',
  'project.list',
  'project.add',
  'project.remove',
  'sessions.external.list',
  'sessions.external.read',
  'agent.import',
  'agent.start',
  'schedule.list', 'schedule.put', 'schedule.enable', 'schedule.remove', 'schedule.run',
  'agent.rename',
  'agent.archive',
  'agent.prompt',
  'agent.question.answer',
  'agent.read',
  'agent.wait',
  'agent.list',
  // О2 «внимание»: отметка «видел» / «непрочитано» и «Повторить» последнюю реплику из карточки ошибки.
  'agent.seen',
  'agent.retry',
  // О2: очередь реплик во время хода — «Продолжить» после неудачи, × и ↑/↓ под полем ввода.
  'agent.queue.resume',
  'agent.queue.send',
  'agent.queue.remove',
  'agent.queue.move',
  // О3: браузер для агента вкл/выкл (со следующего хода) и свои MCP-серверы владельца — список и выбор.
  'agent.browser',
  // «/» в поле ввода (docs/19): скиллы и команды папки чата. Только чтение; Claude снимается коротким процессом.
  'agent.commands',
  'mcp.list',
  'mcp.select',
  'agent.stop',
  'agent.rm',
  'agent.tree',
  // О2 (docs/14 «Поиск, метки, экспорт»): выгрузка сессии в PULT_HOME/exports — ответ путь, не текст.
  'agent.export',
  'perm.list',
  'perm.resolve',
  'events.subscribe',
  'events.unsubscribe',
  'events.tail',
  // Окно на старте и по требованию (0.2.19): снимок вместо доигрывания журнала, лента сессии,
  // полные события раскрытой строки инструмента. Только чтение.
  'events.snapshot',
  'events.history',
  'events.get',
  // О2: поиск ⌘⇧F по разговорам заведённых сессий. Только чтение.
  'events.search',
  'usage.get',
  'provider.reset',
  // M8c, канал обновлений: «Доступна …» (статус есть и в daemon.status), «Проверить», «Обновить» / «Сейчас».
  // `update.apply` ставит только версию из подписанного latest.json, и только новее стоящей (src/update).
  'update.status',
  'update.check',
  'update.apply',
  // M8f: модель, усилие и режим подтверждений живой сессии из подвала (со следующего хода) и «Настройки» (⌘,):
  // `settings.set` пишет только раздел `newSession` config.json — сеть, прокси и команды демон окну не отдаёт.
  'agent.configure',
  'settings.get',
  'settings.set',
  // Быстрый старт, шаг A: согласие на полный доступ — один раз из диалога окна и отзыв в «Настройки → Доступ».
  // Отдельные методы, а не `settings.set`: согласие проверяет демон в каждой точке применения, и писать его может только
  // этот путь. Окно старой оболочки получает `method_not_allowed` — интерфейс подсказывает обновить окно.
  'access.grantFull',
  'access.revokeFull',
  // Быстрый старт, шаг B (design/2026-11-02-quick-start §3.2–§3.3, §3.9): черновики нового чата у демона (по файлу на
  // черновик, compare-and-set по `rev`, владелец-окно), фаза идемпотентного старта, проверка папки до отправки, недавние
  // папки и память доступа папок («Забыть папку», «Очистить историю»). Окно старой оболочки получает
  // `method_not_allowed` — черновик тогда живёт только в памяти окна.
  'agent.startStatus',
  'agent.preflight',
  'folders.recent',
  'folders.list',
  'folders.forget',
  'folders.clearHistory',
  'draft.list',
  'draft.get',
  'draft.put',
  'draft.claim',
  'draft.touch',
  'draft.remove',
] as const

export type AllowedMethod = (typeof ALLOWED_METHODS)[number]

export function isAllowedMethod(m: unknown): m is AllowedMethod {
  return typeof m === 'string' && (ALLOWED_METHODS as readonly string[]).includes(m)
}

/**
 * Методы подписки через `call` окну не нужны — для этого есть `subscribe`, который переживает
 * рестарт демона. Прямой `events.subscribe` через `call` вернул бы номер подписки чужого
 * соединения, кадры которой окну никто не доставит. Поэтому они в белом списке (docs/12 §2),
 * но main отвечает на них отказом `use_subscribe` — честнее, чем молча принять.
 */
export const SUBSCRIBE_VIA_BRIDGE = new Set<string>(['events.subscribe', 'events.unsubscribe'])

/**
 * Поля параметров, которые интерфейс окна не шлёт, а демон принимает и которые РАСШИРЯЮТ права:
 *   - `perm.resolve.updatedInput` — подменил бы вход разрешённого инструмента (разрешили одну
 *     команду, исполнилась другая);
 *   - `agent.start.settingSources` — какие файлы настроек грузит claude (граница доступа CLI);
 *   - `agent.start.grant`, `agent.configure.grant` — разовое разрешение полного доступа CLI (`--yes`) в обход согласия.
 * Наименьшие права: main вырезает их до демона. Понадобятся окну — убрать отсюда осознанно.
 */
export const STRIPPED_PARAMS: Readonly<Partial<Record<AllowedMethod, readonly string[]>>> = {
  'perm.resolve': ['updatedInput'],
  // `grant: cli-once` (шаг A) — разовое разрешение полного доступа терминалом в обход согласия: окну оно не положено,
  // полный доступ из окна идёт только через согласие (`access.grantFull`).
  'agent.start': ['settingSources', 'grant'],
  'agent.configure': ['grant'],
}

/** Параметры вызова без вырезанных полей; нечего вырезать — тот же объект. */
export function sanitizeParams(method: AllowedMethod, params: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  const drop = STRIPPED_PARAMS[method]
  if (!params || !drop || !drop.some((k) => k in params)) return params
  const out = { ...params }
  for (const k of drop) delete out[k]
  return out
}

/** CSP окна — дословно docs/12 §2. Тот же текст стоит мета-тегом в ui/index.html (тест сверяет). */
export const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; worker-src 'self'; connect-src 'self'; frame-src pult-preview: app://pult/flows/index.html"

/** Ошибка вызова. Через contextBridge Error теряет всё, кроме message, поэтому отказ — простой объект. */
export interface BridgeError {
  code: string
  message: string
}

/** Состояние связи с демоном, как его видит окно. */
export type ConnState =
  | { state: 'connecting'; attempt: number }
  | { state: 'up'; daemon: { version: string; pid: number; startedAt: string } }
  | { state: 'down'; reason: string; attempt: number; retryInMs: number | null }

/** Вид уведомления — по нему оболочка выбирает звук (shell/src/notifySound.ts). */
export type NotifyKind = 'ask' | 'done' | 'error'

/** Куда вести окно по клику на уведомление. */
export interface NotifyTarget {
  sessionId?: string
  permId?: string
  /** Сводное уведомление о нескольких беседах. */
  inbox?: true
}

/**
 * Заготовка диалога «Новая сессия» по ссылке `pult://new` (docs/14 О3). Поля уже проверены в main
 * (shell/src/pultUrl.ts): реплика не длиннее 10 000 знаков и 200 строк, без невидимых символов,
 * провайдер из белого списка. `path` — только знакомая папка (проект или папка сессии, симлинки
 * раскрыты); чужую main выбрасывает и ставит `pathRejected` — папку человек выбирает сам. Диалог
 * только заполняется — заводит сессию человек.
 */
export interface NewSessionPrefill {
  path?: string
  pathRejected?: boolean
  prompt?: string
  provider?: 'claude' | 'codex' | 'zcode'
}

/**
 * Кадр перехода окна: уведомление, строка меню или ссылка `pult://`. `newSession` добавлен в О3 без
 * смены версии моста: старая оболочка его просто не шлёт, старый интерфейс его не читает.
 */
export interface NavTarget extends NotifyTarget {
  /** Open the runtime pane after the agent attached a web target. */
  runtime?: boolean
  newSession?: NewSessionPrefill
  /** Переход пришёл по ссылке `pult://`: окно не ставит фокус в поле ввода и глотает клавиши полсекунды. */
  link?: boolean
}

export interface SpeechStatus { runtime: boolean; ready: boolean; downloading: boolean; received: number; total: number }
export interface SpeechBridge {
  status(model?: SpeechModel): Promise<SpeechStatus>
  install(model?: SpeechModel): Promise<void>
  analysisModels?(): Promise<string[]>
  analyze?(model: string, transcript: string): Promise<string>
  prepare(): Promise<void>
  transcribe(wav: Uint8Array, language: 'ru' | 'en' | 'auto', model?: SpeechModel): Promise<string>
  cancel(): Promise<void>
}

export interface MaintenanceInfo { home: string; packageRoot: string; node: string | null; logs: string; serviceLog: string; operations?: ProviderOperation[] }
export type ProviderAction = 'install' | 'update' | 'login'
export interface ProviderTool { provider: 'claude' | 'codex'; path: string | null; realpath: string | null; version: string | null; source: 'missing' | 'application' | 'homebrew' | 'npm' | 'native' | 'unknown'; installation?: ProviderFileIdentity | null; changedDuringCheck?: boolean }
export interface ProviderOperation { id: string; provider: 'claude' | 'codex'; action: ProviderAction; state: 'running' | 'succeeded' | 'failed' | 'handoff' | 'unknown'; command: string; application?: string; exitCode?: number; message?: string }

export interface PultBridge {
  speech?: SpeechBridge
  readonly version: number
  /** PULT_TEST=1 у процесса оболочки: интерфейс включает отладочные крючки для e2e. */
  readonly testMode: boolean
  /** Resolved language of this window; optional for compatibility with older shells. */
  readonly language?: 'ru' | 'en'
  readonly languageOverride?: 'auto' | 'ru' | 'en' | null
  /** Reload only the current trusted application document. */
  reloadWindow?(): void
  /** Position the isolated native browser surface; null hides it. */
  runtimeView?(sessionId: string, bounds: (RuntimeBounds & { actualSize?: boolean }) | null): Promise<void>
  /** Bounded full-quality local observer frame; never sent to the model or journal. */
  runtimePreview?(sessionId: string, metadataOnly?: boolean): Promise<RuntimeResult>
  onRuntimeEscape?(handler: (sessionId: string) => void): () => void
  /** Вызов метода демона из белого списка. Отказ — `BridgeError`. */
  call(method: AllowedMethod, params?: Record<string, unknown>): Promise<unknown>
  /**
   * Поток событий с курсора `since` (события с id > since). Переживает рестарт демона: после
   * переподключения main доигрывает пропущенное с последнего доставленного id — без потерь и
   * без повторов. Возвращает отписку.
   */
  subscribe(since: number, onEvent: (ev: PultEvent) => void): () => void
  /** Смена состояния связи; колбэк сразу получает текущее. Возвращает отписку. */
  onConnection(cb: (s: ConnState) => void): () => void
  /** Поднять демона (кнопка «запустить» на плашке «демон недоступен»). */
  startDaemon(): Promise<void>
  restartDaemon?(): Promise<boolean>
  maintenanceInfo?(): Promise<MaintenanceInfo>
  runDoctor?(): Promise<import('../../src/env/doctor.js').DoctorReport>
  providerTools?(): Promise<ProviderTool[]>
  providerAction?(provider: 'claude' | 'codex', action: ProviderAction): Promise<ProviderOperation | null>
  providerOperation?(id: string): Promise<ProviderOperation>
  /** Остановить демона. main спрашивает подтверждение системным диалогом; отказ человека — `false`. */
  stopDaemon(): Promise<boolean>
  /** Системный выбор папки; `null` — человек передумал. */
  pickFolder(): Promise<string | null>
  /** Показать путь в Finder. */
  revealPath(path: string): Promise<void>
  /**
   * Положить текст в буфер обмена (команды «почини» из doctor). Через main, а не
   * `navigator.clipboard`: окну запрещены все разрешения Chromium, буфер в их числе.
   */
  copyText(text: string): Promise<void>
  /**
   * Уведомление macOS — только пока окно не в фокусе. Клик ведёт окно к `target`. `kind` — звук по виду,
   * `opts.sound: false` — тихо (О2). Старая оболочка лишние аргументы просто не передаёт.
   */
  notify(title: string, body: string, target?: NotifyTarget, kind?: NotifyKind, opts?: { sound?: boolean }): Promise<void>
  /** Клик по уведомлению, пункт строки меню или ссылка `pult://`: куда перейти. Возвращает отписку. */
  onNavigate(cb: (target: NavTarget) => void): () => void
  /**
   * Пути файлов, скопированных в Finder (⌘C на файле): вставка в поле реплики кладёт путь, как в
   * нативных приложениях. Пусто — в буфере не файлы. Необязательный: старая оболочка его не знает.
   */
  clipboardFilePaths?(): Promise<string[]>
  /** Пути перетащенных в окно файлов (`webUtils.getPathForFile`); файл без пути на диске — пропущен. */
  pathsForFiles?(files: File[]): string[]
  /**
   * Открыть ссылку из реплики в системном браузере. Только http(s) и mailto — main проверяет сам
   * (externalUrl.ts), окно ему не указ. Само окно никуда не уходит: навигация по-прежнему режется.
   * Необязательный: старая оболочка его не знает, интерфейс тогда копирует адрес.
   */
  openExternal?(url: string): Promise<void>
  /**
   * Окно 0.1.16: картинка из буфера (скриншот без файла, картинка из браузера) → PNG в
   * `PULT_HOME/attachments/<сессия>/<дата>/paste-<время>-<hex>.png` (shell/src/clipboardImage.ts). Из окна — ТОЛЬКО имя
   * сессии (main проверяет его правилом имён демона): путь выбирает main, байты main читает из системного буфера сам.
   * Своя папка у сессии — claude получает `--add-dir` только на неё. Ответ — путь, который окно вставляет в поле как
   * путь файла, или `{error}` словами. Необязательный: старая оболочка его не знает, интерфейс подсказывает обновить окно.
   */
  clipboardImage?: ClipboardImageBridge
  /** Сохранить snapshot файла/байтов в хранилище сессии; папка остаётся ссылкой. */
  attachments?: AttachmentBridge
  /** Open a local document after a click; executable/unknown types are only revealed in Finder. */
  openFile?(path: string): Promise<'opened' | 'revealed'>
  listFiles?(sessionId: string, source?: string, showHidden?: boolean): Promise<FileListing>
  previewFile?(sessionId: string, source: string): Promise<FilePreview>
  /** Растровое изображение только из папки сессии, кэша генерации или её media-хранилища. */
  readImage?(sessionId: string, source: string): Promise<{ dataUrl: string; name: string }>
  saveImage?(sessionId: string, source: string): Promise<boolean>
  openImage?(sessionId: string, source: string): Promise<void>

}

export interface AttachmentInput { name?: string; path?: string; bytes?: Uint8Array }
export type SavedAttachment = import('../../src/core/promptAttachments.js').PromptAttachment
export type AttachmentResult = SavedAttachment | { error: string }
export interface AttachmentBridge {
  /** Bytes or an existing attachment path only. Native source paths are obtained by preload/files or main/clipboard. */
  import(session: string, item: AttachmentInput): Promise<AttachmentResult>
  files(session: string, files: File[]): Promise<AttachmentResult[]>
  clipboard(session: string): Promise<AttachmentResult[]>
  preview(session: string, path: string): Promise<{ dataUrl: string } | { error: string }>
}

/** Ответ `clipboardImage.save()`. */
export type ClipboardImageResult = { path: string; width: number; height: number; bytes: number } | { error: string }

export interface ClipboardImageBridge {
  save(session: string): Promise<ClipboardImageResult>
}

/** Каналы IPC между preload и main. Имена в одном месте: опечатка в строке канала молчит. */
export const IPC = {
  speech: 'pult:speech',
  call: 'pult:call',
  runtimeView: 'pult:runtime-view',
  runtimePreview: 'pult:runtime-preview',
  runtimeEscape: 'pult:runtime-escape',
  subscribe: 'pult:subscribe',
  unsubscribe: 'pult:unsubscribe',
  event: 'pult:event',
  connection: 'pult:connection',
  connectionGet: 'pult:connection-get',
  startDaemon: 'pult:start-daemon',
  stopDaemon: 'pult:stop-daemon',
  restartDaemon: 'pult:restart-daemon',
  maintenanceInfo: 'pult:maintenance-info',
  runDoctor: 'pult:run-doctor',
  providerTools: 'pult:provider-tools',
  providerAction: 'pult:provider-action',
  providerOperation: 'pult:provider-operation',
  pickFolder: 'pult:pick-folder',
  revealPath: 'pult:reveal-path',
  openFile: 'pult:open-file',
  listFiles: 'pult:list-files',
  previewFile: 'pult:preview-file',
  copyText: 'pult:copy-text',
  notify: 'pult:notify',
  clipboardPaths: 'pult:clipboard-paths',
  clipboardImage: 'pult:clipboard-image',
  attachmentImport: 'pult:attachment-import',
  attachmentPreview: 'pult:attachment-preview',
  attachmentFiles: 'pult:attachment-files',
  attachmentClipboard: 'pult:attachment-clipboard',
  openExternal: 'pult:open-external',
  readImage: 'pult:read-image',
  saveImage: 'pult:save-image',
  openImage: 'pult:open-image',
  navigate: 'pult:navigate',
  testMode: 'pult:test-mode',
  languageGet: 'pult:language-get',
  reloadWindow: 'pult:reload-window',
} as const

/** Ответ main на `call`: конверт вместо исключения — код ошибки должен доехать до окна целым. */
export type CallReply = { ok: true; result: unknown } | { ok: false; error: BridgeError }
