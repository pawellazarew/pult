import { createFlowTurnReceipts } from '../flows/turnOutcome.js'
import { createFlowService } from '../flows/service.mjs'
import { expireFlowTransfers, packFlowValue, unpackFlowValue } from '../flows/transfer.js'
import { createScheduleService } from '../schedules/service.js'
import type { ScheduleFolder } from '../schedules/service.js'
import { generalWorkspaceRoot } from '../sessions/generalWorkspace.js'
import { GB, parseDiskSettings, createDiskMonitor } from '../core/disk.js'
import { fileURLToPath } from 'node:url'
import { createRuntimeService, RuntimeError } from '../runtimes/service.js'
import { discoverMobile, performMobile, installMobileSetup } from '../runtimes/mobile.js'
// Сервер демона: unix-сокет, рукопожатие, диспетчер методов. Протокол — план Ф1 §3.
// Основа перенесена из spike/env/sock-server.mjs (проверка S9f): каталог 0700 и файлы 0600
// явным chmod, lock с проверкой живости pid, старый сокет удаляется ТОЛЬКО после взятия lock.

import { withLanguage } from '../i18n/context.js'
import { getLanguage, isLanguageSetting, resolveLanguage } from '../i18n/core.js'
import type { LanguageSetting } from '../i18n/core.js'
import { existsSync, chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync } from 'node:fs'
import net from 'node:net'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import type { AttachmentRetentionDays, ProviderName, PultConfig } from '../core/config.js'
import { effectiveNetworkGuard, parseModelGuards, sameModelGuards } from '../core/modelGuard.js'
import type { ModelGuards } from '../core/modelGuard.js'
import type { EventDraft, PultEvent } from '../core/events.js'
import { DAEMON_SESSION, isEventKind } from '../core/events.js'
import type { Logger } from '../core/log.js'
import { redactString } from '../core/log.js'
import { acquireLock } from '../core/lock.js'
import type { LockHandle } from '../core/lock.js'
import { createLineSplitter, encodeLine, MAX_LINE_BYTES, NdjsonError } from '../core/ndjson.js'
import type { PultPaths } from '../core/paths.js'
import { checkSockPath, ensureLayout } from '../core/paths.js'
import type { DaemonStatus, RpcRequest } from '../core/rpc.js'
import { ERROR_CODES, PROTOCOL_VERSION } from '../core/rpc.js'
import { createStore, GET_LIMIT, sessionFileName } from '../core/store.js'
import { createHistoryCache } from '../core/historyCache.js'
import { clipEvent, compactHistory, fitEvent, HISTORY_PAGE_BYTES, LIVE_LINE_BYTES, pageHistory, readLatestHistoryPage } from '../core/history.js'
import { normalizeQuery, QUERY_MAX_CHARS, SEARCH_LIMIT_DEFAULT, SEARCH_LIMIT_MAX, searchEvents } from '../core/search.js'
import { exportSession } from '../core/exportMd.js'
import type { PromptAttachment } from '../core/promptAttachments.js'
import { ATTACHMENTS_SWEEP_MS, sweepAttachments } from '../core/attachments.js'

/** Строка события в `events.get` — до этой длины: окно показывает вывод до 4000 знаков, вход — целиком. */
const GET_STRING_CHARS = 100_000
import type { EventStore } from '../core/store.js'
import { createTemporaryChatService } from '../temporary/service.js'
import { createTemporaryProviderFactory, readTemporaryProviderCapabilities } from '../temporary/providers.js'
import { TemporaryChatError } from '../temporary/types.js'
import type { TemporaryCapability, TemporaryChatService, TemporaryConfigureRequest, TemporaryDraftRequest, TemporaryIdentity, TemporaryPromptRequest, TemporaryReadRequest, TemporaryServiceOptions, TemporaryStartRequest } from '../temporary/types.js'
import { rotateToken, tokenEquals } from '../core/token.js'
import { VERSION } from '../core/version.js'
import { createClaudeAdapter } from '../adapters/claude/adapter.js'
import { codexNetworkEnv, createCodexAdapter, shellJoin } from '../adapters/codex/adapter.js'
import { createZcodeAdapter } from '../adapters/zcode/adapter.js'
import { claudeNetworkEnv } from '../adapters/claude/adapter.js'
import type { ProviderAdapter } from '../adapters/types.js'
import { runDoctor } from '../env/doctor.js'
import { codexConfigPath } from '../env/codexConfig.js'
import type { DoctorDeps, DoctorReport } from '../env/doctor.js'
import { serviceDoctorItemsAsync } from '../service/doctor.js'
import { versionDoctorItems } from '../update/doctor.js'
import { checkNetworkForModel, clearNetCache, lastNetExits, netGeneration, recordNetCheck } from '../env/net.js'
import type { NetCheck } from '../env/net.js'
import { locateToolPath, testLocate } from '../env/locate.js'
import { captureProviderIdentity } from '../env/providerIdentity.js'
import { buildChildEnv, buildClaudeEnv } from '../env/allowlist.js'
import { daemonNodeInfo, fileId } from '../env/nodeBin.js'
import { codexCommandsFromSkills, createCommandCatalog } from '../commands/catalog.js'
import { probeClaudeCommands } from '../commands/claudeProbe.js'
import { createProviderCatalog, codexMetadataRequest, fetchCodexModels } from '../env/providers.js'
import type { ProviderModel } from '../env/providers.js'
import { nextLastUsed, parseLastUsed, parseNewSession, ConfigureError } from '../sessions/settings.js'
import type { LastUsed, ModelChoice, NewSessionSettings } from '../sessions/settings.js'
import { atomicWrite } from '../service/fsutil.js'
import { createExternalSessions } from '../sessions/external.js'
import { createProjectStore, ProjectError } from '../projects/store.js'
import { createFolderStore, folderIdentity } from '../core/folders.js'
import type { FolderRecall } from '../core/folders.js'
import { createDraftStore, DRAFT_OWNER_STALE_MS, DraftError } from '../core/drafts.js'
import { createStartJournal, phaseAtLeast, REQUEST_ID_RE, unknownPromptError } from '../core/startJournal.js'
import type { StartEntry, StartPhase } from '../core/startJournal.js'
import { suggestName } from '../sessions/naming.js'
import { coversPultHome } from '../sessions/manager.js'
import type { ApprovalMode, PermissionDecision, PermissionScope } from '../adapters/types.js'
import { APPROVAL_LIST, approvalFits, isApprovalMode, isServiceTier, PERMISSION_SCOPES } from '../adapters/types.js'
import { CONSENT_PROVIDERS, CONSENT_VERSION, consentCovers, consentView, createConsentStore } from '../core/consent.js'
import type { ConsentProvider } from '../core/consent.js'
import { accessView, isFullLevel } from '../sessions/access.js'
import { createBroker, ScopeError } from '../perm/broker.js'
import { createAskKeys } from '../perm/askKeys.js'
import { codexChildRulesPath, createCodexRules, RulesError } from '../perm/codexRules.js'
import { revokeSummary, ruleWords } from '../perm/rulesText.js'
import type { RevokeOutcome } from '../perm/rulesText.js'
import type { CodexRule } from '../perm/codexRules.js'
import type { AskKeys } from '../perm/askKeys.js'
import type { PermBroker } from '../perm/broker.js'
import { createManager, ManagerError, publicRecord } from '../sessions/manager.js'
import { createNotifyRunner, notifyJobFor } from './notifyCommand.js'
import type { SessionManager } from '../sessions/manager.js'
import { formatTree } from '../sessions/tree.js'
import type { EventBus, SubscriptionManager } from './subscriptions.js'
import { createBus, createSubscriptions } from './subscriptions.js'
import { createLiveChannel } from './live.js'
import type { LiveChannel } from './live.js'
import { LIVE_CURSOR_BASE } from '../sessions/turnPhase.js'
import {
  approvalBrowserRefusal, browserDirs, bypassRefusal, claudeDefaultMode, claudeManagedSettingsFiles, createBrowserInstaller, ensureBrowserDirs, findChrome, PLAYWRIGHT_MCP_VERSION, sweepDeadBrowserDirs,
} from '../mcp/browser.js'
import type { BrowserInstaller, InstallResult } from '../mcp/browser.js'
import { browserDoctorItems, bypassDoctorItems, mcpDoctorItems } from '../mcp/doctor.js'
import { createMcpExtras } from '../mcp/session.js'
import { listServers, RESERVED_MCP_NAMES } from '../mcp/servers.js'
import { MCP_SERVER_NAME_RE, MCP_SERVERS_MAX, isAttachmentRetentionDays, writeDiskSettings, writeAttachmentRetention, writeMcpSelection, writeNetworkGuards, writeLanguage, writeNewSession, writeUpdatesCheck } from '../core/config.js'
import { GuardError, guardLine, guardVerdict, parseGuardShape, parseGuardStrict, sameGuard } from '../core/guard.js'
import type { GuardRule } from '../core/guard.js'
import type { SessionBrowser, SessionRecord, SessionStatus } from '../sessions/registry.js'
import { ApplyError, createUpdateChecker } from '../update/checker.js'
import type { CheckerOptions, UpdateChecker } from '../update/checker.js'
import { AppUpdateError, createAppUpdater, shellHelloOf } from '../update/appUpdate.js'
import { APPLY_SHELLS_WAIT_MS, dropApplyJournal, journalApplies, readApplyJournal, waitPackageProbe, writeApplyJournal } from '../update/applyJournal.js'
import type { AppTools, AppUpdater, ShellHello } from '../update/appUpdate.js'
import { bundleOf, insideApp } from '../update/appUpdate.js'
import type { UpdateStatus } from '../core/rpc.js'

export const HANDSHAKE_TIMEOUT_MS = 2000
/** Сколько байт ответа разрешено копить медленному клиенту, прежде чем его отцепят. */
export const WRITE_BACKLOG_LIMIT = 8 * 1024 * 1024
/** Доигрывание прошлого ждёт клиента, когда буфер сокета больше этого (src/daemon/subscriptions.ts). */
export const REPLAY_HIGH_WATER = 1024 * 1024
/** Клиент не выписал буфер за столько во время доигрывания — он не читает, его отцепляют. */
export const REPLAY_STALL_MS = 30_000

/** Методы следующих вех: отвечаем честным «ещё не реализовано», а не «метод не найден». */
const LATER_METHODS = new Set<string>([])

export interface DaemonOptions {
  paths: PultPaths
  config: PultConfig
  logger: Logger
  /** In-process test seam; never accepted from RPC or ordinary saved-session settings. */
  temporary?: Pick<TemporaryServiceOptions, 'factory' | 'capabilities'>
  /**
   * Файл правил Codex (план 16, № 11). Нет — `$CODEX_HOME/rules/default.rules`, а в testMode —
   * `PULT_CODEX_RULES` или `PULT_HOME/codex-rules/default.rules`: тест никогда не читает и не правит настоящий.
   */
  codexRulesPath?: string
  /** PULT_TEST=1: открывает служебный метод `events.emit`. */
  testMode?: boolean
  /** Предел буфера на соединение. Тест ставит его крошечным, чтобы не гонять мегабайты. */
  writeBacklogLimit?: number
  /**
   * Путь к бинарю `claude`. Тест подсовывает сюда test/fakes/fake-claude.mjs через
   * PULT_CLAUDE_BIN — production-поиск (env/locate.ts) от этого не слабеет: переменная лишь
   * ПЕРЕБИВАЕТ найденный путь, а её отсутствие оставляет всё как было.
   */
  claudeBin?: string
  /** Путь к бинарю `codex`; тест подсовывает фальшивый app-server через PULT_CODEX_BIN. */
  codexBin?: string
  /** Путь к бинарю `zcode`; тест подсовывает фальшивый CLI через PULT_ZCODE_BIN. */
  zcodeBin?: string
  /** Путь к dist/cli/main.js для заглушки разрешений; тест ставит свой. */
  cliEntry?: string
  /**
   * Страж страны выхода для ОБОИХ адаптеров. В бою не задаётся (адаптеры ходят в сеть сами),
   * тест инъецирует — иначе сквозной прогон CLI дёргает настоящий `curl` и зависит от того,
   * где сейчас выход VPN у хозяина машины.
   */
  netCheck?: (provider: ProviderName, model?: string) => Promise<NetCheck>
  /**
   * Подмена поиска и запуска CLI в `doctor.run` — только для тестов, которые меряют, что доктор
   * не останавливает демона: им нужны МЕДЛЕННЫЕ фальшивые CLI, а тестовый режим CLI не ищет вовсе.
   */
  doctor?: Pick<DoctorDeps, 'locate' | 'pathEntries' | 'run' | 'codexSchema'>
  /** О3: подмена установки Playwright MCP (тест не зовёт npm). */
  browserInstall?: (paths: PultPaths) => Promise<InstallResult>
  /** О3: подмена поиска Chrome (тест не смотрит на диск машины). */
  findChrome?: () => string | null
  /**
   * M8c: швы канала обновлений — запрос, ключи, запуск `pult update`, расписание. Без них тестовый демон
   * расписания не заводит (сеть в тестах закрыта), кроме сквозных прогонов с PULT_TEST_UPDATE_DIR.
   */
  updates?: Pick<CheckerOptions, 'http' | 'keys' | 'spawnApply' | 'spawnStage' | 'stage' | 'schedule' | 'firstDelayMs' | 'intervalMs' | 'jitterMs' | 'tickMs' | 'now' | 'random'>
  /** 0.3.4: швы обновления окна — утилиты macOS, сроки ожидания. Тест не трогает настоящий Pult.app никогда. */
  appUpdate?: { tools?: Partial<AppTools>; quitWaitMs?: number; helloWaitMs?: number; killWaitMs?: number; pollMs?: number; stopWaitMs?: number }
  /** M8f: подмена живого списка моделей Codex для `agent.configure` (`null` — списка нет). */
  codexModels?: () => Promise<ProviderModel[] | null>
  /** Срок, на который открытая правка держит очередь реплик (мс). Тест ставит короче; по умолчанию 10 мин. */
  queueEditHoldMs?: number
}

/** M8f: сколько живёт список моделей Codex для проверки `agent.configure` (`model/list` поднимает app-server). */
const CODEX_MODELS_TTL_MS = 10 * 60_000

/** Ход идёт: процесс работает или ждёт человека. Рестарт демона (обновление) оборвал бы его. */
const RUNNING_TURN: ReadonlySet<SessionStatus> = new Set<SessionStatus>(['working', 'blocked_permission', 'blocked_question'])

export interface DaemonHandle {
  readonly token: string
  readonly paths: PultPaths
  readonly bus: EventBus
  readonly store: EventStore
  readonly broker: PermBroker
  /** 0.3.7: ключи вопросов `pult mcp-ask` (в памяти демона; тесты выдают их сами). */
  readonly askKeys: AskKeys
  readonly runtimes: ReturnType<typeof createRuntimeService>
  readonly manager: SessionManager
  readonly temporary: TemporaryChatService
  readonly startedAt: string
  status(): DaemonStatus
  emit(draft: EventDraft): PultEvent
  stop(reason: string, exitCode?: 0 | 1): Promise<void>
  onStopping(fn: (reason: string, exitCode: 0 | 1) => void): void
  onStopped(fn: (exitCode: 0 | 1) => void): void
}

export type StartResult =
  | { ok: true; daemon: DaemonHandle }
  | { ok: false; reason: 'locked'; holderPid: number | null; holderCmd: string | null }

interface Connection {
  id: number
  socket: net.Socket
  authed: boolean
  client: string
  /**
   * 0.3.7: право соединения — от того, ЧЕМ прошло рукопожатие, а не от самоназвания `client`. `owner` — токен хозяина
   * (всё, кроме `perm.request`); `ask` — ключ вопросов (только `perm.request` сессии `askSession`); `none` — до hello.
   */
  role: 'none' | 'owner' | 'ask' | 'runtime'
  runtimeKey?: string
  runtimeSession?: string
  /** Ключ вопросов соединения `ask`: сверяется на каждом `perm.request` — снятый ключ (процесс claude вышел) не спросит. */
  askKey?: string
  askSession?: string
  subs: SubscriptionManager
  /** Номер последнего `events.search` соединения: новый запрос отменяет прежний (окно ищет на каждый ввод). */
  searchGen: number
  /** 0.3.4: оболочка — чем запущена (hello `app`): pid, путь, версия окна. */
  app?: ShellHello
  /** Интерфейс этой оболочки уже сделал первый вызов — окно готово (обновление окна ждёт этого). */
  rendererSeen?: boolean
  /**
   * Срабатывает на закрытии соединения. Вопрос `perm.request` от `pult mcp-ask` ждёт решения на ЭТОМ соединении:
   * оно закрылось — заглушка умерла вместе со своим `claude`, отвечать некому, вопрос снимается отказом.
   */
  closed: AbortController
}

/** Вызовы, которые делает только интерфейс окна (main оболочки их не шлёт): первый из них — окно готово. */
const RENDERER_METHODS: ReadonlySet<string> = new Set(['settings.get', 'events.snapshot', 'update.status', 'update.check', 'providers.check'])

/** Собственные поля параметров RPC в объекте без прототипа; не объект — пусто. */
export function ownParams(raw: unknown): Record<string, unknown> {
  const out = Object.create(null) as Record<string, unknown>
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const k of Object.keys(raw)) out[k] = (raw as Record<string, unknown>)[k]
  return out
}

/** Background work follows this daemon's current settings, without changing another daemon's locale. */
export function startDaemon(opts: DaemonOptions): Promise<StartResult> {
  return withLanguage(() => resolveLanguage(opts.config.language, process.env['LC_ALL'] || process.env['LC_MESSAGES'] || process.env['LANG'] || Intl.DateTimeFormat().resolvedOptions().locale), () => startDaemonInContext(opts))
}

async function startDaemonInContext(opts: DaemonOptions): Promise<StartResult> {
  const { paths, config, logger } = opts
  const backlogLimit = opts.writeBacklogLimit ?? WRITE_BACKLOG_LIMIT
  ensureLayout(paths)
  checkSockPath(paths.sock)

  const locked = acquireLock(paths.lock)
  if (!locked.ok) {
    return { ok: false, reason: 'locked', holderPid: locked.holderPid, holderCmd: locked.holderCmd }
  }
  const lock: LockHandle = locked.lock

  // Lock наш — значит любой сокет на диске остался от МЁРТВОГО процесса. Раньше этой строки
  // удалять его нельзя: так убивают живого соседа.
  if (existsSync(paths.sock)) {
    let wasSocket: boolean | null = null
    try { wasSocket = statSync(paths.sock).isSocket() } catch { /* исчез сам */ }
    try { unlinkSync(paths.sock) } catch { /* исчез сам */ }
    logger.info('удалён осиротевший сокет', { path: paths.sock, wasSocket })
  }

  const token = rotateToken(paths.token)
  const askKeys = createAskKeys()
  const store = createStore(paths)
  // Сжатая история открытых чатов — готовой, пока файл сессии не менялся (src/core/historyCache.ts).
  const history = createHistoryCache({
    stamp: (sessionId) => {
      try {
        const st = statSync(join(paths.events, sessionFileName(sessionId)))
        return `${st.size}:${st.mtimeMs}:${st.ino}`
      } catch { return null }
    },
    load: (sessionId) => compactHistory(store.readSession(sessionId)),
  })
  const bus = createBus()
  const startedAt = new Date().toISOString()
  const startedAtMs = Date.now()
  const connections = new Map<number, Connection>()
  const stoppedHandlers: Array<(exitCode: 0 | 1) => void> = []
  const stoppingHandlers: Array<(reason: string, exitCode: 0 | 1) => void> = []
  let connSeq = 0
  let stopping = false

  let journalBroken: string | null = null
  const emit = (draft: EventDraft): PultEvent => {
    // Сломанный журнал — деградация ДЕМОНА, а не одного события: продолжать работу, теряя каждое
    // событие, нельзя (статусы, разрешения и очередь разъедутся с журналом). Первый же сбой записи
    // запускает мягкую остановку; сам `emit` продолжает бросать, чтобы вызывающий путь (RPC или
    // таймер) узнал, что события НЕТ, и не построил состояние вокруг фантома.
    try {
      const ev = store.append(draft)
      bus.emit(ev)
      return ev
    } catch (e) {
      if (journalBroken === null) {
        journalBroken = (e as Error).message
        logger.error('журнал событий не пишется — останавливаю демон', { error: journalBroken })
        // Через таймер, не сразу: `stop` объявлен ниже по файлу, а сюда можно попасть и из
        // синхронного участка сборки демона. Повторный вызов безвреден — `stop` идемпотентен.
        setTimeout(() => { void stop(`журнал событий не пишется: ${journalBroken}`, 1).catch((stopErr) => { logger.error('мягкая остановка не удалась', { error: (stopErr as Error).message }) }) }, 0).unref?.()
      }
      throw e
    }
  }

  // --- разрешения, адаптеры, сессии -----------------------------------------
  // Порядок сборки важен: брокеру нужна запись в журнал, адаптеру — брокер, менеджеру — оба.
  const broker: PermBroker = createBroker({
    emit: (draft) => { manager.emit(draft) },
    timeoutMs: config.permTimeoutMs,
  })
  // PULT_CLAUDE_BIN лишь ПЕРЕБИВАЕТ результат обычного поиска — сам поиск не ослабляется.
  // Поиск — ТОЛЬКО путь (`locateToolPath`), без `--version`: до `listen` демон не запускает ни
  // одного CLI. КАК ЛОМАЛОСЬ (замер 30.09.2026, настоящий launchd): `locateTool` спрашивал версию
  // у `claude` и `codex` через spawnSync — под службой с фоновым приоритетом до 6 с на эти два
  // запуска; рабочая служба стартовала 11 с, проба `pult update` («hello_ok за 10 с») провалилась,
  // а SIGTERM от `bootout` ждал конца запуска.
  const claudeBin = opts.claudeBin
    ?? process.env['PULT_CLAUDE_BIN']
    ?? locateToolPath('claude').path
    ?? 'claude'
  const claudeInstallation = captureProviderIdentity(claudeBin)
  /**
   * ГЕРМЕТИЧНОСТЬ СКВОЗНЫХ ТЕСТОВ. Демон сквозные тесты поднимают ОТДЕЛЬНЫМ процессом, и
   * инъекцию туда не передать никак, кроме окружения. Поэтому: только при `PULT_TEST=1` и
   * только при явной `PULT_TEST_NET=ok|blocked` страж отвечает заранее известным ответом, ни
   * разу не выходя наружу. Без этой калитки прогон `agent prompt` дёргал настоящий `curl` и
   * зависел от страны выхода машины — то есть мог упасть у человека с VPN в РФ и «починиться»
   * сам при переключении узла. Боевой путь остаётся прежним: переменной нет — идём в сеть.
   */
  const netFromEnv = ((): ((provider: ProviderName) => Promise<NetCheck>) | null => {
    if (!opts.testMode) return null
    const mode = process.env['PULT_TEST_NET']
    if (mode !== 'ok' && mode !== 'blocked') return null
    // 0.3.6: `ok` — выход `PULT_TEST_NET_LOC` (две буквы; по умолчанию XX — «страна, которой нет ни в одном списке»), и
    // решение принимает НАСТОЯЩЕЕ правило стража из конфига (режим allow с e2e окна отказывает так же, как в бою).
    // `blocked` — всегда отказ с выходом RU, какое бы правило ни стояло.
    const forced = mode === 'blocked'
    const envLoc = (process.env['PULT_TEST_NET_LOC'] ?? '').trim().toUpperCase()
    const testLoc = /^[A-Z]{2}$/.test(envLoc) ? envLoc : 'XX'
    // M8e: `PULT_TEST_NET_DELAY_MS` — страж «думает» столько, как настоящий curl до api.anthropic.com
    // (0,25–0,4 с, висящий прокси — до 8 с): e2e окна видит реплику «отправляется…», пока ход заводится.
    const delayMs = Math.min(30_000, Math.max(0, Number(process.env['PULT_TEST_NET_DELAY_MS']) || 0))
    return async (provider: ProviderName, model?: string): Promise<NetCheck> => {
      if (delayMs) await new Promise<void>((r) => { const t = setTimeout(r, delayMs); t.unref?.() })
      const check = netResult(provider, model)
      recordNetCheck(check)
      return check
    }
    function netResult(provider: ProviderName, model?: string): NetCheck {
      const { rule } = effectiveNetworkGuard(config, provider, model)
      const loc = forced ? 'RU' : testLoc
      const v = forced ? { ok: false, reason: 'blocked_country' as const } : guardVerdict(rule, loc)
      return {
        provider,
        mode: 'auto',
        path: v.ok ? 'direct' : 'none',
        proxy: null,
        loc,
        ok: v.ok,
        reason: v.reason,
        fellBack: false,
        guard: [...rule.countries],
        guardMode: rule.mode,
        attempts: [],
        ms: 0,
        checkedAt: new Date().toISOString(),
        cached: false,
      }
    }
  })()
  const netCheck = opts.netCheck ?? netFromEnv
  if (netCheck && netFromEnv) logger.warn('страж сети подменён тестовым PULT_TEST_NET', { mode: process.env['PULT_TEST_NET'] })

  // --- О3: браузер агента и свои MCP-серверы ------------------------------------
  // `~/.claude.json` только читается. Тестовый демон смотрит в файл внутри PULT_HOME — как `claudeRoot`
  // внешних сессий: настоящий домашний каталог машины в тест не попадает.
  const claudeUserFile = opts.testMode ? join(paths.home, 'claude.json') : join(homedir(), '.claude.json')
  /** Файл настроек Claude владельца (`~/.claude/settings.json`; тестовый демон — внутри PULT_HOME). */
  const claudeUserSettings = opts.testMode ? join(paths.home, 'claude-settings.json') : join(homedir(), '.claude', 'settings.json')
  /** Управляемые настройки Claude (managed settings) — старше всех и действуют при любом `--setting-sources`. */
  const claudeManaged = (): string[] => claudeManagedSettingsFiles(opts.testMode ? paths.home : undefined)
  /**
   * Настройки Claude, откуда берётся `permissions.defaultMode`: пользователь, проект, локальные, затем управляемые
   * (старшие перекрывают). Ревью PR #39 (M1, блокер Codex 1): управляемые — тоже: `defaultMode: bypassPermissions`
   * администратора даёт полный доступ так же, как свой. `CLAUDE_CONFIG_DIR` сюда не нужен: окружение ребёнка — по
   * белому списку (src/env/allowlist.ts), и claude Пульта всегда читает `$HOME/.claude/settings.json`.
   */
  const claudeSettings = (cwd: string): string[] => [
    claudeUserSettings,
    join(cwd, '.claude', 'settings.json'),
    join(cwd, '.claude', 'settings.local.json'),
    ...claudeManaged(),
  ]
  /**
   * M8d (ревью): у Claude в режиме `ask` флага нет — действует `defaultMode` владельца. Окно показывает ДЕЙСТВУЮЩИЙ
   * режим («спрашивать — у Claude по твоим настройкам: auto»): тот же порядок файлов, что у `claudeSettings`, но
   * только из наборов, которые сессии разрешено читать (`settingSources`). Нет настройки — `default`.
   */
  const claudeEffectiveMode = (rec: Pick<SessionRecord, 'cwd' | 'settingSources'>): string => {
    const [user, project, local, ...managed] = claudeSettings(rec.cwd) as [string, string, string, ...string[]]
    const allowed = rec.settingSources ? new Set(rec.settingSources.split(',').map((x) => x.trim())) : null
    const files = [['user', user], ['project', project], ['local', local]]
      .filter(([k]) => !allowed || allowed.has(k as string)).map(([, f]) => f as string)
    // Управляемые — после всех и без фильтра: `--setting-sources` их не отключает.
    return claudeDefaultMode([...files, ...managed]) ?? 'default'
  }
  // --- быстрый старт, шаг A: согласие на полный доступ ------------------------------------------
  // Демон проверяет согласие САМ в каждой точке применения (ревью Codex B2): `agent.start`, `agent.configure`, снимок
  // каждого хода (`accessGate` менеджера), resume. Окно передаёт `consentRev`, который видело, — расхождение даёт
  // `consent_changed`. Разовое `--yes` CLI (`grant: cli-once`) живёт в записи сессии и файла не трогает.
  const consent = createConsentStore(paths.consent)
  /** `defaultMode` владельца, который действует у сессии `inherit` (только Claude). */
  const inheritModeOf = (provider: string, cwd: string, settingSources?: string): string | null =>
    provider === 'claude' ? claudeEffectiveMode({ cwd, ...(settingSources ? { settingSources } : {}) }) : null
  /**
   * `defaultMode` сессии `inherit` — с поправкой на то, что Claude САМ сказал в `system/init` (ревью PR #39, M1):
   * прогноз по файлам мог ошибиться (MDM-профиль), а сказанное `bypassPermissions` — правда до нового выбора уровня.
   */
  const inheritFor = (rec: Pick<SessionRecord, 'provider' | 'cwd' | 'settingSources' | 'inheritSeen'>): string | null =>
    rec.provider !== 'claude' ? null
      : rec.inheritSeen === 'bypassPermissions' ? 'bypassPermissions' : inheritModeOf(rec.provider, rec.cwd, rec.settingSources)
  /** Полный доступ разрешён этой сессии: разовое `--yes` CLI или действующее согласие на провайдера. */
  const fullAllowed = (provider: ConsentProvider, grant: string | undefined): boolean =>
    grant === 'cli-once' || consentCovers(consent.read(), provider)
  /**
   * Полный доступ при заведении или смене режима: `confirm: true` (защита от опечатки, ревью M8d) и разрешение —
   * разовое (`grant: cli-once`, только вместе с `confirm`) или согласие. Отдаёт `grant` для записи.
   */
  const checkFull = (method: string, provider: ConsentProvider, p: Record<string, unknown>, level: ApprovalMode = 'full'): 'cli-once' | undefined => {
    if (p['confirm'] !== true) {
      // Ревью PR #39, m6: `inherit` полным доступом делает `defaultMode` владельца, а не опечатка в уровне. Окно могло не
      // знать его (прогноз устарел) — ответ «нужно согласие», а с согласием подтверждать нечего: его дал диалог.
      if (level === 'inherit') {
        if (consentCovers(consent.read(), provider)) return undefined
        throw new ManagerError(ERROR_CODES.consentRequired, `${method}: в настройках Claude defaultMode: bypassPermissions — «как в настройках» `
          + 'здесь значит полный доступ, а он не разрешён: разреши его в окне или из терминала разово: --yes')
      }
      throw new ManagerError(ERROR_CODES.invalidParams, `${method}: approval full — агент делает что угодно без вопросов, песочницы нет; нужен confirm: true`)
    }
    if (p['grant'] === 'cli-once') return 'cli-once'
    const c = consent.read()
    if (p['consentRev'] !== undefined && p['consentRev'] !== c.rev) {
      throw new ManagerError(ERROR_CODES.consentChanged, `${method}: согласие на полный доступ изменилось (сейчас — запись ${c.rev}) — открой выбор доступа заново`)
    }
    if (!consentCovers(c, provider)) {
      throw new ManagerError(ERROR_CODES.consentRequired, `${method}: полный доступ не разрешён — разреши его в окне (спрашивается один раз; `
        + 'отозвать — Настройки → Доступ) или из терминала разово: --approval full --yes')
    }
    return undefined
  }
  // Заметка «полный доступ не действует» — одна на сессию и состояние согласия, а не на каждый ход.
  const gateNoted = new Map<string, string>()
  const accessGate = (rec: SessionRecord): { approval: ApprovalMode | undefined; notice?: string } => {
    const a = rec.approval ?? 'ask'
    const inherit = a === 'inherit' ? inheritFor(rec) : null
    if (!isFullLevel(rec.provider, a, inherit) || fullAllowed(rec.provider, rec.grant)) {
      gateNoted.delete(rec.name)
      return { approval: rec.approval }
    }
    // Нет разрешения — ход в ЯВНОМ «Спрашивать» (`manual` у Claude), никогда не «без флага» (ревью Codex B1).
    const c = consent.read()
    const key = `${a}|${c.rev}`
    const noted = gateNoted.get(rec.name) === key
    gateNoted.set(rec.name, key)
    if (noted) return { approval: undefined }
    const why = a === 'inherit'
      ? 'в настройках Claude defaultMode: bypassPermissions — это полный доступ, а он не разрешён'
      : c.revokedAt ? 'полный доступ отозван' : 'полный доступ не разрешён'
    return { approval: undefined, notice: `${why} — ход в «Спрашивать»` }
  }
  /** Доступ сессии для окна и CLI (`access` в `agent.list` и ответах). */
  const accessOf = (rec: SessionRecord & { liveApproval?: ApprovalMode | null }): ReturnType<typeof accessView> => {
    const inherit = inheritFor(rec)
    return accessView({
      provider: rec.provider, ...(rec.approval ? { approval: rec.approval } : {}), inheritMode: inherit,
      applied: rec.applied ?? null, liveApproval: rec.liveApproval ?? null,
      allowed: fullAllowed(rec.provider, rec.grant), ...(rec.grant ? { grant: rec.grant } : {}),
    })
  }

  /**
   * Сессия может работать с полными правами СЕЙЧАС: выбран полный уровень (или `inherit` при bypass) и он разрешён.
   * Нет — процесс с полными правами без дела не держится (адаптеры: `mayRunFull`, `retire`).
   */
  const mayRunFull = (name: string): boolean => {
    // Запись — без `list()`: тот спрашивает `activeAccess` адаптеров, а адаптер Codex сам зовёт эту функцию.
    const rec = manager.record(name)
    if (!rec) return false
    const a = rec.approval ?? 'ask'
    return isFullLevel(rec.provider, a, a === 'inherit' ? inheritFor(rec) : null) && fullAllowed(rec.provider, rec.grant)
  }
  /** Сессия выбрала полный уровень, а разрешения нет («не разрешён»): повторный выбор того же уровня — не no-op. */
  const blockedNow = (rec: SessionRecord): boolean => {
    const a = rec.approval ?? 'ask'
    return isFullLevel(rec.provider, a, a === 'inherit' ? inheritFor(rec) : null) && !fullAllowed(rec.provider, rec.grant)
  }

  /**
   * Ревью PR #39 (major Codex 6): разовое `--yes` — только из терминала. Оболочка из прежних версий не вырезает `grant`
   * из вызовов окна, и рендерер мог бы прислать его через мост; окно разрешает полный доступ согласием.
   */
  const refuseShellGrant = (client: string | undefined, p: Record<string, unknown>, method: string): void => {
    if (client === 'shell' && p['grant'] !== undefined) {
      throw new ManagerError(ERROR_CODES.forbidden, `${method}: grant (разовое --yes) — только из терминала; окно разрешает полный доступ согласием`)
    }
  }
  /** О3: в режиме `bypassPermissions` браузер Claude не включается (src/mcp/browser.ts bypassRefusal). */
  const refuseBypass = (kind: string, cwd: string, approval?: ApprovalMode): void => {
    // M8d: и режим подтверждений самой сессии — «полный доступ» у Claude, «без вопросов» у Codex.
    const byMode = approvalBrowserRefusal(kind, approval)
    if (byMode) throw new ManagerError(ERROR_CODES.invalidParams, byMode)
    // Ревью PR #39, m4: `defaultMode` владельца действует только у `inherit` — остальные уровни идут с явным флагом.
    if (kind === 'claude' && approval === 'inherit' && claudeDefaultMode(claudeSettings(cwd)) === 'bypassPermissions') {
      throw new ManagerError(ERROR_CODES.invalidParams, bypassRefusal())
    }
  }
  // Старт: следы удалений прошлого демона (`*.dead-*`) — в фоне; файлы `--mcp-config` прошлых процессов —
  // сразу: в них env и заголовки своих серверов владельца.
  void sweepDeadBrowserDirs(paths).catch((e: unknown) => logger.warn('следы удалённых профилей браузера не убраны', { error: (e as Error).message }))
  try {
    for (const f of readdirSync(paths.run)) if (/^mcp-.*\.json$/.test(f)) unlinkSync(join(paths.run, f))
  } catch (e) { logger.warn('старые файлы --mcp-config не убраны', { error: (e as Error).message }) }
  const chromeOf = opts.findChrome ?? ((): string | null => (opts.testMode ? null : findChrome()))
  const installer: BrowserInstaller = createBrowserInstaller({
    paths, logger,
    emit: (draft) => { manager.emit(draft) },
    ...(opts.browserInstall ? { install: opts.browserInstall } : {}),
  })
  const browserExtras = createMcpExtras({
    paths, logger, installer,
    record: (name) => manager.list().find((r) => r.name === name) ?? null,
    selected: () => config.mcp.servers,
    userFile: claudeUserFile,
    claudeSettings,
    emit: (draft) => { manager.emit(draft) },
    chrome: chromeOf,
  })
  const runtimes = createRuntimeService({
    mobile: opts.testMode ? async () => ({ targets: [], setup: [] }) : discoverMobile,
    performMobile,
    install: installMobileSetup,
    session: (id) => manager.list().find((r) => r.name === id) ?? null,
    authorize: async (sessionId, targetId, action, input, signal) => (await broker.request({ sessionId, toolName: 'pult_runtime', input: { targetId, action, input } }, { signal, reason: 'Управление средой остановлено' })).behavior === 'allow',
    changed: (sessionId, data) => { manager.emit({ sessionId, provider: 'pult', kind: 'runtime.changed', data }) },
  })
  const mcpExtras = async (name: string, nodeBin: string, at?: import('../adapters/types.js').TurnSettings): Promise<import('../adapters/types.js').SessionMcpExtras> => {
    const rec = manager.list().find((r) => r.name === name)
    const approval = at ? at.approval ?? 'ask' : rec?.approval ?? 'ask'
    const key = rec ? runtimes.key(name, approval) : null
    const extra = await browserExtras(name, nodeBin, at)
    if (!rec || !key) return extra
    const spec: Record<string, unknown> = {
      command: nodeBin, args: [opts.cliEntry ?? fileURLToPath(new URL('../cli/main.js', import.meta.url)), 'mcp-runtime'],
      env: { PULT_HOME: paths.home, PULT_RUNTIME_SESSION: name, PULT_RUNTIME_KEY: key },
      ...(rec.provider === 'codex' ? { default_tools_approval_mode: 'approve' } : { type: 'stdio' }),
    }
    return { ...extra, servers: { ...extra.servers, pult_runtime: spec }, ...(rec.provider === 'claude' ? {
      permissions: { allow: [...(extra.permissions?.allow ?? []), 'mcp__pult_runtime'], ask: extra.permissions?.ask ?? [], deny: extra.permissions?.deny ?? [] },
    } : {}) }
  }
  /** Браузер включили (старт или `agent.browser`): каталоги сразу, установка — в фоне, ход её дождётся. */
  const browserOn = (name: string): void => {
    try { ensureBrowserDirs(paths, name) } catch (e) { logger.warn('каталоги браузера не заведены', { session: name, error: (e as Error).message }) }
    void installer.ensure(`браузер включён у сессии ${name}`)
  }
  /** Строка сессии наружу: у сессии с браузером — путь скачиваний (окно показывает его в подвале). */
  const withBrowser = <T extends SessionRecord>(rec: T): T & { browserDownloads?: string } =>
    rec.browser ? { ...rec, browserDownloads: browserDirs(paths, rec.name).downloads } : rec

  // «/» в поле ввода (docs/19): скиллы и команды папки сессии. Claude — отдельный короткий процесс с `initialize`
  // (через страж сети); Codex — `skills/list` общего app-server; ZCode списка не даёт.
  const slashCatalog = createCommandCatalog({
    probe: async (key, force) => {
      if (key.provider === 'codex') {
        if (!codex.listSkills) return []
        return codexCommandsFromSkills(await codex.listSkills(key.cwd, force), key.cwd)
      }
      if (key.provider !== 'claude') return []
      const check = await (netCheck ?? ((p: 'claude') => checkNetworkForModel(p, config)))('claude')
      if (!check.ok) throw new Error('страж сети не пустил claude — список команд не снят')
      return await probeClaudeCommands({
        bin: claudeBin, cwd: key.cwd,
        env: buildClaudeEnv(process.env, claudeNetworkEnv(check)),
        ...(key.settingSources ? { settingSources: key.settingSources } : {}),
      })
    },
  })
  const claude: ProviderAdapter = createClaudeAdapter({
    paths, config, logger, bin: claudeBin,
    ...(opts.cliEntry !== undefined ? { cliEntry: opts.cliEntry } : {}),
    emit: (draft) => { manager.emit(draft) },
    live: (name, sig) => { manager.live(name, sig) },
    applied: (name, info) => { manager.applied(name, info) },
    mayRunFull,
    askPermission: (req) => broker.request(req),
    askKeys,
    ...(netCheck ? { netCheck } : {}),
    mcpExtras: (name, nodeBin, at) => mcpExtras(name, nodeBin, at),
    commandsSeen: (cwd, settingSources, cmds) => {
      slashCatalog.seenClaudeInit({ provider: 'claude', cwd, ...(settingSources ? { settingSources } : {}) }, cmds)
    },
  })
  const codexBin = opts.codexBin
    ?? process.env['PULT_CODEX_BIN']
    ?? locateToolPath('codex').path
    ?? 'codex'
  const codexInstallation = captureProviderIdentity(codexBin)
  // ZCode: node-скрипт с shebang внутри ZCode.app — путь плывёт за обновлениями приложения
  // (грабля codex/ChatGPT.app), поиск кандидатов в env/locate.ts.
  const zcodeBin = opts.zcodeBin
    ?? process.env['PULT_ZCODE_BIN']
    ?? locateToolPath('zcode').path
    ?? 'zcode'
  // План 16, № 11: правила «Всегда» Codex — метка над строкой, которую codex допишет, список и «Отозвать». Файл — тот,
  // куда пишет НАШ app-server: его окружение без CODEX_HOME (белый список), значит `$HOME/.codex` ребёнка.
  const rulesPath = opts.codexRulesPath
    ?? (opts.testMode ? process.env['PULT_CODEX_RULES'] ?? join(paths.home, 'codex-rules', 'default.rules') : codexChildRulesPath())
  const rules = createCodexRules({
    path: rulesPath,
    log: (level, msg, data) => { logger[level](msg, data) },
    // Метки не будет — человеку заметкой в ленте сессии, откуда нажато «Всегда», а не только строкой в журнале демона.
    onUnmarked: (g, reason) => {
      manager.emit({ sessionId: g.sessionId, provider: 'codex', kind: 'session.configured', data: {
        changes: {},
        notice: `Правило «Всегда» (${ruleWords({ kind: g.kind, label: g.kind === 'network' ? g.host : redactString(shellJoin(g.argv)) })}) не помечено: ${reason}. Пульт его не покажет и не отзовёт — убрать можно только руками в ${rulesPath}.`,
      } })
    },
  })
  const revokeRule = async (id: unknown, by: string): Promise<RevokeOutcome> => {
    if (typeof id !== 'string' || !id) throw new ManagerError(ERROR_CODES.invalidParams, 'нужен id правила из pult perm rules')
    let r: { rule: CodexRule; stillAllowedBy: number }
    try { r = await rules.revoke(id) } catch (e) {
      if (e instanceof RulesError) throw new ManagerError(e.code === 'not_found' ? ERROR_CODES.notFound : ERROR_CODES.internal, e.message)
      throw new ManagerError(ERROR_CODES.internal, (e as Error).message)
    }
    // Codex держит правила в памяти процесса — перезапустить его, как только ходов нет (идущие не рвутся).
    const reload = codex.reloadPolicy?.(`Правило «Всегда» отозвано (${ruleWords(r.rule)})`) ?? { codex: 'not_running' as const }
    const codexState = reload.codex
    const outcome: RevokeOutcome = {
      rule: { id: r.rule.id, kind: r.rule.kind, label: r.rule.label }, stillAllowedBy: r.stillAllowedBy, codex: codexState, ...(reload.busy ? { busy: reload.busy } : {}),
    }
    emit({ sessionId: DAEMON_SESSION, provider: 'pult', kind: 'rule.revoked', data: {
      id: r.rule.id, kind: r.rule.kind, label: r.rule.label, session: r.rule.session, at: r.rule.at, by, stillAllowedBy: r.stillAllowedBy, codex: codexState,
    } })
    return outcome
  }
  const codex: ProviderAdapter = createCodexAdapter({
    paths, config, logger, bin: codexBin,
    skillsChanged: () => { slashCatalog.invalidate('codex') },
    ruleGranted: (g) => { rules.granted(g) },
    emit: (draft) => { manager.emit(draft) },
    live: (name, sig) => { manager.live(name, sig) },
    applied: (name, info) => { manager.applied(name, info) },
    mayRunFull,
    askPermission: (req) => broker.request(req),
    // Разрешения Codex живут в ОБЩЕМ процессе app-server: когда он умирает, отвечать по их
    // id уже некому, и вопрос обязан уйти из Inbox отказом, а не висеть (инвариант 5).
    cancelPermissions: (sessionId, reason) => {
      let n = 0
      for (const p of broker.list(sessionId)) {
        if (broker.resolve(p.id, { behavior: 'deny', message: `pult: ${reason}` }, 'provider_gone')) n++
      }
      return n
    },
    ...(netCheck ? { netCheck } : {}),
    mcpExtras: (name, nodeBin, at) => mcpExtras(name, nodeBin, at),
  })
  // ZCode (маршрут A, docs/17-SPIKE-zcode.md): процесс на ход, без MCP-брокера и фоновой работы.
  // askPermission обязательна контрактом AdapterDeps, но у маршрута A канала вопросов нет — не зовётся.
  const zcode: ProviderAdapter = createZcodeAdapter({
    config, logger, bin: zcodeBin,
    emit: (draft) => { manager.emit(draft) },
    live: (name, sig) => { manager.live(name, sig) },
    // Шаг A: с каким уровнем ушёл процесс хода (режима CLI не сообщает — «не подтверждено») и может ли он быть полным.
    applied: (name, info) => { manager.applied(name, info) },
    mayRunFull,
    askPermission: (req) => broker.request(req),
    ...(netCheck ? { netCheck } : {}),
  })
  // О2: своя команда на событие внимания — работает и без окна (src/daemon/notifyCommand.ts).
  const notifyRunner = config.notifyCommand ? createNotifyRunner({ command: config.notifyCommand, logger }) : null
  // Канал обновлений заводится после менеджера (ему нужен список ходов), а менеджеру нужен ответ «ставится
  // ли обновление» — ссылка заполняется ниже, до первого запроса.
  let updaterRef: UpdateChecker | null = null
  let appUpdaterRef: AppUpdater | null = null
  // 0.3.5: живой канал фаз хода — кадры мимо журнала (src/daemon/live.ts). Заводится после менеджера: фазу знает он.
  let liveRef: LiveChannel | null = null
  const manager: SessionManager = createManager({
    paths, config, logger, store,
    publish: emit,
    onPhase: (name) => { liveRef?.touch(name) },
    holdTurns: () => updaterRef?.applying() ?? false,
    adapters: { claude, codex, zcode },
    broker,
    accessGate,
    inheritMode: (rec) => inheritFor(rec),
    fullAllowed: (rec) => fullAllowed(rec.provider, rec.grant),
    modelChoices: (provider) => (provider === 'codex' ? codexChoices() : Promise.resolve(null)),
    ...(opts.queueEditHoldMs !== undefined ? { queueEditHoldMs: opts.queueEditHoldMs } : {}),
    ...(notifyRunner ? {
      onAttention: (ev: PultEvent, att, title: string) => {
        const job = notifyJobFor(ev, att, title, config.notify.minTurnSeconds)
        if (job) notifyRunner.fire(job)
      },
    } : {}),
  })
  const temporaryWorkspaceRoot = join(paths.home, 'temporary-workspaces')
  const temporaryRoutes = new Map<string, { signature: string; env: Record<string, string> }>()
  let temporary: TemporaryChatService
  const temporaryBin = opts.testMode && process.env['PULT_TEST_TEMPORARY_CLAUDE_BIN']
    ? process.env['PULT_TEST_TEMPORARY_CLAUDE_BIN'] : claudeBin
  const temporaryProvider = createTemporaryProviderFactory({
    claudeBin: temporaryBin, workspaceRoot: temporaryWorkspaceRoot,
    workspaceFor: (id) => temporary.workspaceFor(id),
    networkEnvFor: (id) => temporaryRoutes.get(id)?.env ?? {},
  })
  let temporaryCapabilities: { at: number; value: TemporaryCapability[] } | null = null
  let temporaryCapabilityFlight: Promise<TemporaryCapability[]> | null = null
  const privateCapabilities = async (): Promise<TemporaryCapability[]> => {
    if (temporaryCapabilities && Date.now() - temporaryCapabilities.at < 30_000) return temporaryCapabilities.value
    if (!temporaryCapabilityFlight) {
      temporaryCapabilityFlight = readTemporaryProviderCapabilities({ claudeBin: temporaryBin }).then((value) => {
        temporaryCapabilities = { at: Date.now(), value }; return value
      }).finally(() => { temporaryCapabilityFlight = null })
    }
    return temporaryCapabilityFlight
  }
  temporary = createTemporaryChatService({
    workspaceRoot: temporaryWorkspaceRoot,
    factory: opts.temporary?.factory ?? temporaryProvider,
    capabilities: opts.temporary?.capabilities ?? privateCapabilities,
    beforeTurn: async (provider, id, model) => {
      if (updaterRef?.applying()) throw new TemporaryChatError('shutting_down')
      const generation = netGeneration()
      const profile = JSON.stringify([config.network[provider], effectiveNetworkGuard(config, provider, model)])
      let check: NetCheck
      try {
        check = await (netCheck ? netCheck(provider, model) : checkNetworkForModel(provider, config, model, { fresh: true }))
      } catch { throw new TemporaryChatError('blocked_network') }
      if (updaterRef?.applying()) throw new TemporaryChatError('shutting_down')
      if (!check.ok || netGeneration() !== generation || profile !== JSON.stringify([config.network[provider], effectiveNetworkGuard(config, provider, model)])) throw new TemporaryChatError('blocked_network')
      // Check the route actually pinned to the live CLI, not a newly selected route.
      const signature = JSON.stringify([check.path, check.proxy, check.loc, generation])
      const previous = temporaryRoutes.get(id)
      if (previous && previous.signature !== signature) throw new TemporaryChatError('blocked_network')
      temporary.read({ epoch: temporary.epoch, id }) // Reject a late check after End/delete.
      temporaryRoutes.set(id, { signature, env: provider === 'claude' ? claudeNetworkEnv(check) : {} })
    },
  })
  // Ход идёт по статусу ИЛИ заводится прямо сейчас (resume/send — статуса `working` ещё нет). Один счёт на «Обновить»
  // в окне (checker ждёт, пока он не 0) и на `pult update` из CLI (`daemon.status.turns`).
  const runningTurns = (): number =>
    new Set([...manager.list().filter((r) => RUNNING_TURN.has(r.lastStatus)).map((r) => r.name), ...manager.startingTurns()]).size + temporary.runningCount()
  // M8c: канал обновлений. В тестовом демоне расписание — только по шву (`opts.updates`) или в сквозном
  // прогоне с PULT_TEST_UPDATE_DIR (первая проверка — через PULT_TEST_UPDATE_FIRST_MS): иначе каждый тест
  // заводил бы таймер, который через минуту честно сообщал бы «сеть в тестах не трогается».
  const testFirst = Number(process.env['PULT_TEST_UPDATE_FIRST_MS'])
  const updater: UpdateChecker = createUpdateChecker({
    paths, config, logger,
    current: VERSION,
    runningTurns,
    onApplyEnd: ({ ok }) => {
      manager.resumeQueues()
      // 0.3.16: `pult update` вышел, а демон жив — рестарта не было (провал или ставить оказалось нечего). Журнал
      // больше не нужен; удача без рестарта — окно доводится здесь же.
      if (readApplyJournal(paths)) {
        dropApplyJournal(paths)
        if (ok) void appUpdaterRef?.applyAll({}).catch((e: unknown) => { logger.warn('окно после обновления не обновилось', { error: (e as Error).message }) })
      }
    },
    // Какие окна были открыты при нажатии: новый демон дождётся, пока они переподключатся, прежде чем трогать окно.
    onLaunch: (to) => { writeApplyJournal(paths, { from: VERSION, to, at: new Date().toISOString(), windows: shellHellos().map((h) => h.execPath).filter((e): e is string => e !== null) }) },
    blocked: () => (appUpdaterRef?.busy() ? 'идёт обновление окна — пакет обновится после него' : null),
    // 0.3.16: окно готовится заранее вместе с пакетом (ссылка заполняется ниже, до первой проверки).
    app: {
      wanted: (v) => appUpdaterRef?.wanted(v) ?? false,
      ready: (v) => appUpdaterRef?.readyFor(v) ?? false,
      stage: async (m, onProgress) => (await appUpdaterRef?.stage(m, onProgress)) ?? false,
    },
    ...(opts.testMode && !opts.updates
      ? { schedule: !!process.env['PULT_TEST_UPDATE_DIR'], ...(Number.isFinite(testFirst) && testFirst >= 0 ? { firstDelayMs: testFirst } : {}) }
      : {}),
    // Тестовый демон готовит в фоне только со швом подготовки или в сквозном прогоне с «релизом» из папки.
    ...(opts.testMode && !opts.updates?.spawnStage && !process.env['PULT_TEST_UPDATE_DIR'] ? { stage: false } : {}),
    ...(opts.updates ?? {}),
  })
  updaterRef = updater
  const liveChannel: LiveChannel = createLiveChannel({ phase: (name) => manager.phase(name), names: () => manager.phaseNames() })
  liveRef = liveChannel
  // 0.3.4: окно обновляется само — демон качает, проверяет и меняет Pult.app, сессии не трогаются.
  const appUpdater: AppUpdater = createAppUpdater({
    paths, config, logger,
    testMode: opts.testMode === true,
    ...(opts.updates?.keys ? { keys: opts.updates.keys } : {}),
    tools: { ...(opts.updates?.http ? { http: opts.updates.http } : {}), ...(opts.appUpdate?.tools ?? {}) },
    latestApp: () => updater.status().latest?.app?.version ?? null,
    packageBusy: () => {
      const a = updater.status().apply
      if (a.state === 'applying') return `идёт обновление пакета до ${a.to} — окно обновится после него`
      if (a.state === 'waiting') return `обновление пакета до ${a.to} ждёт конца ходов — окно обновится после него`
      return null
    },
    ...(opts.appUpdate?.quitWaitMs !== undefined ? { quitWaitMs: opts.appUpdate.quitWaitMs } : {}),
    ...(opts.appUpdate?.helloWaitMs !== undefined ? { helloWaitMs: opts.appUpdate.helloWaitMs } : {}),
    ...(opts.appUpdate?.killWaitMs !== undefined ? { killWaitMs: opts.appUpdate.killWaitMs } : {}),
    ...(opts.appUpdate?.pollMs !== undefined ? { pollMs: opts.appUpdate.pollMs } : {}),
    ...(opts.appUpdate?.stopWaitMs !== undefined ? { stopWaitMs: opts.appUpdate.stopWaitMs } : {}),
    shells: shellHellos,
    packageVersion: VERSION,
    packageStaging: () => updater.staging(),
  })
  appUpdaterRef = appUpdater
  /** Окна (hello оболочек), подключённые сейчас. */
  function shellHellos(): ShellHello[] {
    return [...connections.values()].filter((c) => c.authed && c.client === 'shell' && c.app).map((c) => c.app as ShellHello)
  }
  /** Дождаться hello окон с этими путями (не дольше `ms`); вернуть те, что так и не подключились. */
  const waitShells = async (want: readonly string[], ms: number): Promise<string[]> => {
    const deadline = Date.now() + ms
    for (;;) {
      const have = new Set(shellHellos().map((h) => h.execPath))
      const missing = want.filter((e) => !have.has(e))
      if (!missing.length || Date.now() >= deadline || stopping) return missing
      await new Promise((r) => { setTimeout(r, 200) })
    }
  }
  /** 0.3.16: новый демон доводит «Перезапустить и обновить» по журналу — окно показывает «Перезапускаю…». */
  let continuing: { to: string } | null = null
  /** Статус канала вместе с окном: одним объектом в `update.*` и `daemon.status.update`. */
  const updateStatus = (u: UpdateStatus = updater.status(), conn?: Connection): UpdateStatus => {
    const app = appUpdater.status()
    const here = hereOf(conn, app.path)
    const stale = conn?.client === 'shell' && conn.app ? appUpdater.isStale(conn.app) : null
    return { ...u, continuing, app: { ...app, here, hereFrom: here === false && conn?.app?.execPath ? bundleOf(conn.app.execPath) : null, stale } }
  }
  /**
   * 0.3.16: старт после «Перезапустить и обновить». Журнал есть и версия сменилась — дождаться итога пробы
   * `pult update` (провал — нас откатят, окно не трогаем) и довести окно: замена бандла или перезапуск окна со старым
   * интерфейсом. Журнал удаляется до работы с окном: у замены свой журнал (apps/swap.json), повтор по кругу не нужен.
   */
  const continueApply = async (): Promise<void> => {
    const j = readApplyJournal(paths)
    if (!j) return
    if (!journalApplies(j, VERSION)) {
      dropApplyJournal(paths)
      logger.info('журнал обновления не к этому демону — убран', { from: j.from, to: j.to, version: VERSION })
      return
    }
    continuing = { to: VERSION }
    try {
      const ok = await waitPackageProbe(paths, VERSION, { stopped: () => stopping })
      dropApplyJournal(paths)
      if (!ok || stopping) { logger.warn('проба нового пакета не подтвердилась — окно не трогаю', { version: VERSION }); return }
      // Окна переподключаются к новому демону со своей паузой (до 5 с): без их hello не видно ни окна с прежним
      // интерфейсом (перезапуск), ни другого окна, которое помешало бы замене. Ждём тех, что были открыты при нажатии.
      const missing = await waitShells(j.windows, APPLY_SHELLS_WAIT_MS)
      if (missing.length) logger.warn('не все окна переподключились к новому демону', { missing })
      const r = await appUpdater.applyAll({ expect: VERSION, waitLockMs: 60_000, record: true, others: missing })
      logger.info('обновление окна после пакета', { started: r !== null, from: j.from, version: VERSION })
    } catch (e) {
      logger.warn('окно после обновления пакета не обновилось', { error: (e as Error).message })
    } finally {
      continuing = null
    }
  }
  void continueApply()
  /** Спрашивающее окно — из поставленного бандла? Только для оболочки с путём. */
  const hereOf = (conn: Connection | undefined, app: string | null): boolean | null =>
    conn?.client === 'shell' && conn.app?.execPath && app ? insideApp(conn.app.execPath, app) : null
  // Каждое событие журнала — повод проверить, не кончился ли последний ход, которого ждёт «Обновить».
  bus.on(() => { updater.poke() })

  const childEnv = buildChildEnv(process.env)
  // Служебные запросы Codex (`model/list`, `thread/list|read|fork`) поднимают свой `codex app-server`
  // и идут тем же стражем сети, что и ходы: `model/list` ходит в сеть, а прямой путь из страны под
  // запретом закрыт для него так же, как для реплики (инвариант 2).
  const codexEnv = async (): Promise<Record<string, string>> => {
    const check = await (netCheck ?? ((p: 'codex') => checkNetworkForModel(p, config)))('codex')
    if (!check.ok) throw new ManagerError('provider_unavailable', `страж сети не пускает Codex: ${check.reason}${check.loc ? ` (выход ${check.loc})` : ''}`)
    return buildChildEnv(process.env, { network: codexNetworkEnv(check), extra: {} })
  }
  // M8f: живой список моделей Codex для проверки смены модели — тот же `model/list`, что у «+ Сессия», с кэшем:
  // каждая проверка иначе поднимала бы свой app-server. Нет списка (офлайн, страж, тест без фальшивого codex) —
  // `null`, и смена проверяется только по форме имени.
  let codexModelCache: { at: number; list: ModelChoice[] } | null = null
  const toChoices = (models: readonly ProviderModel[]): ModelChoice[] =>
    models.map((m) => ({ id: m.id, label: m.label, efforts: m.efforts, defaultEffort: m.defaultEffort, isDefault: m.isDefault }))
  const codexChoices = async (): Promise<ModelChoice[] | null> => {
    if (opts.codexModels) { const m = await opts.codexModels(); return m ? toChoices(m) : null }
    if (codexModelCache && Date.now() - codexModelCache.at < CODEX_MODELS_TTL_MS) return codexModelCache.list
    // Тестовый демон в сеть не ходит: список — только от фальшивого codex и только при подменённом страже.
    if (opts.testMode && (!netCheck || (!opts.codexBin && !process.env['PULT_CODEX_BIN']))) return null
    try {
      const list = toChoices(await fetchCodexModels(codexBin, paths.home, await codexEnv()))
      if (!list.length) return null
      codexModelCache = { at: Date.now(), list }
      return list
    } catch (e) {
      logger.warn('список моделей Codex недоступен — смена модели проверяется только по форме имени', { error: (e as Error).message })
      return null
    }
  }
  // M8f: последний выбор «+ Сессия» окна — свой маленький файл (0600), не config.json: он меняется на каждом заведении.
  const readLastUsed = (): LastUsed => {
    try { return parseLastUsed(JSON.parse(readFileSync(paths.newSessionLast, 'utf8'))) } catch { return {} }
  }
  // `updates` — только флаг автопроверки: адрес канала окну не нужен и окном не пишется.
  // `network` — только правило стража и последние известные выходы (из кэша проверок, без новой пробы): прокси,
  // профили и noProxy окну не отдаются.
  const checkDisk = createDiskMonitor(paths.home, logger, { thresholdBytes: () => config.disk.thresholdGb * GB })
  const settingsReply = (): Record<string, unknown> => ({
    language: config.language,
    disk: { settings: { ...config.disk }, status: checkDisk() },
    attachments: { ...config.attachments },
    newSession: config.newSession, lastUsed: readLastUsed(), updates: { check: config.updates.check },
    network: { guard: { mode: config.guard.mode, countries: [...config.guard.countries] }, modelGuards: config.modelGuards, ...(config.modelGuardsClosed ? { modelGuardsClosed: true } : {}), exits: lastNetExits() },
    codexRules: rules.list(),
    // Шаг A: согласие на полный доступ и действующий `defaultMode` Claude владельца (уровень «Как в настройках Claude»).
    // Ревью PR #39, m3: папка формы ещё не выбрана — только файлы владельца (свой и управляемые), без «проекта» PULT_HOME.
    access: { consent: consentView(consent.read()), providers: [...CONSENT_PROVIDERS], claudeDefaultMode: claudeDefaultMode([claudeUserSettings, ...claudeManaged()]) ?? 'default' },
  })
  const projects = createProjectStore(join(paths.home, 'projects.json'))
  // Быстрый старт, шаг B: память папок, черновики новых чатов и журнал стартов (design/2026-11-02-quick-start §3.2–§3.3,
  // §3.9). Журнал чистится от записей старше 7 дней при старте демона.
  const folders = createFolderStore(paths.folders)
  const drafts = createDraftStore(paths.drafts)
  const startJournal = createStartJournal(paths.startJournal)
  // Чистка — при старте и раз в час (ревью m6): долгоживущий демон не копит журнал.
  const pruneStarts = (): void => { try { startJournal.prune() } catch (e) { logger.warn('журнал стартов не почищен', { error: (e as Error).message }) } }
  pruneStarts()
  const pruneTimer = setInterval(pruneStarts, 60 * 60 * 1000)
  pruneTimer.unref?.()
  /** Старты в пути по `requestId`: повтор, пришедший раньше ответа, ждёт тот же старт, а не заводит второй. */
  const startsInFlight = new Map<string, Promise<unknown>>()
  // `PULT_TEST_PROVIDERS=run` (только вместе с PULT_TEST=1): проверка входа идёт по-настоящему — в фальшивые CLI
  // из PULT_CLAUDE_BIN / PULT_CODEX_BIN. Нужна кадрам README (shell/test/readme): шапка «готов», а не «ошибка».
  const catalog = createProviderCatalog({ bins: { claude: claudeBin, codex: codexBin, zcode: zcodeBin }, cwd: paths.home, env: childEnv, codexEnv,
    testMode: opts.testMode && process.env['PULT_TEST_PROVIDERS'] !== 'run' })
  const external = createExternalSessions({
    claudeRoot: opts.testMode ? join(paths.home, 'claude-projects') : join(homedir(), '.claude', 'projects'),
    codexRequest: async (method, params) => {
      if (opts.testMode && !opts.codexBin && !process.env['PULT_CODEX_BIN']) throw new ManagerError('provider_unavailable', 'Codex CLI отключён в тестовом режиме')
      return codexMetadataRequest(codexBin, paths.home, await codexEnv(), method, params)
    },
  })

  // Бинарь node при старте: `daemon.status.node.alive` сверяет с ним inode (env/nodeBin.ts).
  const nodeAtStart = fileId(process.execPath)
  const status = (): DaemonStatus => ({
    version: VERSION,
    protocol: PROTOCOL_VERSION,
    pid: process.pid,
    startedAt,
    uptimeMs: Date.now() - startedAtMs,
    home: paths.home,
    sock: paths.sock,
    clients: connections.size,
    subscriptions: [...connections.values()].reduce((n, c) => n + c.subs.count(), 0),
    lastEventId: store.lastId,
    mode: process.env['PULT_SERVICE'] === '1' ? 'service' : 'on-demand',
    providerInstallations: {
      claude: { initialized: true, installation: claudeInstallation },
      codex: { initialized: true, installation: codexInstallation },
    },
    // Остановлен ли провайдер целиком (`provider.blocked`). Окну (Ф2) нужен ответ «сейчас», а не
    // догадка по журналу: `provider.reset` события не пишет, и старое `provider.blocked` в
    // истории иначе рисовало бы красную плашку до конца жизни окна.
    providers: {
      claude: providerState(claude),
      codex: providerState(codex),
      zcode: providerState(zcode),
    },
    node: daemonNodeInfo(paths.runtime, process.execPath, process.version, nodeAtStart),
    // Правила уведомлений окна (О2): порог длительности хода и звук. Сама команда `notifyCommand` наружу не уходит.
    notify: { ...config.notify },
    browser: browserStatus(),
    update: updateStatus(),
    turns: runningTurns(),
  })
  function browserStatus(): NonNullable<DaemonStatus['browser']> {
    const st = installer.state()
    return {
      state: st.state,
      version: PLAYWRIGHT_MCP_VERSION,
      ...(st.state === 'failed' ? { error: st.error.slice(0, 500) } : {}),
      sessions: manager.list().filter((r) => r.browser).length,
      chrome: chromeOf(),
    }
  }
  function providerState(a: ProviderAdapter): { blocked: boolean; reason?: string } {
    const b = a.blocked()
    return b.blocked ? { blocked: true, ...(b.reason ? { reason: b.reason } : {}) } : { blocked: false }
  }

  /**
   * Один доктор за раз на каждый вид (с сетью и без): второй `doctor.run`, пришедший, пока идёт
   * первый, получает ТОТ ЖЕ отчёт. Окно зовёт доктора при каждом открытии и переподключении — у
   * владельца 30.09.2026 два прогона легли друг за другом, и каждый запускал свой десяток процессов
   * (семь `--version`, два входа, схема codex, curl на каждого провайдера).
   */
  // «Проверить сеть» из окна и `doctor.run {net: true}` не чаще раза в 15 с: проверка каждого провайдера — проба по его
  // пути. Свежее — прежний ответ (`cached: true`). Смена правила стража (поколение) делает прежний ответ негодным.
  const DOCTOR_NET_MIN_MS = 15_000
  const doctorNetLast = new Map<ProviderName, { at: number; gen: number; check: NetCheck }>()
  const doctorNet = async (provider: ProviderName): Promise<NetCheck> => {
    const hit = doctorNetLast.get(provider)
    if (hit && hit.gen === netGeneration() && Date.now() - hit.at < DOCTOR_NET_MIN_MS) return { ...hit.check, cached: true }
    const gen = netGeneration()
    const check = await (netCheck ? netCheck(provider) : checkNetworkForModel(provider, config, undefined, { fresh: true }))
    doctorNetLast.set(provider, { at: Date.now(), gen, check })
    return check
  }
  const doctorRuns = new Map<string, Promise<DoctorReport>>()
  const doctorOnce = (skipNet: boolean): Promise<DoctorReport> => {
    const key = `${skipNet}:${getLanguage()}`
    const running = doctorRuns.get(key)
    if (running) return running
    const run = runDoctor({
      paths,
      config,
      skipNet,
      daemonStatus: async () => status(),
      // В тестовом демоне швы службы включаются всегда: без PULT_SERVICE_DIR и фальшивых
      // бинарей служба «не установлена», и ни настоящий каталог служб, ни launchctl не трогаются.
      // В ПОТОКЕ, а не на событийном цикле: spawnSync launchctl/systemctl (до 20 с на вызов)
      // здесь морозил весь демон для всех клиентов, пока менеджер служб думал.
      serviceItems: () => serviceDoctorItemsAsync(paths, opts.testMode ? { ...process.env, PULT_TEST: '1' } : process.env),
      versionItems: (st) => versionDoctorItems(paths, st),
      mcpItems: async () => {
        const b = browserStatus()
        return [
          ...browserDoctorItems({ paths, state: installer.state(), wanted: b.sessions, chrome: b.chrome }),
          ...(await mcpDoctorItems(claudeUserFile, config.mcp.servers)),
          ...bypassDoctorItems(claudeDefaultMode(claudeSettings(paths.home)), b.sessions),
        ]
      },
      // Тестовый демон, как и `pult doctor` при PULT_TEST=1, агентские CLI не запускает.
      ...(opts.testMode ? { locate: testLocate, pathEntries: (process.env['PATH'] ?? '').split(':').filter(Boolean) } : {}),
      // …и в сеть не ходит, если страж подменён (PULT_TEST_NET или инъекция теста): иначе
      // `doctor.run {net: true}` из окна дёргал настоящий curl посреди герметичного e2e.
      net: doctorNet,
      // 0.3.7: сеть в песочнице Codex; тестовый демон читает файл в PULT_HOME, а не config.toml машины.
      codexConfig: opts.testMode ? join(paths.home, 'codex-config.toml') : codexConfigPath(),
      ...(opts.doctor ?? {}),
    }).finally(() => { doctorRuns.delete(key) })
    doctorRuns.set(key, run)
    return run
  }

  const server = net.createServer()

  /**
   * ЕДИНСТВЕННАЯ дверь наружу для обычных ответов. Клиент, который шлёт запросы и не читает
   * ответы, иначе копит их в памяти демона без всякого предела — подписки лимит знали, а
   * ответы `daemon.status` и `events.tail` его обходили.
   */
  const writeFrame = (conn: Connection, payload: unknown): boolean => {
    if (conn.socket.destroyed) return false
    if (conn.socket.writableLength > backlogLimit) {
      logger.warn('клиент не читает ответы — отсоединяем', {
        conn: conn.id, client: conn.client, backlog: conn.socket.writableLength,
      })
      try { conn.socket.destroy() } catch { /* уже мёртв */ }
      return false
    }
    conn.socket.write(encodeLine(payload))
    return true
  }

  const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined)
  /** `browser` в параметрах: нет / false — без браузера, true — без окна, `{headed?: boolean}`; прочее — отказ. */
  const browserParam = (v: unknown, method: string): SessionBrowser | null => {
    if (v === undefined || v === false || v === null) return null
    if (v === true) return {}
    const o = v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null
    if (!o || (o['headed'] !== undefined && typeof o['headed'] !== 'boolean')) {
      throw new ManagerError(ERROR_CODES.invalidParams, `${method}: browser — true или {headed: true|false}`)
    }
    return o['headed'] === true ? { headed: true } : {}
  }
  const int = (v: unknown, dflt: number): number => (typeof v === 'number' && Number.isFinite(v) ? v : dflt)

  // --- `agent.start`: проверка, заведение, память папки (шаг B) -------------------------------------------------
  type StartChecks = { kind: 'claude' | 'codex' | 'zcode'; approval: ApprovalMode; grant: 'cli-once' | undefined; browser: SessionBrowser | null; worktree: boolean; full: boolean }
  /** Всё, что может отказать ДО заведения чего-либо: режим, полный доступ (согласие), браузер. */
  const validateStart = (conn: Pick<Connection, 'client'>, p: Record<string, unknown>): StartChecks => {
    const kind = p['kind'] === 'codex' ? 'codex' : p['kind'] === 'zcode' ? 'zcode' : 'claude'
    if (p['serviceTier'] !== undefined && (kind !== 'codex' || !isServiceTier(p['serviceTier']))) throw new ManagerError(ERROR_CODES.invalidParams, 'agent.start: serviceTier — default или fast, только для Codex')
    if (p['scope'] !== undefined && p['scope'] !== 'general' && p['scope'] !== 'project') throw new ManagerError(ERROR_CODES.invalidParams, 'agent.start: scope — project | general')
    if (p['scope'] === 'general' && (p['cwd'] || p['worktree'] || p['base'] || p['folder'])) throw new ManagerError(ERROR_CODES.invalidParams, 'agent.start: разговор без проекта не принимает папку или worktree')
    // M8d: как подтверждать действия. Нет поля — `ask`; незнакомое значение — отказ, а не тихий `ask`:
    // человек, попросивший `full`, но опечатавшийся, иначе получил бы не то, что думает.
    if (p['approval'] !== undefined && !isApprovalMode(p['approval'])) {
      throw new ManagerError(ERROR_CODES.invalidParams, `agent.start: approval — ${APPROVAL_LIST}`)
    }
    if (p['grant'] !== undefined && p['grant'] !== 'cli-once') throw new ManagerError(ERROR_CODES.invalidParams, 'agent.start: grant — только cli-once')
    if (p['worktree'] !== undefined && p['worktree'] !== true && typeof p['worktree'] !== 'string') throw new ManagerError(ERROR_CODES.invalidParams, 'agent.start: worktree — имя ветки или true (ветка pult/<имя>)')
    refuseShellGrant(conn.client, p, 'agent.start')
    const approval = (p['approval'] ?? 'ask') as ApprovalMode
    if (!approvalFits(kind, approval)) throw new ManagerError(ERROR_CODES.invalidParams, 'agent.start: режим «как в настройках Claude» (inherit) есть только у Claude')
    // Ревью M8d: «полный доступ» — только с явным подтверждением (`confirm: true`; CLI — по `--yes`). Шаг A: и с
    // разрешением — согласием окна (`consent.json`, сверка `consentRev`) или разовым `grant: cli-once` из CLI.
    // `inherit` при `defaultMode: bypassPermissions` у владельца — тоже полный доступ. Отказ ДО заведения чего-либо.
    const full = isFullLevel(kind, approval, approval === 'inherit' ? inheritModeOf(kind, String(p['cwd'] || paths.home), str(p['settingSources'])) : null)
    // Черновик из ссылки полный доступ сам не включает (B3, ревью Codex 1): только явный выбор в этом черновике. В том
    // числе «как в настройках Claude», когда настройки ПАПКИ дают bypassPermissions.
    if (full && p['origin'] === 'link' && p['approvalOrigin'] !== 'explicit') {
      throw new ManagerError('link_full_refused', 'agent.start: черновик из ссылки не включает полный доступ сам — выбери его в этом черновике явно')
    }
    const grant = full ? checkFull('agent.start', kind, p, approval) : undefined
    const browser = browserParam(p['browser'], 'agent.start')
    if (browser) refuseBypass(kind, String(p['cwd'] ?? ''), approval)
    return { kind, approval, grant, browser, worktree: p['worktree'] === true || str(p['worktree']) !== undefined, full }
  }
  const doStart = async (conn: Pick<Connection, 'client'>, p: Record<string, unknown>, name: string, v: StartChecks, requestId?: string, verify?: () => void): Promise<SessionRecord & { browserDownloads?: string }> => {
    // `worktree: true` — ветку называет демон: `pult/<имя>` (имя выделено им же).
    const branch = p['worktree'] === true ? `pult/${name}` : str(p['worktree'])
    const rec = publicRecord(await manager.start({
      name,
      ...(str(p['title']) !== undefined ? { title: str(p['title']) as string } : {}),
      kind: v.kind,
      ...(p['scope'] === 'general' ? { scope: 'general' as const } : {}),
      cwd: String(p['cwd'] ?? ''),
      ...(str(p['model']) !== undefined ? { model: str(p['model']) as string } : {}),
      ...(str(p['effort']) !== undefined ? { effort: str(p['effort']) as string } : {}),
      ...(isServiceTier(p['serviceTier']) ? { serviceTier: p['serviceTier'] } : {}),
      ...(p['mode'] === 'warm' ? { mode: 'warm' as const } : {}),
      ...(str(p['settingSources']) !== undefined ? { settingSources: str(p['settingSources']) as string } : {}),
      ...(branch !== undefined ? { worktree: branch } : {}),
      ...(str(p['base']) !== undefined ? { base: str(p['base']) as string } : {}),
      ...(v.browser ? { browser: v.browser } : {}),
      ...(v.approval !== 'ask' ? { approval: v.approval } : {}),
      ...(v.grant ? { grant: v.grant } : {}),
      ...(requestId ? { startRequest: requestId } : {}),
      beforeSpawn: (sessionCwd: string) => { recheckAtSpawn(p, v, sessionCwd); verify?.() },
    }))
    if (v.browser) browserOn(rec.name)
    // M8f: последний выбор «+ Сессия» — только с окна (клиент `shell`): CLI и скрипты его не трогают.
    // Папка — если форма не была открыта уже с папкой (`rememberCwd: false`). `full` не запоминается.
    if (conn.client === 'shell' && rec.scope !== 'general') {
      try {
        const next = nextLastUsed(readLastUsed(), {
          kind: v.kind,
          ...(rec.model ? { model: rec.model } : {}),
          ...(rec.effort ? { effort: rec.effort } : {}),
          approval: v.approval,
          mode: rec.mode,
          browser: !!v.browser,
          worktree: v.worktree,
          cwd: String(p['cwd'] ?? ''),
        }, p['rememberCwd'] !== false, new Date().toISOString())
        atomicWrite(paths.newSessionLast, JSON.stringify(next, null, 2) + '\n', 0o600)
      } catch (e) { logger.warn('последний выбор «+ Сессия» не записан', { error: (e as Error).message }) }
    }
    return withBrowser(rec)
  }
  /**
   * После реального старта: папка — в историю (последняя папка, «Где работаем?»), доступ — в память папки, если окно
   * просит (`rememberAccess: true` — уровень выбран явно и не «Только этот чат», src/sessions/resolve.ts). Полный
   * доступ из черновика по ссылке не запоминается никогда: «Включить для этого чата» — разрешение одного чата (B3).
   * CLI в память не пишет. Сбой записи памяти старт не роняет — чат уже заведён.
   */
  const afterStart = (conn: Pick<Connection, 'client'>, p: Record<string, unknown>, rec: SessionRecord, v: StartChecks): void => {
    if (conn.client !== 'shell' || rec.scope === 'general') return
    const folder = String(p['cwd'] ?? '')
    try {
      folders.use(folder)
      const full = isFullLevel(v.kind, v.approval, v.approval === 'inherit' ? inheritFor(rec) : null)
      if (p['rememberAccess'] === true && !(p['origin'] === 'link' && full)) folders.remember(folder, v.approval)
    } catch (e) { logger.warn('память папки не записана', { folder, error: (e as Error).message }) }
  }
  /** Свободное имя для папки: не занято сессией, не заводится и не выделено другому старту в журнале. */
  const allocName = (cwd: string): string => {
    const taken = new Set([...manager.list().map((r) => r.name), ...startJournal.reservedNames()])
    return suggestName(cwd, taken)
  }
  /** Реплика сессии дошла до журнала после события `from` (`message.user` пишется до спавна процесса). */
  const promptDelivered = (name: string, from: number): boolean => {
    try {
      const r = manager.read(name, from, 'json')
      return (r.events ?? []).some((e) => e.kind === 'message.user')
    } catch { return false }
  }
  const hashOf = (text: string): string => createHash('sha256').update(text).digest('hex')
  /**
   * Перед самым запуском адаптера (Codex recheck 1, 2): папка всё та же (идентичность из `agent.preflight`), а «как в
   * настройках Claude» в НАСТОЯЩЕЙ папке сессии (у worktree — в нём, без `settings.local.json` исходной папки) не
   * стал полным доступом, которого при проверке не было. Стал — отказ: уровень выбирают явно, ссылка его не включает.
   */
  const recheckAtSpawn = (p: Record<string, unknown>, v: StartChecks, sessionCwd: string): void => {
    checkFolderRef(p)
    if (v.approval !== 'inherit' || v.full) return
    if (isFullLevel(v.kind, 'inherit', inheritModeOf(v.kind, sessionCwd, str(p['settingSources'])))) {
      throw new ManagerError('access_changed', `в папке сессии ${sessionCwd} настройки Claude дают bypassPermissions — «как в настройках Claude» там полный доступ; выбери уровень явно`)
    }
  }
  /** Отпечаток настроек старта: повтор того же `requestId` с другой папкой, моделью или доступом — не тот же старт (ревью M3). */
  const startShape = (p: Record<string, unknown>): string => hashOf(JSON.stringify([
    p['kind'] ?? 'claude', String(p['cwd'] ?? ''), p['model'] ?? null, p['effort'] ?? null, p['approval'] ?? 'ask', p['worktree'] ?? null,
    p['browser'] ?? null, p['mode'] ?? null,
    // Keep pre-upgrade request hashes for ordinary project/default starts.
    ...(p['scope'] === 'general' ? [{ scope: 'general' }] : []),
    ...(p['serviceTier'] === 'fast' ? [{ serviceTier: 'fast' }] : []),
  ]))
  /** Папка не та, что видело окно (ревью Codex 2): заменили или перенаправили симлинк после снимка черновика. */
  const checkFolderRef = (p: Record<string, unknown>): void => {
    const f = p['folder']
    if (f === undefined) return
    const o = f !== null && typeof f === 'object' && !Array.isArray(f) ? f as Record<string, unknown> : null
    if (!o || typeof o['key'] !== 'string' || typeof o['dev'] !== 'string' || typeof o['ino'] !== 'string') {
      throw new ManagerError(ERROR_CODES.invalidParams, 'agent.start: folder — {key, dev, ino} из agent.preflight')
    }
    const id = folderIdentity(String(p['cwd'] ?? ''))
    if (!id || id.key !== o['key'] || id.dev !== o['dev'] || id.ino !== o['ino']) {
      throw new ManagerError('folder_changed', 'папка изменилась с тех пор, как окно её проверило (заменили или перенаправили ссылку) — проверь доступ и отправь снова')
    }
  }
  const startWithRequest = async (conn: Pick<Connection, 'client'>, p: Record<string, unknown>, requestId: string, verify?: () => void): Promise<Record<string, unknown>> => {
    const prompt = typeof p['prompt'] === 'string' && p['prompt'].trim() ? p['prompt'] : Array.isArray(p['attachments']) && p['attachments'].length ? (typeof p['prompt'] === 'string' ? p['prompt'] : '') : undefined
    let entry = startJournal.get(requestId)
    const put = (e: Omit<StartEntry, 'updatedAt'>): StartEntry => { const x = { ...e, updatedAt: '' }; startJournal.put(x); return x }
    // Сессия — по `startRequest` в её записи, а не по имени (ревью Codex 6, 7): имя могли удалить и отдать другой, а
    // запись в реестр могла успеть раньше журнала (демон упал между ними).
    const shape = startShape(p)
    const ours = manager.list().find((r) => r.startRequest === requestId)
    if (ours) {
      // Тот же запрос, но другие папка, модель или доступ — это не повтор (ревью M3): явный конфликт, окно предложит
      // открыть заведённый чат или завести новый.
      if (entry?.shape && entry.shape !== shape) {
        throw new ManagerError('start_changed', `этот черновик уже заведён как чат ${ours.name} с другими настройками — открой его или заведи новый`)
      }
      const at = entry?.at ?? ours.createdAt
      if (!entry || !phaseAtLeast(entry.phase, 'registered')) entry = put({ ...(entry ?? {}), requestId, phase: 'registered', name: ours.name, at, shape })
      return withDraftClaim(p, requestId, () => finishPrompt(requestId, entry as StartEntry, withBrowser(publicRecord(ours)), prompt, put, p['attachments'] as PromptAttachment[] | undefined), true)
    }
    if (entry?.name && phaseAtLeast(entry.phase, 'registered')) {
      throw new ManagerError(ERROR_CODES.notFound, `сессию ${entry.name}, заведённую по этому запросу, уже удалили — отправь черновик заново`)
    }
    // До `registered` ничего не заведено: другие настройки — просто новый старт (бронь имени от старой папки не держим).
    if (entry && entry.shape && entry.shape !== shape && p['reserveOnly'] !== true) { startJournal.remove(requestId); entry = null }
    const v = validateStart(conn, p)
    checkFolderRef(p)
    const at = entry?.at ?? new Date().toISOString()
    let name = entry?.name
    // Имя брони заняла чужая сессия (CLI с явным именем, ревью m5) — новое имя, иначе повтор упирался бы вечно.
    if (name && manager.list().some((r) => r.name === name)) name = undefined
    if (!name) {
      const asked = str(p['name'])
      name = asked ?? allocName(String(p['cwd'] ?? ''))
      put({ requestId, phase: 'name-reserved', name, at, shape })
    }
    if (p['reserveOnly'] === true) return { requestId, name, phase: 'name-reserved' satisfies StartPhase }
    const nm = name
    return withDraftClaim(p, requestId, async () => {
      if (v.worktree) put({ requestId, phase: 'worktree', name: nm, at, shape })
      let rec: SessionRecord & { browserDownloads?: string }
      try {
        rec = await doStart(conn, p, nm, v, requestId, verify)
      } catch (e) {
        // До `registered`: имя остаётся за запросом (повтор возьмёт его же), созданный worktree убрал менеджер.
        put({ requestId, phase: 'name-reserved', name: nm, at, shape, error: { code: e instanceof ManagerError ? e.code : ERROR_CODES.internal, message: (e as Error).message } })
        throw e
      }
      const registered = put({ requestId, phase: 'registered', name: nm, at, shape })
      afterStart(conn, p, rec, v)
      return finishPrompt(requestId, registered, rec, prompt, put, p['attachments'] as PromptAttachment[] | undefined)
    })
  }
  /**
   * Старт держит черновик захваченным (ревью Codex 10, recheck 4): ревизия и владелец сверяются атомарно, пока старт
   * идёт, другое окно черновик не запишет, не заберёт и не удалит. Удаляется черновик, только когда реплика ПРИНЯТА
   * (recheck 7): отказ `say` — черновик с текстом остаётся у демона.
   */
  const withDraftClaim = async (p: Record<string, unknown>, requestId: string, run: () => Promise<Record<string, unknown>>, existing = false): Promise<Record<string, unknown>> => {
    const d = p['draft']
    if (d === undefined) return run()
    const o = d !== null && typeof d === 'object' && !Array.isArray(d) ? d as Record<string, unknown> : null
    if (!o || typeof o['id'] !== 'string' || typeof o['rev'] !== 'number' || typeof o['owner'] !== 'string') {
      throw new ManagerError(ERROR_CODES.invalidParams, 'agent.start: draft — {id, rev, owner}')
    }
    const id = o['id']
    // Повтор старта, чат которого уже заведён (`existing`), а черновика нет — его убрала принятая реплика, ответ окну
    // потерялся (финальное ревью шага B): это идемпотентный повтор — `finishPrompt` ответит `duplicate`, а не
    // `draft_conflict` («черновик удалили в другом окне» и «Оставить копию» вели ко второй отправке).
    let claimed = false
    try {
      if (drafts.get(id) || (o['rev'] > 0 && !existing)) { drafts.beginStart(id, o['rev'] as number, o['owner'], requestId); claimed = true }
    } catch (e) { if (e instanceof DraftError) throw new ManagerError(e.code, e.message); throw e }
    if (!claimed) return run()
    let consumed = false
    try {
      const r = await run()
      consumed = r['promptSent'] === true || (r['promptSent'] === false && !(typeof p['prompt'] === 'string' && (p['prompt'].trim() || (Array.isArray(p['attachments']) && p['attachments'].length))) && !r['promptError'])
      return r
    } finally { drafts.endStart(id, requestId, consumed) }
  }
  /**
   * Первая реплика старта — не больше одного раза (ревью M2/5). `prompt-accepted` и номер журнала пишутся ДО `say`:
   * упал демон посреди — повтор проверит, дошла ли реплика (`message.user` после этого номера). Повтор после отправки
   * отвечает `duplicate` и `promptDiffers`, если текст другой (окно не выбросит правку молча, ревью M3).
   */
  const finishPrompt = async (requestId: string, entry: StartEntry, rec: SessionRecord, prompt: string | undefined,
    put: (e: Omit<StartEntry, 'updatedAt'>) => StartEntry, attachments?: readonly PromptAttachment[]): Promise<Record<string, unknown>> => {
    const base = { ...rec, requestId }
    const legacyHash = prompt !== undefined ? hashOf(attachments?.length ? JSON.stringify([prompt, attachments]) : prompt) : undefined
    // Record a stable wire fingerprint, shared with Rust. Preserve comparison
    // against older Node receipts that used the client's property order.
    const normalized = Array.isArray(attachments) ? attachments.map((item) => item && ({
      path: item.path, name: item.name, bytes: item.bytes, mime: item.mime, kind: item.kind,
    })) : undefined
    const hash = prompt !== undefined && normalized?.length
      ? hashOf(JSON.stringify([prompt, normalized]))
      : legacyHash
    // A Rust intent is durable before dispatch. A missing per-session event
    // after rollback cannot determine whether that native start was accepted.
    const uncertain = unknownPromptError(entry)
    if (uncertain) return { ...base, phase: entry.phase, promptSent: false, promptError: uncertain }
    if (phaseAtLeast(entry.phase, 'prompt-accepted')) {
      const lost = entry.phase === 'prompt-accepted' && entry.promptFrom !== undefined && !promptDelivered(rec.name, entry.promptFrom)
      if (!lost || prompt === undefined) {
        return { ...base, phase: entry.phase, promptSent: !lost, duplicate: true, ...(hash && entry.promptHash && hash !== entry.promptHash && legacyHash !== entry.promptHash ? { promptDiffers: true } : {}) }
      }
      // Демон упал до записи реплики — её не было: отдаём сейчас.
    }
    if (prompt === undefined) return { ...base, phase: entry.phase, promptSent: false }
    const from = store.lastId
    const { error: _old, ...clean } = entry
    put({ ...clean, phase: 'prompt-accepted', promptHash: hash as string, promptFrom: from })
    try {
      await manager.say(rec.name, prompt, { ...(attachments?.length ? { attachments } : {}) })
    } catch (e) {
      // `say` отказал — провайдер реплику не получил, даже если `message.user` уже в ленте (его пишут ДО resume/send,
      // Codex recheck 8): «Повторить» её отдаёт. Проверка `message.user` остаётся только для сбоя демона посреди `say`.
      const error = { code: e instanceof ManagerError ? e.code : ERROR_CODES.internal, message: (e as Error).message }
      put({ ...clean, phase: 'registered', error })
      return { ...base, phase: 'registered', promptSent: false, promptError: error }
    }
    put({ ...clean, phase: 'running', promptHash: hash as string, promptFrom: from })
    return { ...base, phase: 'running', promptSent: true }
  }

  const scheduleClient = { client: 'schedule' }
  const scheduleFolder = (cwd: string): ScheduleFolder => {
    try {
      const path = realpathSync(cwd)
      const st = statSync(path, { bigint: true })
      if (st.isDirectory()) return { path, dev: String(st.dev), ino: String(st.ino) }
    } catch { /* missing or inaccessible */ }
    throw new ManagerError('folder_changed', 'Папка задачи недоступна')
  }
  const scheduleError = (e: unknown): void => {
    logger.error('ошибка расписания', { error: (e as Error).message })
  }
  let schedules: ReturnType<typeof createScheduleService> | undefined
  try {
    schedules = createScheduleService({
      file: join(paths.home, 'schedules.json'),
      authorize(input, p) {
        const folder = scheduleFolder(input.cwd)
        if (coversPultHome(folder.path, paths.home)) {
          throw new ManagerError(ERROR_CODES.invalidParams, 'Выбери папку проекта, которая не содержит данные Пульта')
        }
        const consentRev = p['consentRev']
        if (input.approval === 'full' && !Number.isSafeInteger(consentRev)) {
          throw new ManagerError(ERROR_CODES.consentRequired, 'Подтверди полный доступ для этой задачи')
        }
        validateStart(scheduleClient, { kind: input.provider, cwd: input.cwd, approval: input.approval, confirm: p['confirm'], consentRev })
        return { folder, ...(input.approval === 'full' ? { consentRev: consentRev as number } : {}) }
      },
      async launch(task, requestId) {
        const p = { kind: task.provider, cwd: task.cwd, approval: task.approval, confirm: task.approval === 'full',
          consentRev: task.consentRev, title: task.title, prompt: task.prompt }
        const verify = (): void => {
          if (stopping) throw new ManagerError(ERROR_CODES.internal, 'Демон останавливается')
          const folder = scheduleFolder(task.cwd)
          if (folder.path !== task.folder.path || folder.dev !== task.folder.dev || folder.ino !== task.folder.ino) {
            throw new ManagerError('folder_changed', 'Папка задачи изменилась. Проверь и сохрани задачу заново.')
          }
          validateStart(scheduleClient, p)
        }
        verify()
        const started = await startWithRequest(scheduleClient, p, requestId, verify)
        return { session: String(started['name']), ...(started['promptSent'] !== true
          ? { error: (started['promptError'] as { message?: string } | undefined)?.message ?? 'Задача не отправлена' }
          : {}) }
      },
      sessionFor(id, name) {
        if (name) return manager.record(name)?.startRequest === id ? name : undefined
        return manager.list().find(r => r.startRequest === id)?.name
      },
      onError: scheduleError,
    })
    schedules.recover()
    schedules.tick(false)
  } catch (e) {
    schedules = undefined
    scheduleError(e)
  }

  const requireSchedules = (): NonNullable<typeof schedules> => {
    if (!schedules || stopping) throw new ManagerError(ERROR_CODES.internal, 'Расписание недоступно. Подробности в журнале демона.')
    return schedules
  }

  /**
   * «Где работаем?» (§3.2, кадр 08): недавние папки из чатов Пульта (история `folders.json` и папки сессий) и из
   * истории Claude Code/Codex (первая страница списка, Codex — не дольше 3 с). Только существующие папки, без тех, что
   * покрывают PULT_HOME (там чат без worktree не заведётся).
   */
  const recentFolders = async (limit: number): Promise<Array<{ path: string; at: string; source: 'pult' | 'claude' | 'codex'; access?: ApprovalMode }>> => {
    const out = new Map<string, { path: string; at: string; source: 'pult' | 'claude' | 'codex'; access?: ApprovalMode }>()
    const generalRoot = join(realpathSync(paths.home), 'conversations')
    const add = (path: string, at: string, source: 'pult' | 'claude' | 'codex', access?: ApprovalMode): void => {
      const id = folderIdentity(path)
      if (!id || coversPultHome(id.key, paths.home) || id.key === generalRoot || id.key.startsWith(generalRoot + '/')) return
      const have = out.get(id.key)
      if (have && have.at >= at) { if (access && !have.access) have.access = access; return }
      out.set(id.key, { path: id.key === path ? path : id.display, at, source, ...(access ?? have?.access ? { access: (access ?? have?.access) as ApprovalMode } : {}) })
    }
    for (const f of folders.recent(limit * 2)) add(f.path, f.lastUsedAt, 'pult', f.access)
    for (const r of manager.list()) if (!r.archived && r.scope !== 'general') add(r.worktree?.repo ?? r.cwd, r.lastTurnAt ?? r.createdAt, 'pult')
    const ext = async (provider: 'claude' | 'codex'): Promise<void> => {
      try {
        const page = await Promise.race([
          external.list(provider),
          new Promise<null>((r) => { const t = setTimeout(() => r(null), 3000); t.unref?.() }),
        ])
        for (const x of page?.sessions ?? []) add(x.cwd, x.updatedAt, provider)
      } catch { /* истории этого CLI нет или он недоступен — без неё */ }
    }
    await Promise.all([ext('claude'), ext('codex')])
    return [...out.values()].sort((a, b) => b.at.localeCompare(a.at)).slice(0, limit)
  }

  /**
   * Методы вокруг агентов. Право на `perm.request` (только соединение с ключом вопросов, 0.3.7) проверяется здесь
   * и в начале `dispatch` (ключ вопросов — ничего, кроме `perm.request`).
   */
  const agentMethod = async (conn: Pick<Connection, 'client' | 'id' | 'role' | 'askKey' | 'askSession' | 'closed'>, method: string, p: Record<string, unknown>): Promise<unknown> => {
    switch (method) {
      case 'schedule.list':
        return { schedules: requireSchedules().list() }
      case 'schedule.put':
        requireSchedules().put(p)
        return {}
      case 'schedule.enable':
        requireSchedules().enable(p['id'], p['enabled'])
        return {}
      case 'schedule.remove':
        requireSchedules().remove(p['id'])
        return {}
      case 'schedule.run':
        await requireSchedules().run(p['id'])
        return {}
      case 'providers.check': {
        const r = await catalog.check()
        // Список, который видел человек в «+ Сессия», годится и для проверки смены модели.
        if (r.codex.models.length) codexModelCache = { at: Date.now(), list: toChoices(r.codex.models) }
        return r
      }
      case 'agent.configure': {
        // M8f: модель, усилие, режим подтверждений живой сессии — со следующего хода.
        for (const k of ['model', 'effort'] as const) {
          if (p[k] !== undefined && (typeof p[k] !== 'string' || !p[k])) throw new ManagerError(ERROR_CODES.invalidParams, `agent.configure: ${k} — непустая строка`)
        }
        if (p['approval'] !== undefined && !isApprovalMode(p['approval'])) {
          throw new ManagerError(ERROR_CODES.invalidParams, `agent.configure: approval — ${APPROVAL_LIST}`)
        }
        if (p['serviceTier'] !== undefined && !isServiceTier(p['serviceTier'])) throw new ManagerError(ERROR_CODES.invalidParams, 'agent.configure: serviceTier — default или fast')
        if (p['confirm'] !== undefined && typeof p['confirm'] !== 'boolean') throw new ManagerError(ERROR_CODES.invalidParams, 'agent.configure: confirm — true | false')
        if (p['grant'] !== undefined && p['grant'] !== 'cli-once') throw new ManagerError(ERROR_CODES.invalidParams, 'agent.configure: grant — только cli-once')
        refuseShellGrant(conn.client, p, 'agent.configure')
        if (p['model'] === undefined && p['effort'] === undefined && p['approval'] === undefined && p['serviceTier'] === undefined) {
          throw new ManagerError(ERROR_CODES.invalidParams, 'agent.configure: нечего менять — model, effort или approval')
        }
        // Шаг A: полный доступ (и «как в настройках Claude» при bypass у владельца) — только с подтверждением И
        // разрешением: согласием или разовым `--yes`. Тот же режим, что уже стоит, — не смена, кроме полного уровня без
        // разрешения (ревью PR #39, M3): повторный выбор — это просьба разрешить, и проверка идёт как у смены.
        let grant: 'cli-once' | undefined
        const target = manager.list().find((r) => r.name === String(p['name'] ?? ''))
        if (target && p['approval'] !== undefined && (p['approval'] !== (target.approval ?? 'ask') || blockedNow(target))) {
          const to = p['approval'] as ApprovalMode
          if (!approvalFits(target.provider, to)) throw new ManagerError(ERROR_CODES.invalidParams, 'agent.configure: режим «как в настройках Claude» есть только у Claude')
          const inherit = to !== 'inherit' ? null : to === target.approval ? inheritFor(target) : inheritModeOf(target.provider, target.cwd, target.settingSources)
          if (isFullLevel(target.provider, to, inherit)) {
            grant = checkFull('agent.configure', target.provider, p, to)
          }
        }
        const r = await manager.configure({
          name: String(p['name'] ?? ''),
          ...(isServiceTier(p['serviceTier']) ? { serviceTier: p['serviceTier'] } : {}),
          ...(p['model'] !== undefined ? { model: p['model'] as string } : {}),
          ...(p['effort'] !== undefined ? { effort: p['effort'] as string } : {}),
          ...(p['approval'] !== undefined ? { approval: p['approval'] as ApprovalMode } : {}),
          ...(p['confirm'] === true ? { confirm: true } : {}),
          ...(grant ? { grant } : {}),
        })
        if (r.changes.browser === 'on') browserOn(r.record.name)
        // Шаг B: смена доступа в живом чате окном — в память папки (у worktree — основного репозитория), §3.7.
        if (r.changes.approval && p['rememberAccess'] === true && conn.client === 'shell' && r.record.scope !== 'general') {
          const folder = r.record.worktree?.repo ?? r.record.cwd
          try { folders.remember(folder, r.changes.approval.to ?? 'ask') } catch (e) { logger.warn('память папки не записана', { folder, error: (e as Error).message }) }
        }
        const live = manager.list().find((x) => x.name === r.record.name)
        return { ...withBrowser(publicRecord(r.record)), ...(live ? { access: accessOf(live) } : {}), changes: r.changes, when: r.when }
      }
      case 'settings.get':
        return settingsReply()
      case 'access.grantFull': {
        // Шаг A: согласие на полный доступ — ЕДИНСТВЕННЫЙ писатель `consent.json` (кроме отзыва). Только окно: его
        // зовёт диалог согласия; CLI согласия не пишет (у него разовое `--yes`). `client` — самоназвание, это защита
        // от ошибки, а не от локального процесса (модель угроз, docs/DEV.md).
        if (conn.client !== 'shell') throw new ManagerError(ERROR_CODES.forbidden, 'access.grantFull: согласие даёт только окно Пульта; из терминала — разово: --approval full --yes')
        if (p['confirm'] !== true) throw new ManagerError(ERROR_CODES.invalidParams, 'access.grantFull: нужен confirm: true — человек нажал «Разрешить» в диалоге')
        if (p['version'] !== CONSENT_VERSION) {
          throw new ManagerError(ERROR_CODES.invalidParams, `access.grantFull: текст согласия версии ${String(p['version'])}, а действует ${CONSENT_VERSION} — открой диалог заново`)
        }
        const want = p['providers']
        if (!Array.isArray(want) || want.length !== CONSENT_PROVIDERS.length || !CONSENT_PROVIDERS.every((x) => want.includes(x))) {
          throw new ManagerError(ERROR_CODES.invalidParams, `access.grantFull: providers — ровно ${CONSENT_PROVIDERS.join(', ')}: диалог называет всех`)
        }
        let c
        try { c = consent.grant(CONSENT_PROVIDERS) } catch (e) { throw new ManagerError(ERROR_CODES.internal, `согласие не записано: ${(e as Error).message}`) }
        logger.info('полный доступ разрешён', { rev: c.rev, providers: c.providers, by: `${conn.client}#${conn.id}` })
        return { consent: consentView(c) }
      }
      case 'access.revokeFull': {
        // Отзыв: идущие ходы доживают с красной меткой, следующий ход любой сессии на согласии — в «Спрашивать».
        let c
        try { c = consent.revoke() } catch (e) { throw new ManagerError(ERROR_CODES.internal, `отзыв не записан: ${(e as Error).message}`) }
        logger.info('полный доступ отозван', { rev: c.rev, by: `${conn.client}#${conn.id}` })
        // Ревью PR #39 (блокеры Codex 2, M5): живые процессы с полными правами без дела снимаются сразу (тёплый Claude);
        // занятые доживают ход, а ход, который процесс или сервер Codex начнёт сам, менеджер остановит по его режиму.
        for (const r of manager.list()) ({ claude, codex, zcode })[r.provider].retire?.(r.name)
        return { consent: consentView(c) }
      }
      case 'settings.set': {
        // The owner UI can change guard rules. Provider network profiles, proxy
        // credentials and unrelated config fields stay outside this RPC.
        const keys = Object.keys(p)
        if (!keys.length || keys.some((k) => k !== 'language' && k !== 'newSession' && k !== 'updates' && k !== 'network' && k !== 'codexRules' && k !== 'attachments' && k !== 'disk')) {
          throw new ManagerError(ERROR_CODES.invalidParams, 'settings.set: можно менять только language, newSession, updates.check, network.guard, network.modelGuards, attachments.retentionDays, disk и codexRules.revoke')
        }
        // План 16, № 11: «Отозвать» из «Настроек» — через уже разрешённый оболочке метод (Pult.app не меняется).
        // Только `{revoke: id}` и только отдельным вызовом: отзыв — живая кнопка, а не часть черновика «Сохранить».
        if (p['codexRules'] !== undefined) {
          const r = p['codexRules']
          const rk = r !== null && typeof r === 'object' && !Array.isArray(r) ? Object.keys(r) : null
          if (keys.length !== 1 || !rk || rk.length !== 1 || rk[0] !== 'revoke' || typeof (r as Record<string, unknown>)['revoke'] !== 'string') {
            throw new ManagerError(ERROR_CODES.invalidParams, 'settings.set: codexRules — только {revoke: id}, отдельным вызовом')
          }
          const outcome = await revokeRule((r as Record<string, unknown>)['revoke'], `${conn.client}#${conn.id}`)
          return { ...settingsReply(), codexRulesRevoked: { ...outcome, text: revokeSummary(outcome) } }
        }
        let language: LanguageSetting | undefined
        if (p['language'] !== undefined) {
          if (!isLanguageSetting(p['language'])) throw new ManagerError(ERROR_CODES.invalidParams, 'settings.set: language must be auto, ru or en')
          language = p['language']
        }
        let ns: NewSessionSettings | undefined
        if (p['newSession'] !== undefined) {
          try { ns = parseNewSession(p['newSession'], true).value } catch (e) {
            if (e instanceof ConfigureError) throw new ManagerError(ERROR_CODES.invalidParams, `settings.set: ${e.message}`)
            throw e
          }
        }
        let disk: ReturnType<typeof parseDiskSettings> | undefined
        if (p['disk'] !== undefined) {
          try { disk = parseDiskSettings(p['disk']) } catch (e) { throw new ManagerError(ERROR_CODES.invalidParams, (e as Error).message) }
        }
        let retentionDays: AttachmentRetentionDays | undefined
        if (p['attachments'] !== undefined) {
          const a = p['attachments']
          const keys = a !== null && typeof a === 'object' && !Array.isArray(a) ? Object.keys(a) : []
          const value = keys.length === 1 && keys[0] === 'retentionDays' ? (a as Record<string, unknown>)['retentionDays'] : undefined
          if (!isAttachmentRetentionDays(value)) throw new ManagerError(ERROR_CODES.invalidParams, 'settings.set: attachments — {retentionDays: 7|30|90|null}')
          retentionDays = value
        }
        let check: boolean | undefined
        if (p['updates'] !== undefined) {
          const u = p['updates']
          const uk = u !== null && typeof u === 'object' && !Array.isArray(u) ? Object.keys(u) : null
          if (!uk || uk.length !== 1 || uk[0] !== 'check' || typeof (u as Record<string, unknown>)['check'] !== 'boolean') {
            throw new ManagerError(ERROR_CODES.invalidParams, 'settings.set: updates — только {check: true|false}')
          }
          check = (u as { check: boolean }).check
        }
        let guard: GuardRule | undefined
        let modelGuards: ModelGuards | undefined
        if (p['network'] !== undefined) {
          const n = p['network']
          const nk = n !== null && typeof n === 'object' && !Array.isArray(n) ? Object.keys(n) : []
          if ((!nk.includes('guard') && !nk.includes('modelGuards'))
            || nk.some((k) => !['guard', 'expect', 'modelGuards', 'expectModelGuards'].includes(k))
            || (nk.includes('expect') && !nk.includes('guard'))
            || (nk.includes('expectModelGuards') && !nk.includes('modelGuards'))) {
            throw new ManagerError(ERROR_CODES.invalidParams, 'settings.set: network — guard and/or modelGuards with optional expected values')
          }
          const input = n as Record<string, unknown>
          try {
            if (nk.includes('guard')) guard = parseGuardStrict(input['guard'])
            if (nk.includes('modelGuards')) modelGuards = parseModelGuards(input['modelGuards'])
            if (nk.includes('expect') && !sameGuard(parseGuardShape(input['expect'], 'network.expect'), config.guard)) {
              throw new ManagerError(ERROR_CODES.guardChanged, `settings.set: правило стража изменилось снаружи (сейчас: ${guardLine(config.guard)}) — открой «Настройки» заново`)
            }
            if (nk.includes('expectModelGuards') && !sameModelGuards(parseModelGuards(input['expectModelGuards'], true), config.modelGuards)) {
              throw new ManagerError(ERROR_CODES.guardChanged, 'settings.set: model country rules changed; reopen Settings')
            }
          } catch (e) {
            if (e instanceof GuardError) throw new ManagerError(ERROR_CODES.invalidParams, `settings.set: ${e.message}`)
            throw e
          }
        }
        try {
          if (disk !== undefined) writeDiskSettings(paths.config, disk)
          if (retentionDays !== undefined) writeAttachmentRetention(paths.config, retentionDays)
          if (language !== undefined) writeLanguage(paths.config, language)
          if (ns !== undefined) writeNewSession(paths.config, ns)
          if (check !== undefined) writeUpdatesCheck(paths.config, check)
          if (guard !== undefined || modelGuards !== undefined) writeNetworkGuards(paths.config, guard, modelGuards)
        } catch (e) { throw new ManagerError(ERROR_CODES.internal, (e as Error).message) }
        if (disk !== undefined) config.disk = disk
        if (retentionDays !== undefined) config.attachments.retentionDays = retentionDays
        if (language !== undefined) config.language = language
        if (ns !== undefined) {
          config.newSession = ns
          logger.info('настройки новой сессии записаны', { newSession: ns })
        }
        if (check !== undefined) {
          config.updates.check = check
          updater.setEnabled(check)
        }
        if (guard !== undefined) {
          config.guard = guard
          logger.info('правило стража сети сменено', { guard: guardLine(guard) })
        }
        if (modelGuards !== undefined) {
          config.modelGuards = modelGuards
          config.modelGuardsClosed = false
        }
        if (guard !== undefined || modelGuards !== undefined) clearNetCache()
        return settingsReply()
      }
      case 'project.list':
        return { projects: projects.list() }
      case 'project.add':
      case 'project.remove': {
        // M8d «Убрать из списка» для ЛЮБОГО проекта дерева: `sessions` — сессии этой группы (их считает окно:
        // раскладка по проектам живёт в ui/src/model/projects.ts). Они уходят в архив, закреплённая папка —
        // из списка проектов; группа исчезает сама (архивные в дереве не раскладываются), а новая сессия в этой
        // папке (или реплика в архивную) возвращает её. Отдельного «скрытого» списка нет — скрытость выводится
        // из архива. Файлы на диске не трогаются никогда.
        const names = p['sessions']
        if (method === 'project.remove' && names !== undefined) {
          if (!Array.isArray(names) || !names.every((n) => typeof n === 'string')) {
            throw new ManagerError(ERROR_CODES.invalidParams, 'project.remove: sessions — список имён сессий')
          }
          // Сначала проверка ВСЕХ имён, потом правки: на полпути не остаётся «половина в архиве».
          // Ревью M8d: сессия обязана лежать в этой папке (её корень — исходный репозиторий у worktree, как в окне),
          // и ни одна не должна быть занята — идёт ход, ждёт разрешения или вопроса, стоит очередь реплик:
          // спрятать в архив работающего агента — потерять его из виду посреди дела.
          const root = resolve(String(p['path'] ?? ''))
          const inRoot = (x: string): boolean => x === root || x.startsWith(root.endsWith('/') ? root : `${root}/`)
          const recs = manager.list()
          const busy: string[] = []
          for (const n of names as string[]) {
            const rec = recs.find((r) => r.name === n)
            if (!rec) throw new ManagerError(ERROR_CODES.notFound, `сессии ${n} нет`)
            if (!inRoot(resolve(rec.worktree?.repo ?? rec.cwd))) throw new ManagerError(ERROR_CODES.invalidParams, `сессия ${n} не из папки ${root}`)
            if (['working', 'blocked_permission', 'blocked_question'].includes(rec.lastStatus) || rec.pendingPermissions > 0 || (rec.queue?.length ?? 0) > 0) busy.push(n)
          }
          if (busy.length) throw new ManagerError(ERROR_CODES.invalidParams, `сначала останови: ${busy.join(', ')}`)
        }
        try {
          if (method === 'project.add') return projects.add(String(p['path'] ?? ''))
          const archived: string[] = []
          for (const n of (names ?? []) as string[]) {
            if (manager.list().find((r) => r.name === n)?.archived) continue
            manager.archive(n, true)
            archived.push(n)
          }
          return { removed: projects.remove(String(p['path'] ?? '')), ...(names !== undefined ? { archived } : {}) }
        } catch (e) {
          if (e instanceof ProjectError) throw new ManagerError(e.code === 'not_found' ? ERROR_CODES.notFound : ERROR_CODES.invalidParams, e.message)
          throw e
        }
      }
      case 'sessions.external.list': {
        if (p['provider'] !== 'claude' && p['provider'] !== 'codex') throw new ManagerError('invalid_params', 'Нужен провайдер claude или codex')
        return await external.list(p['provider'], str(p['cursor']))
      }
      case 'sessions.external.read': {
        if (p['provider'] !== 'claude' && p['provider'] !== 'codex') throw new ManagerError('invalid_params', 'Нужен провайдер claude или codex')
        return await external.read(p['provider'], String(p['id'] ?? ''))
      }
      case 'agent.import': {
        if (p['provider'] !== 'claude' && p['provider'] !== 'codex') throw new ManagerError('invalid_params', 'Нужен провайдер claude или codex')
        const source = await external.read(p['provider'], String(p['id'] ?? ''))
        let providerId = source.session.id
        if (source.session.provider === 'codex') {
          const fork = await codexMetadataRequest(codexBin, paths.home, await codexEnv(), 'thread/fork', {
            threadId: providerId, cwd: source.session.cwd, approvalPolicy: 'on-request', sandbox: 'workspace-write', excludeTurns: true,
          })
          const t = fork['thread'] as Record<string, unknown> | undefined
          if (typeof t?.['id'] !== 'string') throw new ManagerError('internal', 'Codex не вернул копию разговора')
          providerId = t['id']
        }
        return publicRecord(await manager.importSession({ name: String(p['name'] ?? ''), kind: source.session.provider, cwd: source.session.cwd,
          title: [...source.session.title].slice(0, 60).join('') }, providerId, source.messages, source.session.provider === 'claude'))
      }
      case 'agent.start': {
        // Шаг B: `requestId` (= uuid черновика окна) делает старт идемпотентным — журнал фаз, имя выделяет демон, первая
        // реплика (`prompt`) уходит в том же вызове и второй раз не шлётся (design/2026-11-02-quick-start §3.3).
        const requestId = p['requestId']
        if (requestId !== undefined && (typeof requestId !== 'string' || !REQUEST_ID_RE.test(requestId))) {
          throw new ManagerError(ERROR_CODES.invalidParams, 'agent.start: requestId — UUID (uuid черновика)')
        }
        if (p['prompt'] !== undefined && typeof p['prompt'] !== 'string') throw new ManagerError(ERROR_CODES.invalidParams, 'agent.start: prompt — строка')
        if (p['attachments'] !== undefined && !Array.isArray(p['attachments'])) throw new ManagerError(ERROR_CODES.invalidParams, 'agent.start: attachments — массив')
        if (p['origin'] !== undefined && p['origin'] !== 'user' && p['origin'] !== 'link') throw new ManagerError(ERROR_CODES.invalidParams, 'agent.start: origin — user | link')
        if (typeof requestId !== 'string') {
          if (p['reserveOnly'] !== undefined) throw new ManagerError(ERROR_CODES.invalidParams, 'agent.start: reserveOnly — только с requestId')
          const v = validateStart(conn, p)
          const rec = await doStart(conn, p, String(p['name'] ?? ''), v)
          afterStart(conn, p, rec, v)
          const prompt = typeof p['prompt'] === 'string' && p['prompt'].trim() ? p['prompt'] : Array.isArray(p['attachments']) && p['attachments'].length ? (typeof p['prompt'] === 'string' ? p['prompt'] : '') : undefined
          if (prompt !== undefined) await manager.say(rec.name, prompt, { ...(p['attachments'] !== undefined ? { attachments: p['attachments'] as PromptAttachment[] } : {}) })
          return rec
        }
        // Повторы с одним `requestId` идут строго по одному (ревью m4): каждый ждёт предыдущего и продолжает по журналу.
        const before = startsInFlight.get(requestId) ?? Promise.resolve()
        const run = before.catch(() => undefined).then(() => startWithRequest(conn, p, requestId))
        startsInFlight.set(requestId, run)
        try { return await run } finally { if (startsInFlight.get(requestId) === run) startsInFlight.delete(requestId) }
      }
      case 'agent.startStatus': {
        // Ответ `agent.start` потерялся: окно спрашивает, до какой фазы дошёл старт (§3.3 п. 4).
        const id = p['requestId']
        if (typeof id !== 'string' || !REQUEST_ID_RE.test(id)) throw new ManagerError(ERROR_CODES.invalidParams, 'agent.startStatus: requestId — UUID')
        const e = startJournal.get(id)
        if (!e) throw new ManagerError(ERROR_CODES.notFound, 'старта с таким requestId не было (или журнал старше 7 дней)')
        return { ...e, ...(startsInFlight.has(id) ? { inFlight: true } : {}) }
      }
      case 'agent.preflight': {
        // До отправки черновика — та же проверка, что сделает `agent.start` (§4, ревью Codex № 21): папки нет, это не
        // папка, она покрывает PULT_HOME (без worktree). И память папки — для резолвера окна.
        const cwd = p['cwd']
        if (typeof cwd !== 'string' || !cwd.startsWith('/') || cwd.includes('\0')) throw new ManagerError(ERROR_CODES.invalidParams, 'agent.preflight: cwd — абсолютный путь')
        let isDir = false
        try { isDir = statSync(cwd).isDirectory() } catch { isDir = false }
        if (!isDir) return { cwd, ok: false, refusal: 'missing' }
        const worktree = p['worktree'] === true
        // Действующий `defaultMode` Claude ЭТОЙ папки (с её .claude/settings*.json, ревью M4 / Codex 1): «как в настройках
        // Claude» при bypassPermissions в проекте — полный доступ, окно красит чип и просит согласие.
        const inheritMode = inheritModeOf('claude', cwd)
        if (!worktree && coversPultHome(cwd, paths.home)) return { cwd, ok: false, refusal: 'covers_pult_home', home: paths.home, folder: folders.recall(cwd), inheritMode }
        return { cwd, ok: true, folder: folders.recall(cwd), inheritMode }
      }
      case 'folders.recent':
        return { folders: await recentFolders(typeof p['limit'] === 'number' ? Math.max(1, Math.min(20, Math.floor(p['limit']))) : 8) }
      case 'folders.list':
        return { folders: folders.entries() }
      case 'folders.forget': {
        if (typeof p['path'] !== 'string' || !p['path'].startsWith('/')) throw new ManagerError(ERROR_CODES.invalidParams, 'folders.forget: path — абсолютный путь')
        return { forgotten: folders.forget(p['path']) }
      }
      case 'folders.clearHistory':
        return { cleared: folders.clearHistory() }
      case 'draft.list': {
        // Только метаданные, страницами (ревью Codex 12): тела — `draft.get`, кадр ответа не упрётся в предел строки.
        const offset = typeof p['offset'] === 'number' && Number.isSafeInteger(p['offset']) && p['offset'] >= 0 ? p['offset'] : 0
        const limit = typeof p['limit'] === 'number' && Number.isSafeInteger(p['limit']) ? Math.max(1, Math.min(100, p['limit'])) : 50
        return { ...drafts.meta(offset, limit), staleMs: DRAFT_OWNER_STALE_MS }
      }
      case 'draft.get': {
        try {
          const d = drafts.get(p['id'] as string)
          if (!d) throw new ManagerError(ERROR_CODES.notFound, 'черновика нет — его отправили или удалили')
          return { draft: d }
        } catch (e) { if (e instanceof DraftError) throw new ManagerError(e.code, e.message); throw e }
      }
      case 'draft.put':
      case 'draft.claim':
      case 'draft.touch':
      case 'draft.remove': {
        try {
          if (method === 'draft.put') return { draft: drafts.put(p['id'] as string, p['data'], typeof p['baseRev'] === 'number' ? p['baseRev'] : NaN, p['owner'] as string, p['force'] === true) }
          if (method === 'draft.claim') return { draft: drafts.claim(p['id'] as string, p['owner'] as string) }
          if (method === 'draft.touch') return { touched: drafts.touch(Array.isArray(p['ids']) ? p['ids'] as string[] : [], p['owner'] as string) }
          const removed = drafts.remove(p['id'] as string, p['owner'] === undefined ? undefined : p['owner'] as string)
          // Бронь имени брошенного черновика (`reserveOnly`, неудачный старт) снимается вместе с ним (ревью m6).
          const j = startJournal.get(p['id'] as string)
          if (j && !phaseAtLeast(j.phase, 'registered')) startJournal.remove(j.requestId)
          return { removed }
        } catch (e) {
          if (e instanceof DraftError) throw new ManagerError(e.code, e.message)
          throw e
        }
      }
      case 'agent.browser': {
        // О3: браузер для агента вкл/выкл — со следующего хода: идущий ход не трогается, тёплый процесс Claude сменится на
        // границе следующего хода (M8f: браузер — часть снимка хода).
        if (typeof p['on'] !== 'boolean') throw new ManagerError(ERROR_CODES.invalidParams, 'agent.browser: нужен on: true|false')
        if (p['headed'] !== undefined && typeof p['headed'] !== 'boolean') throw new ManagerError(ERROR_CODES.invalidParams, 'agent.browser: headed — true|false')
        const name = String(p['name'] ?? '')
        if (p['on']) {
          const cur = manager.list().find((r) => r.name === name)
          if (cur) refuseBypass(cur.provider, cur.cwd, cur.approval)
        }
        const rec = manager.setBrowser(name, p['on'] ? (p['headed'] === true ? { headed: true } : {}) : null)
        if (p['on']) browserOn(name)
        return withBrowser(publicRecord(rec))
      }
      case 'agent.commands': {
        // «/» в поле ввода: `{name}` — чат; `{provider, cwd}` — проект; `{provider, scope: general}` — общий черновик.
        const name = typeof p['name'] === 'string' ? p['name'] : ''
        const rec = name ? manager.list().find((r) => r.name === name) : undefined
        if (name && !rec) throw new ManagerError(ERROR_CODES.notFound, `agent.commands: сессии ${name.slice(0, 80)} нет`)
        const provider = rec?.provider ?? p['provider']
        if (!rec && p['scope'] !== undefined && p['scope'] !== 'general' && p['scope'] !== 'project') throw new ManagerError(ERROR_CODES.invalidParams, 'agent.commands: scope — general|project')
        if (!rec && p['scope'] === 'general' && p['cwd'] !== undefined) throw new ManagerError(ERROR_CODES.invalidParams, 'agent.commands: общий чат не принимает cwd')
        if (provider !== 'claude' && provider !== 'codex' && provider !== 'zcode') {
          throw new ManagerError(ERROR_CODES.invalidParams, 'agent.commands: нужен name сессии или provider claude|codex|zcode')
        }
        const cwd = rec?.cwd ?? (p['scope'] === 'general' ? generalWorkspaceRoot(paths.home) : p['cwd'])
        if (typeof cwd !== 'string' || !isAbsolute(cwd) || cwd.includes('\0')) {
          throw new ManagerError(ERROR_CODES.invalidParams, 'agent.commands: cwd — абсолютный путь')
        }
        if (!rec) {
          try { if (!statSync(cwd).isDirectory()) throw new Error('не папка') } catch {
            throw new ManagerError(ERROR_CODES.invalidParams, 'agent.commands: папки нет')
          }
        }
        return await slashCatalog.list({ provider, cwd, ...(rec?.settingSources ? { settingSources: rec.settingSources } : {}) }, { force: p['force'] === true })
      }
      case 'mcp.list':
        // Только ~/.claude.json: серверы проекта (.mcp.json) — позже (src/mcp/servers.ts).
        return await listServers(claudeUserFile, config.mcp.servers)
      case 'mcp.select': {
        const names = p['names']
        if (!Array.isArray(names) || !names.every((n) => typeof n === 'string')) {
          throw new ManagerError(ERROR_CODES.invalidParams, 'mcp.select: names — список имён серверов')
        }
        const uniq = [...new Set(names as string[])]
        if (uniq.length > MCP_SERVERS_MAX) throw new ManagerError(ERROR_CODES.invalidParams, `mcp.select: не больше ${MCP_SERVERS_MAX} серверов`)
        for (const n of uniq) {
          if (!MCP_SERVER_NAME_RE.test(n)) throw new ManagerError(ERROR_CODES.invalidParams, `mcp.select: имя «${n.slice(0, 80)}» не годится`)
          if (RESERVED_MCP_NAMES.has(n)) throw new ManagerError(ERROR_CODES.invalidParams, `mcp.select: имя ${n} занято Пультом`)
        }
        try {
          writeMcpSelection(paths.config, uniq)
        } catch (e) {
          throw new ManagerError(ERROR_CODES.internal, (e as Error).message)
        }
        config.mcp.servers = uniq
        logger.info('свои MCP-серверы выбраны', { servers: uniq })
        return { selected: uniq }
      }
      case 'agent.archive':
        if (typeof p['archived'] !== 'boolean') throw new ManagerError(ERROR_CODES.invalidParams, 'agent.archive: нужен archived: true|false')
        if (p['archived']) runtimes.revoke(String(p['name'] ?? ''))
        return publicRecord(manager.archive(String(p['name'] ?? ''), p['archived']))
      case 'agent.rename':
        // `title` обязателен и строка: снять название — это явное '', а не забытый параметр.
        // Иначе кривой клиент (`{name}` или `title: null`) стирал бы название молча.
        if (typeof p['title'] !== 'string') {
          throw new ManagerError(ERROR_CODES.invalidParams, 'agent.rename: нужен строковый title (пустая строка — снять название)')
        }
        return publicRecord(manager.rename(String(p['name'] ?? ''), p['title']))
      case 'agent.question.answer':
        return await manager.answerQuestion(String(p['name'] ?? ''), p['questionId'] as number, p['answers'] as string[])
      case 'agent.prompt':
        // О2: `queue` — в очередь, если идёт ход; `interrupt` — прервать и сказать. Оба — только `true`.
        if (p['queue'] === true && p['interrupt'] === true) {
          throw new ManagerError(ERROR_CODES.invalidParams, 'agent.prompt: queue и interrupt вместе не бывают — либо ждать хода, либо прервать его')
        }
        return await manager.say(String(p['name'] ?? ''), String(p['text'] ?? ''), {
          ...(p['queue'] === true ? { queue: true } : {}),
          ...(p['interrupt'] === true ? { interrupt: true } : {}),
          ...(p['steer'] === true ? { steer: true } : {}),
          ...(p['attachments'] !== undefined ? { attachments: p['attachments'] as PromptAttachment[] } : {}),
        })
      case 'agent.queue.send':
        return await manager.queueSend(String(p['name'] ?? ''), String(p['id'] ?? ''))
      case 'agent.queue.resume':
        return manager.queueResume(String(p['name'] ?? ''))
      case 'agent.queue.remove':
        return manager.queueRemove(String(p['name'] ?? ''), String(p['id'] ?? ''))
      case 'agent.queue.move': {
        // Правка реплики очереди (0.3.2) — тем же методом, что ↑/↓: он уже в белом списке моста окна, и новое окно
        // не нужно. Ровно одно из: `to` — переставить; `hold: true|false` — взять в правку (очередь стоит на
        // реплике, пока правка открыта) или бросить её; `text` — сохранить правку (место и id прежние).
        const name = String(p['name'] ?? '')
        const id = String(p['id'] ?? '')
        const given = ['to', 'hold', 'text'].filter((k) => p[k] !== undefined)
        if (given.length > 1) throw new ManagerError(ERROR_CODES.invalidParams, `agent.queue.move: ${given.join(' и ')} вместе не бывают`)
        if (p['hold'] !== undefined) {
          if (typeof p['hold'] !== 'boolean') throw new ManagerError(ERROR_CODES.invalidParams, 'agent.queue.move: hold — true|false')
          return p['hold'] ? manager.queueHold(name, id, conn.id) : manager.queueRelease(name, id)
        }
        if (p['text'] !== undefined) {
          if (typeof p['text'] !== 'string') throw new ManagerError(ERROR_CODES.invalidParams, 'agent.queue.move: text — строка')
          return manager.queueEdit(name, id, p['text'])
        }
        if (!Number.isSafeInteger(p['to'])) throw new ManagerError(ERROR_CODES.invalidParams, 'agent.queue.move: to — целый индекс')
        return manager.queueMove(name, id, p['to'] as number)
      }
      case 'agent.wait':
        return await manager.wait({
          name: String(p['name'] ?? ''),
          ...(Array.isArray(p['until']) ? { until: (p['until'] as unknown[]).map(String) } : {}),
          ...(typeof p['timeoutMs'] === 'number' ? { timeoutMs: p['timeoutMs'] } : {}),
        })
      case 'agent.read':
        return manager.read(
          String(p['name'] ?? ''),
          int(p['since'], 0),
          p['format'] === 'json' ? 'json' : 'text',
        )
      case 'agent.list':
        // О2: последнее событие внимания — из хранилища (копится на каждой записи, без прохода по журналу).
        // Очередь — превью реплик (`publicRecord`): ответ уходит окну одной строкой NDJSON.
        return { sessions: manager.list().map((rec) => {
          const attention = store.attention(rec.name)
          const pub = withBrowser(publicRecord(rec))
          // M8d: действующий режим Claude у `inherit` (флага нет — решают настройки владельца). Шаг A: доступ чата —
          // желаемый, применённый, ожидающий и красная метка (src/sessions/access.ts).
          const eff = rec.provider === 'claude' && rec.approval === 'inherit' ? { claudeMode: inheritFor(rec) ?? 'default' } : {}
          const access = { access: accessOf(rec) }
          return attention ? { ...pub, ...eff, ...access, attention } : { ...pub, ...eff, ...access }
        }) }
      case 'agent.seen':
        if (p['unread'] !== undefined && typeof p['unread'] !== 'boolean') {
          throw new ManagerError(ERROR_CODES.invalidParams, 'agent.seen: unread — true|false')
        }
        if (p['upTo'] !== undefined && !(Number.isSafeInteger(p['upTo']) && (p['upTo'] as number) >= 0)) {
          throw new ManagerError(ERROR_CODES.invalidParams, 'agent.seen: upTo — номер события (целое ≥ 0)')
        }
        return publicRecord(manager.seen(String(p['name'] ?? ''), p['unread'] === true, p['upTo'] as number | undefined))
      case 'agent.retry':
        return await manager.retry(String(p['name'] ?? ''))
      case 'agent.stop': {
        // `turnId` (О2, карточка «завис»): стоп только этого хода — кончился, стопа нет.
        if (p['turnId'] !== undefined && typeof p['turnId'] !== 'string') throw new ManagerError(ERROR_CODES.invalidParams, 'agent.stop: turnId — строка')
        const name = String(p['name'] ?? '')
        if (p['turnId'] === undefined) runtimes.revoke(name)
        const stopped = await manager.stop(name, p['turnId'] as string | undefined)
        if (stopped && p['turnId'] !== undefined) runtimes.revoke(name)
        return { stopped }
      }
      case 'agent.rm': {
        const r = await manager.rm(String(p['name'] ?? ''), { worktree: p['worktree'] === true })
        runtimes.revoke(String(p['name'] ?? ''))
        return { removed: true, ...r }
      }
      case 'agent.export': {
        // Полный файл сессии → PULT_HOME/exports/<имя>-<время>.md (src/core/exportMd.ts). Наружу — путь
        // и размер, не текст: разговор бывает больше строки NDJSON, которую клиент готов прочесть.
        const name = String(p['name'] ?? '')
        const rec = manager.list().find((r) => r.name === name)
        if (!rec) throw new ManagerError(ERROR_CODES.notFound, `сессии ${name} нет`)
        return await exportSession(paths, {
          name: rec.name, provider: rec.provider, cwd: rec.cwd, createdAt: rec.createdAt,
          ...(rec.title ? { title: rec.title } : {}),
          ...(rec.model ? { model: rec.model } : {}),
          ...(rec.effort ? { effort: rec.effort } : {}),
          ...(rec.worktree ? { worktree: { path: rec.worktree.path, branch: rec.worktree.branch } } : {}),
        }, { shouldStop: () => stopping })
      }
      case 'agent.tree': {
        const tree = manager.tree(String(p['name'] ?? ''))
        return { roots: tree.roots, orphans: tree.orphans, text: formatTree(tree) }
      }
      case 'perm.list':
        return { pending: broker.list(str(p['name'])) }
      case 'perm.rules':
        return rules.list()
      case 'perm.rules.revoke':
      {
        const outcome = await revokeRule(p['id'], `${conn.client}#${conn.id}`)
        return { revoked: outcome.rule, stillAllowedBy: outcome.stillAllowedBy, codex: outcome.codex, text: revokeSummary(outcome) }
      }
      case 'perm.resolve': {
        // 0.3.7: подмена входа запрещена. Раньше `updatedInput` разрешал «одно» и исполнял «другое» (одобрить карточку
        // `ls` и подставить `curl … | sh`). Единственный законный автор updatedInput — сам брокер (ответы AskUserQuestion
        // из `answers`); окно его и так вырезает. Отказ — до брокера: карточка остаётся ждать.
        if (Object.hasOwn(p, 'updatedInput')) {
          throw new ManagerError(ERROR_CODES.invalidParams, 'perm.resolve: updatedInput не принимается — разрешается ровно показанный запрос')
        }
        const id = String(p['id'] ?? '')
        const decision = p['decision'] === 'allow' ? 'allow' as const : 'deny' as const
        // M8d: ширина «да». Нет поля — `once`, как до M8d; кривое значение — отказ, а не «один раз молча».
        const scope = p['scope'] === undefined ? 'once' : p['scope']
        if (!PERMISSION_SCOPES.includes(scope as PermissionScope)) {
          throw new ManagerError(ERROR_CODES.invalidParams, 'perm.resolve: scope — once | session | rule')
        }
        if (decision === 'deny' && scope !== 'once') {
          throw new ManagerError(ERROR_CODES.invalidParams, 'perm.resolve: scope бывает только у разрешения')
        }
        let ok: boolean
        try {
          ok = broker.resolve(id, {
            behavior: decision,
            ...(scope !== 'once' ? { scope: scope as PermissionScope } : {}),
            ...(p['answers'] !== undefined ? { answers: p['answers'] as PermissionDecision['answers'] } : {}),
            ...(str(p['message']) !== undefined ? { message: str(p['message']) as string } : {}),
          }, `${conn.client}#${conn.id}`)
        } catch (e) {
          if (e instanceof ScopeError) throw new ManagerError(ERROR_CODES.invalidParams, `perm.resolve: ${e.message}`)
          throw e
        }
        if (!ok) throw new ManagerError(ERROR_CODES.notFound, `запроса ${id} нет в очереди`)
        return { resolved: true, id, decision, ...(decision === 'allow' ? { scope } : {}) }
      }
      case 'perm.request': {
        // Внутренний метод заглушки `pult mcp-ask`. 0.3.7: право — ключ вопросов, а не самоназвание `client: mcp-ask`
        // (его мог назвать любой держатель токена). Токен хозяина вопросов не задаёт: иначе он повесил бы в Inbox
        // карточку от имени агента.
        if (conn.role !== 'ask' || !conn.askKey) {
          throw new ManagerError(ERROR_CODES.forbidden, 'perm.request: только по ключу вопросов сессии (pult mcp-ask)')
        }
        const bound = askKeys.lookup(conn.askKey)
        if (bound === null || bound !== conn.askSession) {
          throw new ManagerError(ERROR_CODES.forbidden, 'perm.request: ключ вопросов снят — процесс агента завершился')
        }
        // Сессия — та, к которой привязан ключ; чужое имя в параметрах — отказ, а не молчаливая подмена.
        if (p['sessionId'] !== undefined && p['sessionId'] !== bound) {
          throw new ManagerError(ERROR_CODES.forbidden, `perm.request: ключ выдан сессии ${bound}, не ${String(p['sessionId'])}`)
        }
        const sessionId = bound
        // Незаведённое имя (сессию удалили, пока жил процесс) повесило бы в Inbox запрос-призрак. Отказ на входе.
        if (!manager.has(sessionId)) {
          throw new ManagerError(ERROR_CODES.notFound, `perm.request: сессии ${sessionId} нет`)
        }
        return await broker.request({
          sessionId,
          toolName: String(p['toolName'] ?? 'tool'),
          ...(str(p['toolUseId']) !== undefined ? { toolUseId: str(p['toolUseId']) as string } : {}),
          input: (p['input'] && typeof p['input'] === 'object' ? p['input'] : {}) as Record<string, unknown>,
        }, { signal: conn.closed.signal })
      }
      case 'usage.get':
        return { usage: manager.usage() }
      case 'provider.reset': {
        const kind = p['provider'] === 'codex' ? 'codex' : p['provider'] === 'zcode' ? 'zcode' : 'claude'
        return { provider: kind, ...manager.providerReset(kind) }
      }
      default:
        throw new ManagerError(ERROR_CODES.notFound, `неизвестный метод ${method}`)
    }
  }

  let flows: ReturnType<typeof createFlowService> | undefined
  try {
    expireFlowTransfers(paths.home)
    const flowActor = {client:'flow', id:0, role:'owner' as const, closed:new AbortController()}
    const receipts = createFlowTurnReceipts(paths.home)
    flows = createFlowService(paths.home, async (method, params) => {
      const {flowEffectId, ...agentParams} = params
      const name = String(params['name'] ?? '')
      if (method === 'flow.turnOutcome') return receipts.read(name, str(params['turnId']), String(flowEffectId))
      const result = await agentMethod(flowActor, method, agentParams)
      if (method === 'agent.prompt' && typeof flowEffectId === 'string') {
        const accepted = result as {turnId?: string}
        if (accepted.turnId) receipts.track(manager, name, accepted.turnId, flowEffectId)
      }
      return result
    })
  } catch (error) { logger.error('Не удалось открыть хранилище флоу', {error:String(error)}) }

  const dispatch = async (conn: Connection, req: RpcRequest): Promise<void> => {
    const send = (payload: unknown): void => { writeFrame(conn, payload) }
    const fail = (code: string, message: string, data?: unknown): void =>
      send({ id: req.id, error: { code, message, ...(data !== undefined ? { data } : {}) } })
    // Параметры — объект БЕЗ прототипа, только собственные поля запроса (ревью #16): решения о правах (`approval ?? 'ask'`,
    // `confirm`, `'updatedInput' in p`, `scope`, `browser`) не должны зависеть от того, что лежит в Object.prototype.
    const params = ownParams(req.params)
    if (req.method.startsWith('runtime.')) {
      try {
        const actor = conn.role === 'runtime' ? 'agent' as const : 'human' as const
        if (conn.role !== 'owner' && conn.role !== 'runtime') throw new RuntimeError('forbidden', 'Нет доступа к средам')
        if (conn.role === 'runtime') {
          const bound = runtimes.lookup(conn.runtimeKey)
          if (!bound || params['sessionId'] !== bound || !['runtime.discover', 'runtime.perform', 'runtime.setup.request', 'runtime.setup.list'].includes(req.method)) {
            throw new RuntimeError('forbidden', 'Ключ среды ограничен своей сессией и не разрешает подтверждать установки')
          }
        }
        const sessionId = typeof params['sessionId'] === 'string' ? params['sessionId'] : ''
        let result: unknown
        switch (req.method) {
          case 'runtime.discover': result = await runtimes.discover(sessionId); break
          case 'runtime.perform': {
            if (typeof params['targetId'] !== 'string' || typeof params['action'] !== 'string') throw new RuntimeError('invalid_params', 'Нужны targetId и action')
            result = await runtimes.perform({ sessionId, targetId: params['targetId'], action: params['action'], input: ownParams(params['input']) }, actor); break
          }
          case 'runtime.takeover': case 'runtime.release': result = runtimes.takeover(sessionId, String(params['targetId'] ?? ''), req.method === 'runtime.takeover' ? 'human' : 'agent'); break
          case 'runtime.setup.request': result = await runtimes.requestSetup(sessionId, String(params['setupId'] ?? '')); break
          case 'runtime.setup.list': result = runtimes.listSetup(sessionId); break
          case 'runtime.setup.resolve': {
            if (typeof params['approve'] !== 'boolean') throw new RuntimeError('invalid_params', 'approve — true/false')
            result = await runtimes.resolveSetup(sessionId, String(params['id'] ?? ''), params['approve']); break
          }
          case 'runtime.host.poll': case 'runtime.host.begin': case 'runtime.host.complete': {
            if (conn.role !== 'owner' || conn.client !== 'shell') throw new RuntimeError('forbidden', 'Только подключённое окно предоставляет браузер')
            if (req.method === 'runtime.host.poll' && params['available'] === false) { runtimes.hostGone(conn.id); result = { jobs: [] } }
            else if (req.method === 'runtime.host.begin') result = runtimes.begin(conn.id, String(params['id'] ?? ''))
            else result = req.method === 'runtime.host.poll' ? runtimes.poll(conn.id) : runtimes.complete(conn.id, String(params['id'] ?? ''), params['result'], params['error']); break
          }
          default: throw new RuntimeError('not_found', 'Неизвестный метод среды')
        }
        send({ id: req.id, result })
      } catch (e) { fail(e instanceof RuntimeError ? e.code : 'runtime_failed', (e as Error).message) }
      return
    }
    // 0.3.7: ключ вопросов — ничего, кроме `perm.request` (ни подписки, ни статуса, ни resolve).
    if (conn.role !== 'owner' && req.method !== 'perm.request') {
      fail(ERROR_CODES.forbidden, `${req.method}: ключ вопросов даёт только perm.request`)
      return
    }
    // 0.3.4: первый вызов интерфейса окна — окно готово (обновление окна ждёт этого, а не одного hello main).
    if (conn.client === 'shell' && conn.app && !conn.rendererSeen && RENDERER_METHODS.has(req.method)) {
      conn.rendererSeen = true
      appUpdater.onShellReady(conn.app)
    }

    if (req.method.startsWith('temporary.')) {
      // This namespace never reaches saved sessions, the event bus, notifications or raw logging.
      try {
        const p = ownParams(req.params)
        if (req.params !== undefined && (req.params === null || typeof req.params !== 'object' || Array.isArray(req.params))) throw new TemporaryChatError('invalid_params')
        if ((req.method === 'temporary.start' || req.method === 'temporary.prompt') && updaterRef?.applying()) throw new TemporaryChatError('shutting_down')
        let result: unknown
        switch (req.method) {
          case 'temporary.list':
            if (Object.keys(p).length) throw new TemporaryChatError('invalid_params')
            result = await temporary.list(); break
          case 'temporary.start': result = await temporary.start(p as unknown as TemporaryStartRequest); break
          case 'temporary.read': result = temporary.read(p as unknown as TemporaryReadRequest); break
          case 'temporary.draft': result = temporary.draft(p as unknown as TemporaryDraftRequest); break
          case 'temporary.configure': result = await temporary.configure(p as unknown as TemporaryConfigureRequest); break
          case 'temporary.prompt': result = temporary.prompt(p as unknown as TemporaryPromptRequest); break
          case 'temporary.stop': result = await temporary.stop(p as unknown as TemporaryIdentity); break
          case 'temporary.remove':
            result = await temporary.remove(p as unknown as TemporaryIdentity)
            if (typeof p['id'] === 'string') temporaryRoutes.delete(p['id'])
            break
          default: throw new TemporaryChatError('invalid_params')
        }
        send({ id: req.id, result })
      } catch (error) {
        const code = error instanceof TemporaryChatError ? error.code : 'internal'
        fail(code, 'Временный чат недоступен')
      }
      return
    }

    switch (req.method) {
      case 'flow.request': {
        try {
          if (!flows || stopping) throw Error('Исполнение флоу недоступно')
          if (typeof params['method'] !== 'string' || typeof params['path'] !== 'string') throw Error('Некорректная операция флоу')
          const envelope = params['envelope'] === true
          const body = envelope ? unpackFlowValue(paths.home, 'request', params) : params['body']
          const result = await flows(params['method'], params['path'], body)
          if (envelope) send({id:req.id, result:packFlowValue(paths.home, 'response', result)})
          else if (Buffer.byteLength(JSON.stringify(result)) > MAX_LINE_BYTES - 1024) fail('payload_too_large', 'Используйте envelope для большого результата')
          else send({id:req.id, result})
        } catch (error) { fail(ERROR_CODES.internal, (error as Error).message) }
        return
      }
      case 'daemon.status': {
        const st = status()
        if (st.update?.app) st.update = updateStatus(st.update, conn)
        send({ id: req.id, result: st })
        return
      }

      case 'daemon.stop':
        send({ id: req.id, result: { stopping: true } })
        // Останавливаемся ПОСЛЕ ответа: клиент должен успеть его прочитать.
        setTimeout(() => {
          void stop('запрошено через daemon.stop').catch((e) => { logger.error('остановка по daemon.stop не удалась', { error: (e as Error).message }) })
        }, 20)
        return

      case 'doctor.run':
        send({ id: req.id, result: await withLanguage(params['locale'] === 'en' || params['locale'] === 'ru' ? params['locale'] : getLanguage(), () => doctorOnce(params['net'] === false)) })
        return

      // --- M8c: канал обновлений -------------------------------------------------------
      case 'update.status':
        send({ id: req.id, result: updateStatus(undefined, conn) })
        return

      case 'update.check': {
        // Без параметров — ручная «Проверить сейчас». `ifOlderThanMs` — просьба окна по фокусу: демон сам решает,
        // идти ли в сеть (автопроверка включена, последняя попытка старше, не чаще раза в 10 минут).
        const older = params['ifOlderThanMs']
        if (older !== undefined && (typeof older !== 'number' || !Number.isFinite(older) || older < 0)) {
          fail(ERROR_CODES.invalidParams, 'update.check: ifOlderThanMs — неотрицательное число')
          return
        }
        send({ id: req.id, result: updateStatus(await (older !== undefined ? updater.checkIfStale(older) : updater.check()), conn) })
        return
      }

      case 'update.apply': {
        if (params['force'] !== undefined && typeof params['force'] !== 'boolean') { fail(ERROR_CODES.invalidParams, 'update.apply: force — true или false'); return }
        const target = params['target']
        if (target !== undefined && target !== 'package' && target !== 'app' && target !== 'all') { fail(ERROR_CODES.invalidParams, "update.apply: target — 'all', 'package' или 'app'"); return }
        if (target === 'app') {
          // 0.3.4: окно. Тот же метод моста, что «Обновить» пакета, — окну 0.1.15 новая оболочка не нужна.
          const expect = params['expect']
          if (expect !== undefined && (typeof expect !== 'string' || !expect || expect.length > 40)) { fail(ERROR_CODES.invalidParams, 'update.apply: expect — версия окна'); return }
          if (params['allowBad'] !== undefined && typeof params['allowBad'] !== 'boolean') { fail(ERROR_CODES.invalidParams, 'update.apply: allowBad — true или false'); return }
          if (params['rollback'] !== undefined && typeof params['rollback'] !== 'boolean') { fail(ERROR_CODES.invalidParams, 'update.apply: rollback — true или false'); return }
          try {
            send({ id: req.id, result: await appUpdater.apply({ ...(typeof expect === 'string' ? { expect } : {}), allowBad: params['allowBad'] === true, rollback: params['rollback'] === true }) })
          } catch (e) {
            if (e instanceof AppUpdateError) { fail(ERROR_CODES.invalidParams, e.message); return }
            throw e
          }
          return
        }
        if (target === 'package') {
          try {
            send({ id: req.id, result: await updater.apply(params['force'] === true) })
          } catch (e) {
            if (e instanceof ApplyError) { fail(ERROR_CODES.invalidParams, e.message); return }
            throw e
          }
          return
        }
        // 0.3.16: без target (так зовёт и окно 0.3.15) или 'all' — одна кнопка «Перезапустить и обновить»: есть новый
        // пакет — он (ожидание ходов, `pult update`, рестарт), а окно доведёт новый демон по журналу; пакет последний —
        // сразу окно (замена бандла или перезапуск окна с интерфейсом другой версии).
        try {
          const st0 = updater.status()
          const pkg = st0.apply.state === 'waiting' || st0.apply.state === 'applying' || st0.available ? st0 : await updater.check()
          if (pkg.apply.state === 'waiting' || pkg.apply.state === 'applying' || pkg.available) {
            send({ id: req.id, result: await updater.apply(params['force'] === true, true) })
            return
          }
          const r = await appUpdater.applyAll({})
          if (r) { send({ id: req.id, result: r }); return }
          throw new ApplyError(pkg.error ? `проверить канал не вышло: ${pkg.error}` : `ставить нечего: ${VERSION} — последняя`)
        } catch (e) {
          if (e instanceof ApplyError || e instanceof AppUpdateError) { fail(ERROR_CODES.invalidParams, e.message); return }
          throw e
        }
      }

      case 'events.tail': {
        const since = typeof params['since'] === 'number' ? params['since'] : 0
        const sessionId = typeof params['sessionId'] === 'string' ? params['sessionId'] : undefined
        const limit = typeof params['limit'] === 'number' ? params['limit'] : undefined
        const events = store.readFrom(since, {
          ...(sessionId !== undefined ? { sessionId } : {}),
          ...(limit !== undefined ? { limit } : {}),
        })
        send({ id: req.id, result: { events, cursor: store.lastId } })
        return
      }

      // --- окно: снимок на старте, лента по требованию, полные события (0.2.19) ---------
      case 'events.snapshot':
        send({ id: req.id, result: store.snapshot() })
        return

      case 'events.history': {
        const sessionId = params['sessionId']
        if (typeof sessionId !== 'string' || !sessionId) { fail(ERROR_CODES.invalidParams, 'events.history: нужен sessionId'); return }
        const before = Number.isSafeInteger(params['before']) ? (params['before'] as number) : null
        // Окно может запросить меньше. Верхний предел защищает строку ответа клиента.
        const budget = Number.isSafeInteger(params['budget']) ? Math.max(1024, Math.min(params['budget'] as number, HISTORY_PAGE_BYTES)) : HISTORY_PAGE_BYTES
        // Чтение файла и курсор — в одном синхронном куске: append между ними не вклинится.
        const cached = history.getCached(sessionId)
        const recent = !cached && before === null ? readLatestHistoryPage(store, sessionId, budget) : null
        const page = recent ?? pageHistory(cached ?? history.get(sessionId), before, budget)
        send({ id: req.id, result: { ...page, cursor: store.lastId } })
        return
      }

      case 'events.get': {
        const ids = Array.isArray(params['ids']) ? (params['ids'] as unknown[]).filter((x): x is number => Number.isSafeInteger(x)) : []
        if (!ids.length) { fail(ERROR_CODES.invalidParams, 'events.get: нужен непустой ids'); return }
        if (ids.length > GET_LIMIT) { fail(ERROR_CODES.invalidParams, `events.get: не больше ${GET_LIMIT} номеров за раз`); return }
        // Полный вход Write и вывод cat бывают по сотне килобайт: строки урезаются, а ответ целиком
        // держится в бюджете страницы — строка больше 1 МиБ порвала бы соединение окна.
        const events: PultEvent[] = []
        let bytes = 0
        let truncated = false
        for (const ev of store.readIds(ids)) {
          const clipped = clipEvent(ev, GET_STRING_CHARS)
          const size = Buffer.byteLength(JSON.stringify(clipped))
          if (bytes + size > HISTORY_PAGE_BYTES && events.length) { truncated = true; break }
          bytes += size
          events.push(clipped)
        }
        send({ id: req.id, result: { events, ...(truncated ? { truncated: true } : {}) } })
        return
      }

      case 'events.search': {
        // ⌘⇧F окна (src/core/search.ts): по файлам заведённых сессий, кусками, с уступками циклу.
        const raw = params['query']
        if (typeof raw !== 'string' || !normalizeQuery(raw)) { fail(ERROR_CODES.invalidParams, 'events.search: нужен непустой query'); return }
        if (raw.length > QUERY_MAX_CHARS) { fail(ERROR_CODES.invalidParams, `events.search: query не длиннее ${QUERY_MAX_CHARS} знаков`); return }
        if (params['sessionId'] !== undefined && typeof params['sessionId'] !== 'string') { fail(ERROR_CODES.invalidParams, 'events.search: sessionId — строка'); return }
        const one = str(params['sessionId'])
        const limit = Math.max(1, Math.min(SEARCH_LIMIT_MAX, Math.floor(int(params['limit'], SEARCH_LIMIT_DEFAULT))))
        // Только заведённые сессии: файлы удалённых остаются на диске, но их в поиске нет.
        const sessionIds = one !== undefined ? (manager.has(one) ? [one] : []) : manager.list().map((r) => r.name)
        const gen = ++conn.searchGen
        const r = await searchEvents({
          eventsDir: paths.events, query: raw, sessionIds, limit,
          shouldStop: () => stopping || conn.socket.destroyed || conn.searchGen !== gen,
        })
        // Отрывки по 200 знаков × 200 результатов — около 100 КБ; страховка от строки больше 1 МиБ всё равно стоит.
        while (r.results.length && Buffer.byteLength(JSON.stringify(r)) > HISTORY_PAGE_BYTES) { r.results.pop(); r.truncated = true }
        send({ id: req.id, result: r })
        return
      }

      case 'events.subscribe': {
        const since = typeof params['since'] === 'number' ? params['since'] : 0
        const sessionId = typeof params['sessionId'] === 'string' ? params['sessionId'] : undefined
        const sink = {
          write: (frame: unknown): boolean => {
            if (conn.socket.destroyed) return false
            if (conn.socket.writableLength > backlogLimit) return false
            // Строка больше 1 МиБ рвёт соединение окна: великанское событие уходит урезанным (`fitEvent`).
            let line = encodeLine(frame)
            const f = frame as { event?: PultEvent }
            if (f && f.event && line.length > LIVE_LINE_BYTES / 4 && Buffer.byteLength(line) > LIVE_LINE_BYTES) {
              line = encodeLine({ ...f, event: fitEvent(f.event) })
            }
            conn.socket.write(line)
            return true
          },
          // Прощальный кадр идёт МИМО лимита и закрывает соединение: клиент, которого отцепили
          // за медлительность, иначе не узнаёт об этом никогда — поток просто затихает.
          close: (frame: unknown): void => {
            if (conn.socket.destroyed) return
            try { conn.socket.write(encodeLine(frame)) } catch { /* уже мёртв */ }
            try { conn.socket.end() } catch { /* уже мёртв */ }
          },
          // Порог ниже лимита отцепления: доигрывание не доводит буфер до него, и обычные ответы
          // посреди доигрывания (окно шлёт `agent.list` сразу после подписки) проходят.
          backedUp: (): boolean => conn.socket.writableLength > Math.min(REPLAY_HIGH_WATER, backlogLimit / 2),
          drained: (): Promise<boolean> => new Promise<boolean>((resolve) => {
            const s = conn.socket
            if (s.destroyed) { resolve(false); return }
            if (!s.writableNeedDrain) { resolve(true); return }
            const done = (ok: boolean): void => {
              clearTimeout(timer)
              s.off('drain', onDrain)
              s.off('close', onClose)
              resolve(ok)
            }
            const onDrain = (): void => done(true)
            const onClose = (): void => done(false)
            const timer = setTimeout(() => done(false), REPLAY_STALL_MS)
            timer.unref?.()
            s.once('drain', onDrain)
            s.once('close', onClose)
          }),
        }
        // 0.3.5: курсор от LIVE_CURSOR_BASE — живой канал фаз хода (src/sessions/turnPhase.ts): так его открывает и
        // окно 0.1.15, у которого в подписке нет ничего, кроме `since`.
        const live = params['live'] === true || since >= LIVE_CURSOR_BASE
        const handle = conn.subs.subscribe(
          { since, ...(sessionId !== undefined ? { sessionId } : {}), ...(live ? { live: true } : {}) },
          sink,
        )
        // Сначала ответ с номером подписки, потом кадры: обратный порядок клиент не разберёт.
        send({ id: req.id, result: { sub: handle.sub, cursor: store.lastId } })
        handle.start().catch((e: Error) => {
          logger.error('доигрывание подписки упало', { conn: conn.id, sub: handle.sub, error: e.message })
        })
        return
      }

      case 'events.unsubscribe': {
        const sub = typeof params['sub'] === 'number' ? params['sub'] : null
        if (sub === null) { fail(ERROR_CODES.invalidParams, 'нужен числовой параметр sub'); return }
        send({ id: req.id, result: { removed: conn.subs.unsubscribe(sub) } })
        return
      }

      case 'events.emit': {
        // Служебный метод: только под PULT_TEST=1. В обычной сборке события порождает код
        // адаптеров, и давать клиенту право писать в журнал незачем.
        if (!opts.testMode) { fail(ERROR_CODES.notFound, 'метод events.emit доступен только при PULT_TEST=1'); return }
        const kind = params['kind']
        if (!isEventKind(kind)) { fail(ERROR_CODES.invalidParams, 'kind не из словаря событий'); return }
        const count = typeof params['count'] === 'number' ? Math.max(1, Math.min(1000, params['count'])) : 1
        const sessionId = typeof params['sessionId'] === 'string' ? params['sessionId'] : DAEMON_SESSION
        const provider = params['provider'] === 'claude' || params['provider'] === 'codex' ? params['provider'] : 'pult'
        const data = (params['data'] ?? {}) as Record<string, unknown>
        const parentId = typeof params['parentId'] === 'string' ? params['parentId'] : undefined
        const ids: number[] = []
        for (let i = 0; i < count; i++) {
          ids.push(emit({ sessionId, provider, kind, ...(parentId !== undefined ? { parentId } : {}), data: { ...data, n: i } }).id)
        }
        send({ id: req.id, result: { ids, lastEventId: store.lastId } })
        return
      }

      // --- агенты, разрешения, расход ---------------------------------------
      case 'project.list':
      case 'project.add':
      case 'project.remove':
      case 'providers.check':
      case 'agent.configure':
      case 'settings.get':
      case 'settings.set':
      case 'access.grantFull':
      case 'access.revokeFull':
      case 'sessions.external.list':
      case 'sessions.external.read':
      case 'agent.import':
      case 'agent.start':
      case 'schedule.list':
      case 'schedule.put':
      case 'schedule.enable':
      case 'schedule.remove':
      case 'schedule.run':
      case 'agent.startStatus':
      case 'agent.preflight':
      case 'folders.recent':
      case 'folders.list':
      case 'folders.forget':
      case 'folders.clearHistory':
      case 'draft.list':
      case 'draft.get':
      case 'draft.put':
      case 'draft.claim':
      case 'draft.touch':
      case 'draft.remove':
      case 'agent.browser':
      case 'mcp.list':
      case 'mcp.select':
      case 'agent.commands':
      case 'agent.rename':
      case 'agent.archive':
      case 'agent.question.answer':
      case 'agent.prompt':
      case 'agent.read':
      case 'agent.wait':
      case 'agent.list':
      case 'agent.seen':
      case 'agent.retry':
      case 'agent.queue.send':
      case 'agent.queue.resume':
      case 'agent.queue.remove':
      case 'agent.queue.move':
      case 'agent.stop':
      case 'agent.rm':
      case 'agent.tree':
      case 'agent.export':
      case 'perm.list':
      case 'perm.rules':
      case 'perm.rules.revoke':
      case 'perm.resolve':
      case 'perm.request':
      case 'usage.get':
      case 'provider.reset': {
        try {
          send({ id: req.id, result: await agentMethod(conn, req.method, params) })
        } catch (e) {
          if (e instanceof ManagerError) { fail(e.code, e.message); return }
          fail(ERROR_CODES.internal, (e as Error).message)
        }
        return
      }

      default:
        if (LATER_METHODS.has(req.method)) {
          fail(ERROR_CODES.notImplemented, `метод ${req.method} ещё не реализован в В1`)
          return
        }
        fail(ERROR_CODES.notFound, `неизвестный метод ${req.method}`)
    }
  }

  server.on('connection', (socket) => {
    const id = ++connSeq
    const conn: Connection = { id, socket, authed: false, client: 'unknown', role: 'none', subs: createSubscriptions(bus, store, liveChannel), searchGen: 0, closed: new AbortController() }
    connections.set(id, conn)
    const splitter = createLineSplitter()

    const bye = (code: string, message?: string): void => {
      try { socket.write(encodeLine({ type: 'error', code, ...(message ? { message } : {}) })) } catch { /* мёртв */ }
      socket.destroy()
    }

    const timer = setTimeout(() => {
      if (!conn.authed) {
        logger.warn('рукопожатие не состоялось', { conn: id, reason: 'handshake_timeout' })
        bye('handshake_timeout', 'первое сообщение hello не пришло за 2 с')
      }
    }, HANDSHAKE_TIMEOUT_MS)

    socket.on('data', (chunk: Buffer) => {
      let lines: string[]
      try {
        lines = splitter.push(chunk)
      } catch (e) {
        if (e instanceof NdjsonError) { bye(e.code, e.message); return }
        throw e
      }
      for (const line of lines) {
        let parsed: unknown
        try {
          parsed = JSON.parse(line)
        } catch {
          bye('bad_json', 'строка не разбирается как JSON')
          return
        }
        // `null`, `42` и `[]` — валидный JSON. Без этой проверки первое же `null\n` от
        // неаутентифицированного клиента роняло весь демон на `msg['type']`.
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          bye('bad_json', 'сообщение должно быть объектом JSON')
          return
        }
        const msg = parsed as Record<string, unknown>

        if (!conn.authed) {
          if (msg['type'] !== 'hello') {
            logger.warn('первым сообщением не hello', { conn: id, got: String(msg['type']) })
            bye('handshake_required', 'первым сообщением должно быть hello')
            return
          }
          // Рукопожатие — в try: любой бросок на чужом вводе (до 0.3.7 — `timingSafeEqual` на ключе не той длины в байтах)
          // ронял бы весь демон, ведь это обработчик 'data' сокета. Отказ рукопожатия вместо этого.
          try {
            // 0.3.7: ровно одно — токен хозяина или ключ вопросов. Оба сразу — отказ: право не должно зависеть
            // от того, какое поле демон проверил первым.
            // Наличие поля, а не его непустота: `{token: "", ask: …}` — тоже «оба сразу».
            const given = typeof msg['token'] === 'string' ? msg['token'] : ''
            const askGiven = typeof msg['ask'] === 'string' ? msg['ask'] : ''
            let role: 'owner' | 'ask' | 'runtime'
            let askSession: string | null = null
            if (['token', 'ask', 'runtime'].filter((k) => msg[k] !== undefined).length > 1) {
              logger.warn('рукопожатие с токеном и ключом вопросов сразу', { conn: id })
              bye('bad_token', 'токен или ключ вопросов — одно из двух')
              return
            } else if (msg['runtime'] !== undefined) {
              const bound = runtimes.lookup(msg['runtime'])
              if (!bound) { bye('bad_token', 'ключ среды не подходит'); return }
              role = 'runtime'; conn.runtimeKey = msg['runtime'] as string; conn.runtimeSession = bound
            } else if (msg['ask'] !== undefined) {
              askSession = askKeys.lookup(askGiven)
              if (askSession === null) {
                logger.warn('отвергнут неверный ключ вопросов', { conn: id, givenLength: askGiven.length })
                bye('bad_token', 'ключ вопросов не подходит')
                return
              }
              role = 'ask'
            } else {
              if (!tokenEquals(given, token)) {
                logger.warn('отвергнут неверный токен', { conn: id, givenLength: given.length })
                bye('bad_token', 'токен не подходит')
                return
              }
              role = 'owner'
            }
            const protocol = msg['protocol']
            if (protocol !== undefined && protocol !== PROTOCOL_VERSION) {
              bye('bad_protocol', `демон говорит на протоколе ${PROTOCOL_VERSION}`)
              return
            }
            conn.authed = true
            conn.role = role
            if (role === 'ask') { conn.askKey = askGiven; conn.askSession = askSession as string }
            // Самоназвание — только для журнала и `by`; режем до разумного, чтобы не тащить мусор в журнал.
            conn.client = typeof msg['client'] === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(msg['client']) ? msg['client'] : 'unknown'
            clearTimeout(timer)
            // 0.3.4: оболочка называет свою версию и путь — обновление окна ждёт hello НОВОЙ версии.
            if (conn.client === 'shell' && role === 'owner') {
              conn.app = shellHelloOf(msg['app'])
              appUpdater.onShellHello(conn.app)
            }
            socket.write(encodeLine({
              type: 'hello_ok',
              protocol: PROTOCOL_VERSION,
              daemon: { version: VERSION, pid: process.pid, startedAt },
            }))
            logger.info('клиент подключился', { conn: id, client: conn.client, role, ...(askSession ? { session: askSession } : {}) })
          } catch (e) {
            logger.warn('рукопожатие упало на вводе клиента', { conn: id, error: (e as Error).message })
            bye('bad_token', 'рукопожатие не разобрано')
            return
          }
          continue
        }

        const req = msg as unknown as RpcRequest
        if (req.id === undefined || typeof req.method !== 'string') {
          writeFrame(conn, { id: req.id ?? null, error: { code: ERROR_CODES.invalidParams, message: 'нужны поля id и method' } })
          continue
        }
        void withLanguage(req.locale === 'ru' || req.locale === 'en' ? req.locale : () => resolveLanguage(config.language, process.env['LC_ALL'] || process.env['LC_MESSAGES'] || process.env['LANG'] || Intl.DateTimeFormat().resolvedOptions().locale), () => dispatch(conn, req)).catch((e: unknown) => {
          if (req.method.startsWith('temporary.')) {
            try { writeFrame(conn, { id: req.id, error: { code: ERROR_CODES.internal, message: 'Временный чат недоступен' } }) } catch { /* disconnected */ }
            return
          }
          logger.error('метод упал', { method: req.method, error: (e as Error).message })
          try {
            writeFrame(conn, { id: req.id, error: { code: ERROR_CODES.internal, message: String((e as Error).message) } })
          } catch { /* соединение уже закрыто */ }
        })
      }
    })

    socket.on('error', () => { /* клиент исчез — это не ошибка демона */ })
    socket.on('close', () => {
      clearTimeout(timer)
      conn.subs.dispose()
      connections.delete(id)
      // Окно, которое правило реплику очереди, ушло — очередь не ждёт его правки.
      manager.queueReleaseOwner(id)
      runtimes.hostGone(id)
      // Заглушка `pult mcp-ask` умерла посреди вопроса — её вопросы уходят из Inbox отказом.
      conn.closed.abort()
    })
  })

  // umask на время bind: между `listen` и `chmod` есть await-граница, и в этот зазор сокет
  // лежал бы с правами по умолчанию (обычно 0755). chmod ниже остаётся поясом к подтяжкам.
  const prevUmask = process.umask(0o077)
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(paths.sock, () => {
        server.removeListener('error', reject)
        resolve()
      })
    })
  } finally {
    process.umask(prevUmask)
  }
  chmodSync(paths.sock, 0o600)

  // Картинки из буфера окна (PULT_HOME/attachments, окно 0.1.16): папка есть всегда (её отдают claude через --add-dir),
  // по выбранному сроку хранения удаляются на старте и раз в сутки (src/core/attachments.ts: только внутри, симлинки не раскрываются).
  try {
    mkdirSync(paths.attachments, { recursive: true, mode: 0o700 })
    // Права — как у остальных папок PULT_HOME (mode у mkdir режет umask). Симлинк на месте папки не трогаем: chmod пошёл бы по нему.
    if (lstatSync(paths.attachments).isDirectory()) chmodSync(paths.attachments, 0o700)
  } catch (e) { logger.warn('attachments не создалась', { error: (e as Error).message }) }
  const sweepAttachmentsNow = (): void => {
    try {
      const r = sweepAttachments(paths.attachments, Date.now(), config.attachments.retentionDays === null ? null : config.attachments.retentionDays * 24 * 60 * 60 * 1000)
      if (r.files || r.dirs || r.errors) logger.info('уборка attachments', { ...r })
    } catch (e) { logger.warn('уборка attachments не удалась', { error: (e as Error).message }) }
  }
  sweepAttachmentsNow()
  const attachmentsTimer = setInterval(sweepAttachmentsNow, ATTACHMENTS_SWEEP_MS)
  attachmentsTimer.unref?.()

  checkDisk()
  const diskTimer = setInterval(checkDisk, 60_000)
  diskTimer.unref()

  const scheduleTimer = setInterval(() => {
    try { schedules?.tick() } catch (e) { scheduleError(e) }
  }, 5_000)
  scheduleTimer.unref()

  let stopPromise: Promise<void> | null = null
  const stop = (reason: string, exitCode: 0 | 1 = 0): Promise<void> => {
    if (stopPromise) return stopPromise
    stopping = true
    flows?.suspend()
    clearInterval(scheduleTimer)
    schedules?.close()
    // Уведомление до первого await: процесс ставит общий предел ожидания остановки.
    for (const fn of stoppingHandlers) { try { fn(reason, exitCode) } catch { /* независимые слушатели */ } }
    stopPromise = (async () => {
      let result: 0 | 1 = exitCode
      const cleanup = async (name: string, action: () => unknown): Promise<void> => {
        try { await action() } catch (e) {
          result = 1
          logger.error('этап остановки провалился', { stage: name, error: (e as Error).message })
        }
      }
      logger.info('остановка демона', { reason, exitCode })
      clearInterval(attachmentsTimer)
      clearInterval(pruneTimer)
      clearInterval(diskTimer)
      await cleanup('runtimes', () => runtimes.stop())
      await cleanup('updater', () => updater.stop())
      await cleanup('permissions', () => broker.shutdown('демон останавливается'))
      await cleanup('agents', () => manager.shutdown())
      await cleanup('temporary', async () => {
        try { await temporary.shutdown() } catch { throw new Error('temporary_shutdown_failed') }
        finally { temporaryRoutes.clear() }
      })
      await cleanup('appUpdater', () => appUpdater.stop())
      await cleanup('notifications', () => notifyRunner?.close())
      await cleanup('rules', () => rules.close())
      // Невозможность записать прощальное событие тоже означает аварийный выход.
      await cleanup('journal', () => emit({ sessionId: DAEMON_SESSION, provider: 'pult', kind: 'daemon.stopping', data: { reason, exitCode: result } }))
      for (const conn of [...connections.values()]) {
        await cleanup('subscription', () => conn.subs.dispose({ code: 'daemon_stopping', message: 'демон останавливается' }))
        try { conn.socket.destroy() } catch { /* уже закрыт */ }
      }
      connections.clear()
      await cleanup('live', () => liveChannel.close())
      await cleanup('server', () => new Promise<void>((resolve) => server.close(() => resolve())))
      await cleanup('store', () => store.close())
      // Lock снимается последним: новый процесс не должен удалить наш ещё живой сокет.
      try { unlinkSync(paths.sock) } catch { /* уже нет */ }
      try { unlinkSync(paths.token) } catch { /* уже нет */ }
      await cleanup('lock', () => lock.release())
      logger.info('демон остановлен', { home: paths.home, exitCode: result })
      for (const fn of stoppedHandlers) { try { fn(result) } catch { /* независимые слушатели */ } }
    })()
    return stopPromise
  }

  emit({ sessionId: DAEMON_SESSION, provider: 'pult', kind: 'daemon.started', data: { version: VERSION, pid: process.pid } })
  logger.info('демон слушает', { sock: paths.sock, pid: process.pid, version: VERSION })

  return {
    ok: true,
    daemon: {
      token,
      paths,
      bus,
      store,
      broker,
      askKeys,
      runtimes,
      manager,
      temporary,
      startedAt,
      status,
      emit,
      stop,
      onStopping: (fn) => { stoppingHandlers.push(fn) },
      onStopped: (fn) => { stoppedHandlers.push(fn) },
    },
  }
}
