import { defaultCleanupPrompt, freeDiskText } from './components/DiskSettings.js'
import { parseUserAttachments, reconcileAsyncAnswers } from './model/conversation.js'
import { clearQuestionDraft } from './model/questions.js'
import type { LanguageSetting } from '../../src/i18n/core.js'
import { settleAttachmentDrafts } from './components/useAttachments.js'
import { getLanguage, t as tr } from './lib/i18n.js'
// Окно целиком: связь с демоном, поток событий, запросы к демону и горячие клавиши. Всё, что
// «событие → вид», — в model/*.ts; здесь только провода между мостом, свёрткой и компонентами.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactElement } from 'react'
import type { ConnState, PultBridge, PultEvent } from '../../shell/src/contract.js'
import { errorText, isBridgeError } from './bridge.js'
import { ProjectTree } from './components/ProjectTree.js'
import { CMD, Icon, IS_MAC, Kbd } from './components/common.js'
import { Conversation } from './components/Conversation.js'
import type { SendMode } from './components/Conversation.js'
import { Header } from './components/Header.js'
import { MaintenancePanel } from './components/Maintenance.js'
import { useAppearance } from './useAppearance.js'
import { useProviderUpdates } from './useProviderUpdates.js'
import { providerUpdateCards } from './model/providerUpdates.js'
import { useFlowDecisions, type FlowDecision } from './model/flowDecisions.js'
import { inboxSystemView } from './model/inbox.js'
import { useTemporaryChats } from './useTemporaryChats.js'
import { TemporaryChat } from './components/TemporaryChat.js'
import { temporaryErrorMessage } from './model/temporary.js'
import type { TemporaryIdentity } from '../../src/temporary/types.js'
import { WorkspaceActions, ConversationSummary, modeMenuItems } from './components/WorkspaceChrome.js'
import { FileWorkspace } from './components/FileWorkspace.js'
import { RuntimePanel } from './components/RuntimePanel.js'
import { WorkspaceLayout } from './components/WorkspaceLayout.js'
import type { FileRequest } from './components/FileWorkspace.js'
import { FilePreviewContext } from './model/filePreviewContext.js'
import { ExternalSessions } from './components/ExternalSessions.js'
import { followLink, MdBridgeContext } from './components/Markdown.js'
import { Confirm, DoctorPanel, HotkeysHelp, Inbox, McpServersDialog, RenameDialog } from './components/Panels.js'
import { DraftView } from './components/Draft.js'
import type { DraftFiles, RecentFolder } from './components/Draft.js'
import { SearchDialog } from './components/Search.js'
import { SettingsDialog } from './components/Settings.js'
import { guardFromExits } from './model/netGuard.js'
import { revokeParams } from './model/rules.js'
import type { GuardChange, ModelGuardChange } from './model/netGuard.js'
import { configureParams, confirmNeeded, isNoop, modelWindows, settingsErrorText, settingsParams, shellHasSettings } from './model/sessionSettings.js'
import type { SettingsPick } from './model/sessionSettings.js'
import type { SettingsReply } from './model/newAgent.js'
import type { NewSessionSettings } from '../../src/sessions/settings.js'
import { TaskSchedules } from './components/TaskSchedules.js'
import { ConsentDialog } from './components/Access.js'
import { CONSENT_DIALOG_PROVIDERS, CONSENT_DIALOG_VERSION, isFullLevel } from './model/access.js'
import type { ConsentView } from './model/access.js'
import { UpdateBanner } from './components/UpdateBanner.js'
import { UpdateDialog } from './components/UpdateDialog.js'
import { MemoryDialog } from './components/MemoryDialog.js'
import { memoryAvailability } from './model/memory.js'
import { addDismissed, applyErrorText, checkErrorText, FOCUS_CHECK_STALE_MS, focusCheckWanted, updateBanner, upToDateNote, updateIndicator, windowVersionFromUA } from './model/update.js'
import type { UpdateAction } from './model/update.js'
import type { UpdateStatus } from '../../src/core/rpc.js'
import type { McpListing } from './model/mcp.js'
import { connView } from './lib/conn.js'
import { agentLabel, buildAgents, statusView, waitingCount } from './model/agents.js'
import { blockedProviders, doctorGroups, doctorTone, guardFromDoctor, guardView } from './model/health.js'
import { hotkeyAction, userJumpAllowed } from './model/hotkeys.js'
import { itemForEvent, jumpStep } from './model/search.js'
import type { SearchHit, SearchReply } from './model/search.js'
import type { HotAction } from './model/hotkeys.js'
import { composerApproves, focusedRequest, inboxCounts, inboxList, inboxView, isInboxFilter, pendingBySession, reconcileInbox } from './model/inbox.js'
import type { InboxFilter } from './model/inbox.js'
import { isSnoozed, nextWaiting, pruneSnoozed, snooze, unsnooze, waitingQueue } from './model/queue.js'
import type { Snoozed } from './model/queue.js'
import { linkPrefill } from './model/newAgent.js'
import { createDraft, draftEmpty, draftFromSnapshot, draftSnapshot, draftStartParams, fitEffort, newDraftId, pickApproval, refreshBeforeStart, resolveDraft, withDraftFolder, READINESS_STALE_MS } from './model/draft.js'
import type { DraftChat, DraftEnv, FolderInfo } from './model/draft.js'
import type { DraftNotice } from './components/Draft.js'
import { draftAttachmentSession } from './components/Draft.js'
import { readAttachmentDraft, saveAttachmentDraft } from './model/attachmentDrafts.js'
import { saveDraft } from './model/drafts.js'
import type { DraftStore } from './model/drafts.js'
import type { SavedAttachment } from '../../shell/src/contract.js'
import type { PromptAttachment } from '../../src/core/promptAttachments.js'
import { needsConsent } from './model/access.js'
import type { ApprovalMode } from '../../src/adapters/types.js'
import { armLinkGuard, keysGuarded, swallowsKey } from './lib/linkGuard.js'
import type { NewSessionPrefill } from '../../shell/src/contract.js'
import {
  applyEvents, beginEarlier, beginHydrate, bootState, EMPTY_STATE, failEarlier, failHydrate, finishEarlier, finishHydrate, needsHydrate,
  refreshesAgents, syncStatuses,
} from './model/state.js'
import { EMPTY_THROTTLE, flushThrottle, notificationFor, notifyRules, offerNotice } from './model/notify.js'
import type { Notice, NotifyRules, Throttle } from './model/notify.js'
import type { EventsSnapshot, HistoryPageReply, UiState } from './model/state.js'
import type { ConvItem } from './model/conversation.js'
import { PENDING_SENT_MAX_MS, pendingBubble, pendingConfirmed, willQueue } from './model/pending.js'
import type { QueueEditApi } from './model/queueEdit.js'
import type { PendingSend } from './model/pending.js'
import type { AgentRecord, DaemonStatus, DoctorReport, PendingPermission } from './model/types.js'
import type { ProviderCatalog } from './model/types.js'
import type { FilePathSource } from './model/paths.js'
import type { SlashListing } from './model/slash.js'
import { isQuestionTool } from './model/questions.js'
import { applyPhaseFrame, EMPTY_PHASES, LIVE_CURSOR_BASE } from './model/phase.js'
import type { PhaseMap } from './model/phase.js'
import type { SessionContext } from './model/context.js'
import { closeTab, groupByProject, openTab, projectName, pruneTabs } from './model/projects.js'
import type { PinnedProject } from './model/projects.js'
import { plural } from './lib/ru.js'

declare global {
  interface Window {
    /** Только при PULT_TEST=1: e2e читает отсюда, что окно приняло. */
    __pultDebug?: { eventIds(): number[]; connLog(): Array<{ state: ConnState['state']; at: number }>; bootCursor(): number | null }
  }
}

type SessionPanel = { kind: 'files'; expanded: boolean } | { kind: 'runtime' }

function sessionPanelKey(session: { name: string; createdAt?: string }): string {
  return `${session.name}:${session.createdAt ?? ''}`
}

type Modal = null | { type: 'maintenance' } | { type: 'external' } | { type: 'doctor' } | { type: 'mcp' } | { type: 'stop'; name: string } | { type: 'rm'; name: string } | { type: 'hide'; path: string; sessions: readonly string[]; busy: readonly string[] } | { type: 'rename'; name: string } | { type: 'help' } | { type: 'search' }
  | { type: 'update'; fromSettings?: true }
  | { type: 'memory'; fromSettings?: true }
  | { type: 'discard-draft'; id: string }
  | { type: 'temporary-end'; identity: TemporaryIdentity }
  | { type: 'settings'; section?: import('./components/Settings.js').SettingsSection } | { type: 'configure'; name: string; pick: SettingsPick; reason: 'misfit'; text?: string }
  /** Шаг A: полный доступ без согласия — один диалог на всё время; после «Разрешить» смена уходит сама. */
  | { type: 'consent'; name: string; pick: SettingsPick }
  /** Шаг B: полный доступ в черновике без согласия — тот же диалог; после «Разрешить» уровень встаёт в черновик. */
  | { type: 'consent-draft'; id: string; approval: ApprovalMode }

/** Хранилище окна для полей ввода чатов и вложений черновиков (тот же `localStorage`, что у Conversation). */
const draftsStore: DraftStore = {
  get: (k) => { try { return window.localStorage.getItem(k) } catch { return null } },
  set: (k, v) => { try { window.localStorage.setItem(k, v) } catch { /* хранилище недоступно */ } },
}
const attachmentStore = draftsStore

const store = {
  get(k: string): string | null { try { return window.localStorage.getItem(k) } catch { return null } },
  set(k: string, v: string): void { try { window.localStorage.setItem(k, v) } catch { /* хранилище недоступно — не страшно */ } },
  /** Список строк (вкладки, свёрнутые проекты); мусор в хранилище — пустой список. */
  list(k: string): string[] {
    try { const v = JSON.parse(this.get(k) ?? '[]') as unknown; return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [] } catch { return [] }
  },
}

/** Переход из поиска, который за это время не дошёл до ленты (история не грузится, элемента нет), — брошен. */
const JUMP_TIMEOUT_MS = 30_000

// При открытии чата строим только свежий участок ленты. Ранние страницы сохраняют обычный бюджет.
const INITIAL_HISTORY_BYTES = 256 * 1024

/** Лента сессии с ранними страницами истории впереди (model/state.ts finishEarlier). */
function withEarlier(ui: UiState, name: string): readonly ConvItem[] {
  return joinEarlier(ui.sessions[name]?.conv.items ?? [], ui.earlier[name]?.items)
}

function joinEarlier(items: readonly ConvItem[], early: readonly ConvItem[] | undefined): readonly ConvItem[] {
  return reconcileAsyncAnswers(early && early.length ? [...early, ...items] : items)
}

export function Console({ bridge }: { bridge: PultBridge }): ReactElement {
  const { appearance, setAppearance } = useAppearance()
  const [mobile, setMobile] = useState(() => window.innerWidth <= 760)
  const [flowView, setFlowView] = useState<'unopened' | 'active' | 'background'>('unopened')
  const [schedulesOpen, setSchedulesOpen] = useState(false)
  const flowsActive = flowView === 'active' && !schedulesOpen
  const flowFrame = useRef<HTMLIFrameElement>(null)
  const showConversation = useCallback((): void => { setSchedulesOpen(false); setFlowView(v => v === 'active' ? 'background' : v) }, [])
  const [mobileNavOpen, setMobileNavOpen] = useState(false)
  useEffect(() => { const update = (): void => setMobile(window.innerWidth <= 760); window.addEventListener('resize', update); return () => window.removeEventListener('resize', update) }, [])
  const [conn, setConn] = useState<ConnState>({ state: 'connecting', attempt: 0 })
  useEffect(() => {
    if (conn.state === 'up') flowFrame.current?.contentWindow?.postMessage({ type: 'pult:flow-connected' }, '*')
  }, [conn.state])
  const flowDecisions = useFlowDecisions(conn.state === 'up')
  const pendingFlowAttempt = useRef<Pick<FlowDecision, 'runId' | 'attemptId'> | null>(null)
  const temporaryChats = useTemporaryChats(bridge, conn.state === 'up')
  const [ui, setUi] = useState<UiState>(EMPTY_STATE)
  // 0.3.5: фазы ходов из живого канала демона (кадры `turn.phase` мимо журнала).
  const [phases, setPhases] = useState<PhaseMap>(EMPTY_PHASES)
  const [records, setRecords] = useState<AgentRecord[]>([])
  // Имя → подпись (название или само имя): и «знаком ли агент окну», и текст уведомлений.
  const known = useRef<Map<string, string>>(new Map())
  useEffect(() => { known.current = new Map(records.map((r) => [r.name, agentLabel(r)])) }, [records])
  const [status, setStatus] = useState<DaemonStatus | null>(null)
  const [statusAt, setStatusAt] = useState(0)
  const [doctor, setDoctor] = useState<{ report: DoctorReport | null; loading: boolean; error: string | null }>({ report: null, loading: false, error: null })
  const [now, setNow] = useState(() => Date.now())
  const [selected, setSelected] = useState<string | null>(() => store.get('pult.selected'))
  // Вкладки открытых сессий (порядок — порядок открытия) и свёрнутые проекты: переживают перезапуск окна.
  const [tabs, setTabs] = useState<string[]>(() => { const t = store.list('pult.tabs'); const s = store.get('pult.selected'); return s ? openTab(t, s) : t })
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set(store.list('pult.collapsed')))
  const [projects, setProjects] = useState<PinnedProject[]>([])
  const [loaded, setLoaded] = useState(false)
  const [sidebarHidden, setSidebarHidden] = useState(() => store.get('pult.sidebarHidden') === '1')
  useEffect(() => { store.set('pult.sidebarHidden', sidebarHidden ? '1' : '0') }, [sidebarHidden])
  const [inboxOpen, setInboxOpen] = useState<boolean>(() => store.get('pult.inbox') === '1')
  const [sessionPanels, setSessionPanels] = useState<Record<string, SessionPanel>>({})
  const setSessionPanel = useCallback((session: { name: string; createdAt?: string }, panel: SessionPanel | null): void => {
    const key = sessionPanelKey(session)
    setSessionPanels((panels) => {
      if (panel) return { ...panels, [key]: panel }
      if (!panels[key]) return panels
      const next = { ...panels }
      delete next[key]
      return next
    })
  }, [])
  const [runtimeRequests, setRuntimeRequests] = useState<ReadonlySet<string>>(() => new Set())
  const requestRuntimePanel = useCallback((sessionId: string): void => {
    setRuntimeRequests((pending) => pending.has(sessionId) ? pending : new Set(pending).add(sessionId))
  }, [])
  const [fileRequest, setFileRequest] = useState<FileRequest | null>(null)
  const [inboxFilter, setInboxFilter] = useState<InboxFilter>(() => { const f = store.get('pult.inboxFilter'); return isInboxFilter(f) ? f : 'all' })
  // M8c: плашка обновления. Скрытая крестиком версия помнится до следующей; версия окна — из user agent.
  // Скрытые крестиком «Доступна X» и «не встало» — списком: скрыть одно не должно воскрешать другое.
  const [updDismissed, setUpdDismissed] = useState<string[]>(() => store.list('pult.updateDismissed'))
  const [updBusy, setUpdBusy] = useState(false)
  // «Настройки» → «Обновления»: идёт ли «Проверить сейчас», чем кончился сам вызов, отказ «Обновить» оттуда.
  const [updCheck, setUpdCheck] = useState<{ checking: boolean; error: string | null; applyError: string | null }>({ checking: false, error: null, applyError: null })
  // Короткая плашка «Установлена последняя версия (X)» после ручной проверки, которой нечего ставить.
  const [updNote, setUpdNote] = useState<string | null>(null)
  const updNoteTimer = useRef<number | null>(null)
  useEffect(() => () => { if (updNoteTimer.current !== null) clearTimeout(updNoteTimer.current) }, [])
  const windowVersion = useMemo(() => windowVersionFromUA(typeof navigator !== 'undefined' ? navigator.userAgent : null), [])
  // О2: отложенные ⌃⌘L (только в окне) и «Повторить» в пути.
  const [snoozed, setSnoozed] = useState<Snoozed>({})
  const [retrying, setRetrying] = useState<Set<string>>(() => new Set())
  // Окно перед глазами: видно и в фокусе. Только тогда показ сессии считается «прочитал».
  const [windowActive, setWindowActive] = useState(() => document.visibilityState === 'visible' && document.hasFocus())
  const [modal, setModal] = useState<Modal>(null)
  const [memoryOpened, setMemoryOpened] = useState(false)
  // --- шаг B: черновики нового чата (design/2026-11-02-quick-start §3.1–§3.3) ------------------------------------
  // Черновик открывается вместо разговора: ⌘N, «Новый чат», «+» у проекта, ссылка `pult://new`. Пустой при уходе
  // исчезает; с текстом — живёт у демона (`draft.*`, файл на черновик, compare-and-set по `rev`, владелец — это окно).
  const [drafts, setDrafts] = useState<DraftChat[]>([])
  const draftsRef = useRef<DraftChat[]>([])
  draftsRef.current = drafts
  const [activeDraft, setActiveDraft] = useState<string | null>(null)
  const activeDraftRef = useRef<string | null>(null)
  activeDraftRef.current = activeDraft
  const [draftState, setDraftState] = useState<Record<string, { sending: boolean; error: DraftNotice | null }>>({})
  const draftStateRef = useRef(draftState)
  draftStateRef.current = draftState
  /** Черновики, которые отправили или удалили в другом окне: здесь — копия, сама она у демона не пишется (ревью Codex 9). */
  const [goneDrafts, setGoneDrafts] = useState<ReadonlySet<string>>(() => new Set())
  /** ⌘N на уже открытом пустом черновике закрывает его меню (§3.5, ревью m13). */
  const [draftMenuReset, setDraftMenuReset] = useState(0)
  /** Вложения, уже переложенные в папку сессии под выданное имя: повтор не копирует их второй раз (ревью m7). */
  const finalized = useRef(new Map<string, { name: string; items: SavedAttachment[] }>())
  /** Черновики, которые держит другое окно (пульс свежий): «Забрать». */
  const [foreignDrafts, setForeignDrafts] = useState<ReadonlySet<string>>(() => new Set())
  /** Черновики из ссылки: поле не берёт фокус (окно всплыло без спроса). */
  const [quietDrafts, setQuietDrafts] = useState<ReadonlySet<string>>(() => new Set())
  const [folderInfo, setFolderInfo] = useState<Record<string, FolderInfo>>({})
  const [recent, setRecent] = useState<RecentFolder[] | null>(null)
  /** Демон и оболочка знают `draft.*`; старая оболочка — черновики только в памяти окна. */
  const draftsRemote = useRef(true)
  const draftPuts = useRef(new Map<string, { discarded: boolean }>())
  /**
   * Окно — владелец своих черновиков у демона. id свой у каждого окна (ревью Codex 8): `sessionStorage` переживает
   * перезагрузку страницы, но не делится между окнами. Новое окно видит черновики прежнего «открытыми в другом окне»,
   * пока не протух пульс (30 с), — «Забрать» снимает это сразу.
   */
  const windowId = useMemo(() => {
    const fresh = `w${Math.random().toString(36).slice(2, 14)}`
    try {
      const have = window.sessionStorage.getItem('pult.windowId')
      if (have && /^[A-Za-z0-9_-]{1,64}$/.test(have)) return have
      window.sessionStorage.setItem('pult.windowId', fresh)
    } catch { /* хранилище недоступно — id на эту загрузку */ }
    return fresh
  }, [])
  /** Уйти из черновика: открытый пустой черновик исчезает (§3.2). */
  const leaveDraft = useCallback((): void => {
    const id = activeDraftRef.current
    setActiveDraft(null)
    if (id) setDrafts((ds) => ds.filter((x) => x.id !== id || !draftEmpty(x)))
  }, [])
  const [focusChosen, setFocusChosen] = useState<string | null>(null)
  const [hiddenParent, setHiddenParent] = useState<string | null>(null)
  const onParentVisibility = useCallback((name: string, visible: boolean): void => {
    setHiddenParent((before) => visible ? (before === name ? null : before) : name)
  }, [])
  const [permBusy, setPermBusy] = useState<Set<string>>(() => new Set())
  const [send, setSend] = useState<{ sending: boolean; error: string | null }>({ sending: false, error: null })
  // M8e: реплика «отправляется…» — поле уже пустое, демон ещё не подтвердил (model/pending.ts).
  const [outgoing, setOutgoing] = useState<PendingSend | null>(null)
  /** Отправка из поля, чей ход вернёт строку чата в виду в списке (не очередь): см. `ProjectTree.revealSend`. */
  const [revealSend, setRevealSend] = useState<{ name: string; id: number } | null>(null)
  const pendingSeq = useRef(0)
  const [bannerError, setBannerError] = useState<string | null>(null)
  const [starting, setStarting] = useState(false)
  const [copied, setCopied] = useState<string | null>(null)
  const [providers, setProviders] = useState<ProviderCatalog | null>(null)
  const [providersChecking, setProvidersChecking] = useState(false)
  // О3: «MCP-серверы» — ответ `mcp.list` и запись выбора.
  const [mcp, setMcp] = useState<{ listing: McpListing | null; loading: boolean; error: string | null; saving: boolean }>(
    { listing: null, loading: false, error: null, saving: false })
  // M8f: умолчания и последний выбор «+ Сессия» (`settings.get`); null — старый демон или оболочка.
  const [settings, setSettings] = useState<SettingsReply | null>(null)
  const [settingsTried, setSettingsTried] = useState(false)

  // Отладочный журнал — мимо React: e2e сверяет порядок и отсутствие повторов по КАЖДОМУ
  // доставленному кадру и моменты смены связи, а не то, что успело отрисоваться.
  const debug = useRef({ ids: [] as number[], conn: [] as Array<{ state: ConnState['state']; at: number }>, boot: null as number | null })
  useEffect(() => {
    if (!bridge.testMode) return
    const d = debug.current
    window.__pultDebug = { eventIds: () => [...d.ids], connLog: () => [...d.conn], bootCursor: () => d.boot }
    return () => { delete window.__pultDebug }
  }, [bridge])

  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 15_000); return () => clearInterval(t) }, [])
  useEffect(() => { if (selected) store.set('pult.selected', selected) }, [selected])
  useEffect(() => { store.set('pult.tabs', JSON.stringify(tabs)) }, [tabs])
  useEffect(() => { store.set('pult.collapsed', JSON.stringify([...collapsed])) }, [collapsed])
  /** Открыть сессию: вкладка (если её нет) и активная. Сюда ведут дерево, уведомления, ⌘1…9, импорт. */
  const select = useCallback((name: string): void => {
    showConversation()
    temporaryChats.activate(null)
    leaveDraft()
    setTabs((t) => openTab(t, name))
    setSelected(name)
    setMobileNavOpen(false)
    // Пришёл к сессии сам (клик, вкладка, ⌘⌥L, уведомление) — она больше не отложена (О2, ⌃⌘L).
    setSnoozed((s) => unsnooze(s, name))
  }, [leaveDraft, temporaryChats.activate, showConversation])
  useEffect(() => { store.set('pult.inbox', inboxOpen ? '1' : '0') }, [inboxOpen])
  useEffect(() => { store.set('pult.inboxFilter', inboxFilter) }, [inboxFilter])
  useEffect(() => {
    const upd = (): void => setWindowActive(document.visibilityState === 'visible' && document.hasFocus())
    window.addEventListener('focus', upd)
    window.addEventListener('blur', upd)
    document.addEventListener('visibilitychange', upd)
    return () => { window.removeEventListener('focus', upd); window.removeEventListener('blur', upd); document.removeEventListener('visibilitychange', upd) }
  }, [])

  // --- запросы к демону ------------------------------------------------------------
  const refreshAgents = useCallback(async (): Promise<void> => {
    try {
      const r = (await bridge.call('agent.list')) as { sessions: AgentRecord[] }
      setRecords(r.sessions)
      setLoaded(true)
      setUi((s) => syncStatuses(s, r.sessions))
    } catch { /* связь упала — придёт новое состояние */ }
  }, [bridge])

  // Старая оболочка `project.*` не пропускает — дерево тогда строится из одних папок сессий.
  const refreshProjects = useCallback(async (): Promise<void> => {
    try {
      const r = (await bridge.call('project.list')) as { projects: PinnedProject[] }
      setProjects(r.projects)
    } catch { /* нет метода или связи — неявные проекты всё равно видны */ }
  }, [bridge])

  const refreshPerms = useCallback(async (): Promise<void> => {
    const askedAt = new Date().toISOString()
    try {
      const r = (await bridge.call('perm.list')) as { pending: PendingPermission[] }
      setUi((s) => { const inbox = reconcileInbox(s.inbox, r.pending, askedAt); return inbox === s.inbox ? s : { ...s, inbox } })
    } catch { /* см. выше */ }
  }, [bridge])

  const statusRef = useRef<DaemonStatus | null>(null)
  useEffect(() => { statusRef.current = status }, [status])
  /** Свежий статус канала — сразу в `daemon.status.update`: плашка и «Настройки» видят его без опроса. */
  const putUpdate = useCallback((u: UpdateStatus): void => { setStatus((s) => (s ? { ...s, update: u } : s)) }, [])
  // Снимок статуса застал проверку канала («Проверяю…») — переспросить через секунду, а не ждать опроса раз в 15 с.
  const refreshStatusRef = useRef<(() => Promise<void>) | null>(null)
  const updChecking = status?.update?.checking === true
  // Poll local progress once a second while moving; closing the dialog keeps the footer current.
  const upd = status?.update
  const updMoving = upd?.staged?.state === 'downloading' || upd?.apply.state === 'waiting' || upd?.apply.state === 'applying' || (upd?.continuing ?? null) !== null || (upd?.app?.applying ?? null) !== null
  useEffect(() => {
    if (conn.state !== 'up' || (!updChecking && !updMoving)) return
    const t = window.setTimeout(() => { void refreshStatusRef.current?.() }, 1_000)
    return () => clearTimeout(t)
  }, [updChecking, updMoving, status, conn.state])
  // Download progress and the ordinary status timer share one local request, never parallel polling.
  const statusInFlight = useRef<Promise<void> | null>(null)
  const refreshStatus = useCallback((): Promise<void> => {
    if (statusInFlight.current) return statusInFlight.current
    const request = (async () => {
      try {
        const st = (await bridge.call('daemon.status')) as DaemonStatus
        setStatus(st)
        setStatusAt(Date.now())
      } catch { /* connection state explains an unavailable daemon */ }
      finally { statusInFlight.current = null }
    })()
    statusInFlight.current = request
    return request
  }, [bridge])

  refreshStatusRef.current = refreshStatus
  const providerUpdates = useProviderUpdates(bridge, status, conn.state === 'up', refreshStatus)
  const runDoctor = useCallback(async (): Promise<void> => {
    setDoctor((d) => ({ ...d, loading: true, error: null }))
    try {
      const report = (conn.state !== 'up' && bridge.runDoctor
        ? await bridge.runDoctor()
        : await bridge.call('doctor.run', { net: true, locale: getLanguage() })) as DoctorReport
      setDoctor({ report, loading: false, error: null })
    } catch (e) {
      setDoctor((d) => ({ ...d, loading: false, error: errorText(e) }))
    }
  }, [bridge, conn.state])
  // Пути файлов для поля реплики (⌘V из Finder, перетаскивание). Старая оболочка мост не знает — поле как раньше.
  // Окно 0.1.16 ещё и сохраняет картинку из буфера (`clipboardImage.save`); у старого метода нет — ⌘V на картинке
  // подсказывает обновить окно.
  const filePaths = useMemo<FilePathSource | null>(() => {
    const { clipboardFilePaths, pathsForFiles, clipboardImage, attachments } = bridge
    if (!clipboardFilePaths || !pathsForFiles) return null
    return {
      clipboard: () => clipboardFilePaths(),
      ...(attachments ? { attachments } : {}),
      files: (f) => pathsForFiles(f),
      ...(clipboardImage && typeof clipboardImage.save === 'function' ? { image: (session: string) => clipboardImage.save(session) } : {}),
    }
  }, [bridge])
  // «/» в поле ввода (docs/19): скиллы и команды папки чата у демона. Старая оболочка отвечает `method_not_allowed` —
  // меню говорит «после обновления».
  const draftDirty = useRef<Record<string, boolean>>({})
  const draftCommands = useCallback((provider: string, scope: string, cwd: string | null, force?: boolean): Promise<SlashListing> =>
    bridge.call('agent.commands', { provider, ...(scope === 'general' ? { scope } : { cwd }), ...(force ? { force: true } : {}) }) as Promise<SlashListing>, [bridge])
  const slashCommands = useCallback((name: string, force?: boolean): Promise<SlashListing> =>
    bridge.call('agent.commands', { name, ...(force ? { force: true } : {}) }) as Promise<SlashListing>, [bridge])
  const refreshSettings = useCallback(async (): Promise<void> => {
    try { setSettings(await bridge.call('settings.get') as SettingsReply) } catch { /* старый демон или оболочка — черновик на встроенных умолчаниях */ }
    finally { setSettingsTried(true) }
  }, [bridge])
  useEffect(() => {
    if (conn.state !== 'up') return
    let alive = true
    const refreshDisk = async () => {
      try {
        const r = await bridge.call('settings.get') as SettingsReply
        if (alive) setSettings(cur => cur ? { ...cur, ...(r.disk ? { disk: r.disk } : {}) } : r)
      } catch {
        if (alive) setSettings(cur => cur?.disk ? { ...cur, disk: { ...cur.disk, status: { ...cur.disk.status, state: 'unknown', freeBytes: null } } } : cur)
      }
    }
    void refreshDisk()
    const timer = setInterval(() => void refreshDisk(), 60_000)
    return () => { alive = false; clearInterval(timer) }
  }, [bridge, conn.state])
  const cleanupDraft = useRef<{ id: string; text: string } | null>(null)
  const checkProviders = useCallback(async (): Promise<void> => {
    setProvidersChecking(true)
    try { setProviders(await bridge.call('providers.check') as ProviderCatalog) }
    catch (e) { setBannerError(errorText(e)) }
    finally { setProvidersChecking(false) }
  }, [bridge])

  // «Настройки» открылись — перечитать (правило стража могли сменить из терминала): диалог встанет на свежее.
  useEffect(() => {
    const open = (e: Event): void => { if ((e as CustomEvent).detail === 'voice') setModal({ type: 'settings', section: 'voice' }) }
    window.addEventListener('pult:settings', open)
    return () => window.removeEventListener('pult:settings', open)
  }, [])
  const settingsOpen = modal?.type === 'settings' || ((modal?.type === 'update' || modal?.type === 'memory') && modal.fromSettings === true)
  useEffect(() => { if (settingsOpen) void refreshSettings() }, [settingsOpen, refreshSettings])

  const refreshTimer = useRef<number | null>(null)
  const scheduleRefresh = useCallback((): void => {
    if (refreshTimer.current !== null) return
    refreshTimer.current = window.setTimeout(() => {
      refreshTimer.current = null
      void refreshAgents()
      void refreshStatus()
    }, 150)
  }, [refreshAgents, refreshStatus])
  useEffect(() => () => { if (refreshTimer.current !== null) clearTimeout(refreshTimer.current) }, [])

  // --- связь и поток событий -------------------------------------------------------
  // --- уведомления (О2): правила из `daemon.status.notify`, предел пачки — model/notify.ts ---------
  const rules = useRef<NotifyRules>(notifyRules(null))
  useEffect(() => { rules.current = notifyRules(status?.notify) }, [status])
  const throttle = useRef<Throttle>(EMPTY_THROTTLE)
  const flushTimer = useRef<number | null>(null)
  useEffect(() => () => { if (flushTimer.current !== null) clearTimeout(flushTimer.current) }, [])
  const showNotice = useCallback((n: Notice): void => {
    bridge.notify(n.title, n.body, n.target, n.kind, { sound: rules.current.sound }).catch(() => { /* уведомление — не обязанность */ })
  }, [bridge])
  const notify = useCallback((n: Notice): void => {
    // Окно в фокусе — человек и так смотрит на Пульт (оболочка проверит ещё раз). В счёт пачки не идёт.
    if (document.hasFocus()) return
    const r = offerNotice(throttle.current, n, Date.now())
    throttle.current = r.t
    if (r.show) { showNotice(n); return }
    if (r.flushAt === null || flushTimer.current !== null) return
    flushTimer.current = window.setTimeout(() => {
      flushTimer.current = null
      const f = flushThrottle(throttle.current, Date.now())
      throttle.current = f.t
      if (f.summary && !document.hasFocus()) showNotice(f.summary)
    }, Math.max(0, r.flushAt - Date.now()))
  }, [showNotice])

  useEffect(() => bridge.onConnection((s) => {
    debug.current.conn.push({ state: s.state, at: Date.now() })
    setConn(s)
  }), [bridge])

  useEffect(() => {
    if (conn.state !== 'up') { setStatus(null); return }
    void refreshStatus()
    void refreshAgents()
    void refreshPerms()
    void runDoctor()
    void checkProviders()
    void refreshProjects()
    void refreshSettings()
    const t = setInterval(() => { void refreshStatus() }, 15_000)
    // `agent.start` события не пишет (session.started — это init самого CLI на первом ходу):
    // агент, заведённый из терминала, окно узнаёт опросом списка.
    const a = setInterval(() => { void refreshAgents() }, 4_000)
    return () => { clearInterval(t); clearInterval(a) }
  }, [conn, refreshStatus, refreshAgents, refreshPerms, runDoctor, checkProviders, refreshProjects, refreshSettings])
  useEffect(() => {
    const refresh = (): void => {
      if (document.visibilityState === 'hidden') return
      setNow(Date.now())
      void refreshStatus(); void refreshAgents(); void refreshPerms(); void refreshProjects()
      // Окно вернулось, а канал давно не проверяли — попросить демона. Решает он: автопроверка включена,
      // не чаще раза в 10 минут на всех. Старая оболочка (без update.check) молча откажет.
      if (focusCheckWanted(statusRef.current?.update, Date.now())) {
        bridge.call('update.check', { ifOlderThanMs: FOCUS_CHECK_STALE_MS }).then((u) => { putUpdate(u as UpdateStatus); void refreshStatus() }, () => { /* не вышло — опрос статуса покажет */ })
      }
    }
    window.addEventListener('focus', refresh)
    document.addEventListener('visibilitychange', refresh)
    return () => { window.removeEventListener('focus', refresh); document.removeEventListener('visibilitychange', refresh) }
  }, [bridge, putUpdate, refreshStatus, refreshAgents, refreshPerms, refreshProjects])

  // Старт без доигрывания журнала (0.2.19, model/state.ts): снимок, когда связь поднялась, —
  // и поток с его курсора. Снимок ложится ПОВЕРХ того, что уже пришло из `perm.list`/`agent.list`.
  // Метода нет (старая оболочка: method_not_allowed, старый демон: not_found) — прежний путь,
  // доигрывание с нуля. Прочий отказ (таймаут, рестарт демона) — повтор через 2 с: иначе окно до
  // конца жизни сидело бы на 18-мегабайтном доигрывании из-за одной осечки.
  const [bootSince, setBootSince] = useState<number | null>(null)
  const [bootTry, setBootTry] = useState(0)
  useEffect(() => {
    if (bootSince !== null || conn.state !== 'up') return
    let gone = false
    let retry: number | null = null
    bridge.call('events.snapshot').then(
      (r) => {
        if (gone) return
        const snap = r as EventsSnapshot
        setUi((s) => bootState(snap, s))
        setBootSince(snap.cursor)
      },
      (e: unknown) => {
        if (gone) return
        if (isBridgeError(e) && (e.code === 'method_not_allowed' || e.code === 'not_found')) setBootSince(0)
        else retry = window.setTimeout(() => setBootTry((n) => n + 1), 2000)
      },
    )
    return () => { gone = true; if (retry !== null) clearTimeout(retry) }
  }, [bridge, conn, bootSince, bootTry])

  useEffect(() => {
    if (bootSince === null) return
    debug.current.boot = bootSince
    const queue: PultEvent[] = []
    let timer: number | null = null
    const flush = (): void => {
      timer = null
      const evs = queue.splice(0)
      if (!evs.length) return
      for (const e of evs) {
        if (e.kind === 'permission.resolved' && typeof e.data['id'] === 'string') clearQuestionDraft(e.data['id'])
        if (e.kind === 'message.user' && typeof e.data['questionId'] === 'number') clearQuestionDraft(`${e.sessionId}:async:${e.data['questionId']}`)
      }
      setUi((s) => applyEvents(s, evs))
      if (evs.some((e) => refreshesAgents(e) || (e.sessionId !== 'daemon' && !known.current.has(e.sessionId)))) scheduleRefresh()
      const t = Date.now()
      const minTurnMs = rules.current.minTurnSeconds * 1000
      for (const ev of evs) {
        const n = notificationFor(ev, t, known.current.get(ev.sessionId), { minTurnMs })
        if (n) notify(n)
      }
    }
    const off = bridge.subscribe(bootSince, (ev) => {
      debug.current.ids.push(ev.id)
      if (ev.kind === 'runtime.changed' && (ev.data['state'] === 'attached' || ev.data['state'] === 'setup')) {
        requestRuntimePanel(ev.sessionId)
      }
      queue.push(ev)
      // Пачкой: доигрывание истории — сотни кадров, перерисовка на каждый — лишняя работа.
      if (timer === null) timer = window.setTimeout(flush, 24)
    })
    return () => { off(); if (timer !== null) clearTimeout(timer) }
  }, [bridge, scheduleRefresh, bootSince, notify, requestRuntimePanel])

  // 0.3.5: живой канал фаз хода — отдельная подписка с курсором от LIVE_CURSOR_BASE (src/sessions/turnPhase.ts).
  // Журнал по ней не идёт; первый кадр — `reset`, следом текущие фазы, дальше перемены (не чаще ~7 в секунду на
  // сессию). Рестарт демона оболочка переживает сама: переподписка с последним номером, демон снова шлёт `reset`.
  // Старый демон таких кадров не знает — карта просто пустая, строки фазы нет.
  useEffect(() => {
    const off = bridge.subscribe(LIVE_CURSOR_BASE, (ev) => { setPhases((m) => applyPhaseFrame(m, ev)) })
    return () => { off() }
  }, [bridge])
  // Связь упала — фазы устарели; поднимется — придут заново с `reset`.
  useEffect(() => { if (conn.state !== 'up') setPhases(EMPTY_PHASES) }, [conn.state])

  // Ссылка `pult://session/<имя>` на сессию, которой нет, — строка в шапке, а не молчание. Пока список
  // не пришёл (холодный старт по ссылке), судить рано: переход как есть, лишняя вкладка уйдёт сама.
  const loadedRef = useRef(false)
  useEffect(() => { loadedRef.current = loaded }, [loaded])
  const modalRef = useRef<Modal>(null)
  useEffect(() => { modalRef.current = modal }, [modal])
  const openDraftRef = useRef<(cwd: string | null, link?: NewSessionPrefill) => void>(() => {})
  useEffect(() => bridge.onNavigate((t) => {
    if (t.runtime && t.sessionId) {
      requestRuntimePanel(t.sessionId)
      void refreshAgents()
      return
    }
    if (t.link) {
      // Окно всплыло по чужой ссылке, а человек, возможно, печатал в другом приложении: фокус —
      // ни в одно поле, клавиши полсекунды глотаются, поле ввода сессии из ссылки фокус не берёт.
      armLinkGuard(Date.now(), t.sessionId)
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
    }
    // `pult://new` (О3, шаг B §3.1): черновик `origin: link` с подставленными полями — сам он не отправляется никогда.
    // Открытый черновик ссылка не перезаписывает, а заводит новый; чужой модал её не отвергает (закрывается), кроме
    // вопроса о полном доступе — там баннер. Старая оболочка `newSession` не шлёт — эта ветка у неё не срабатывает.
    const prefill = t.newSession !== undefined ? linkPrefill(t.newSession) : null
    if (prefill) {
      const m = modalRef.current?.type
      if (m === 'consent' || m === 'consent-draft') {
        setBannerError(tr('Пришла ссылка pult:// — сначала ответь на вопрос о полном доступе, потом открой ссылку снова'))
        return
      }
      setModal(null)
      openDraftRef.current(prefill.pathRejected ? null : prefill.path ?? null, prefill)
      return
    }
    if (t.sessionId) {
      if (loadedRef.current && !known.current.has(t.sessionId)) setBannerError(tr`Сессии ${t.sessionId} нет — ссылка устарела или с опечаткой`)
      else select(t.sessionId)
    }
    if (t.permId || t.inbox) setInboxOpen(true)
    if (t.permId) setFocusChosen(t.permId)
  }), [bridge, select, refreshAgents, requestRuntimePanel])
  // Окно защиты после ссылки: Enter, ⌘Enter и буквы не доходят ни до горячих клавиш, ни до полей.
  // Ловим на window в фазе захвата — раньше любых обработчиков React и поля ввода.
  useEffect(() => {
    const guard = (e: KeyboardEvent): void => {
      if (!keysGuarded(Date.now()) || !swallowsKey(e.key)) return
      e.preventDefault()
      e.stopImmediatePropagation()
    }
    window.addEventListener('keydown', guard, true)
    window.addEventListener('keypress', guard, true)
    return () => { window.removeEventListener('keydown', guard, true); window.removeEventListener('keypress', guard, true) }
  }, [])

  // --- вид ---------------------------------------------------------------------------
  const pending = useMemo(() => pendingBySession(ui.inbox), [ui.inbox])
  const agents = useMemo(() => {
    const live: Record<string, { status?: AgentRecord['lastStatus']; lastTs?: string; lastTurnTs?: string; pending: number; context?: SessionContext; phase?: PhaseMap[string] }> = {}
    for (const r of records) {
      const s = ui.sessions[r.name]
      const ph = phases[r.name]
      live[r.name] = { ...(s ? { status: s.status, lastTs: s.lastTs, ...(s.lastTurnTs ? { lastTurnTs: s.lastTurnTs } : {}), ...(s.background ? { background: s.background } : {}) } : {}), ...(s?.context ? { context: s.context } : {}), pending: pending[r.name] ?? 0, ...(ph ? { phase: ph } : {}) }
    }
    return buildAgents(records, live)
  }, [records, ui.sessions, pending, phases])
  // Удалённые сессии уходят из вкладок — но только после первого `agent.list`, иначе пустой
  // список на старте стёр бы сохранённые вкладки.
  useEffect(() => { if (loaded) setTabs((t) => { const n = pruneTabs(t, new Set(records.map((r) => r.name))); return n.length === t.length ? t : n }) }, [records, loaded])
  const groups = useMemo(() => groupByProject(projects, agents), [projects, agents])
  const archivedViews = useMemo(() => agents.filter((a) => a.archived), [agents])
  const tabViews = useMemo(() => tabs.flatMap((n) => agents.filter((a) => a.name === n)), [tabs, agents])
  // Черновик открыт — разговора на экране нет: шапка, файлы и «прочитал» его не касаются.
  const draft = !schedulesOpen && !flowsActive && !temporaryChats.activeId && activeDraft ? drafts.find((d) => d.id === activeDraft) ?? null : null
  const current = schedulesOpen || flowsActive || temporaryChats.activeId || draft ? null : agents.find((a) => a.name === selected && tabs.includes(a.name)) ?? tabViews[0] ?? null
  // A tool can attach before agent.list includes its chat. Remember the panel for that chat
  // and only select it when there is no workspace open yet.
  useEffect(() => {
    if (!runtimeRequests.size) return
    const ready = records.filter((record) => runtimeRequests.has(record.name))
    if (!ready.length) return
    for (const session of ready) setSessionPanel(session, { kind: 'runtime' })
    if (!selected && !tabs.length && !activeDraft && !temporaryChats.activeId && !schedulesOpen && !flowsActive && !inboxOpen && !modal) {
      select(ready[0]!.name)
    }
    setRuntimeRequests((pending) => {
      const remaining = new Set(pending)
      for (const session of ready) remaining.delete(session.name)
      return remaining
    })
  }, [runtimeRequests, records, select, setSessionPanel, selected, tabs, activeDraft, temporaryChats.activeId, schedulesOpen, flowsActive, inboxOpen, modal])
  const panel = current ? sessionPanels[sessionPanelKey(current)] : undefined
  const filesOpen = !inboxOpen && panel?.kind === 'files'
  const runtimeOpen = !inboxOpen && panel?.kind === 'runtime'
  const filesExpanded = panel?.kind === 'files' && panel.expanded
  useEffect(() => {
    if (!current || !filesOpen || filesExpanded) return
    const resize = (): void => {
      if (window.innerWidth < 1200) setSessionPanel(current, { kind: 'files', expanded: true })
    }
    resize()
    window.addEventListener('resize', resize)
    return () => window.removeEventListener('resize', resize)
  }, [current, filesOpen, filesExpanded, setSessionPanel])
  const closeSessionPanel = (): void => {
    if (current) setSessionPanel(current, null)
  }
  const toggleRuntime = (): void => {
    if (!current) return
    setMobileNavOpen(false)
    setSessionPanel(current, runtimeOpen ? null : { kind: 'runtime' })
    setInboxOpen(false)
  }
  const toggleInbox = (): void => {
    setMobileNavOpen(false)
    setInboxOpen((v) => !v)
  }
  const showFiles = (source?: string): void => {
    if (!current || !bridge.previewFile || !bridge.listFiles) return
    setMobileNavOpen(false)
    setSessionPanel(current, { kind: 'files', expanded: window.innerWidth < 1200 })
    setInboxOpen(false)
    setFileRequest((r) => ({ sessionId: current.name, path: source ?? '', nonce: (r?.nonce ?? 0) + 1 }))
  }
  const closeFiles = (): void => {
    closeSessionPanel()
    requestAnimationFrame(() => document.querySelector<HTMLButtonElement>('[data-testid="toggle-files"]')?.focus())
  }
  // Лента открытой сессии — из истории, один раз (model/state.ts finishHydrate). Отказ не
  // повторяется в цикле: следующая попытка — при новом открытии или переподключении.
  const uiRef = useRef(ui)
  uiRef.current = ui
  const currentName = current?.name ?? null
  // Лента открытой сессии — один и тот же массив между перерисовками: склейка с ранними страницами давала новый на
  // каждый тик часов и на события чужих сессий, и эффекты ленты (прокрутка, метки, переход) перезапускались впустую.
  const currentConv = currentName ? ui.sessions[currentName]?.conv.items : undefined
  const currentEarly = currentName ? ui.earlier[currentName]?.items : undefined
  const currentItems = useMemo(() => joinEarlier(currentConv ?? [], currentEarly), [currentConv, currentEarly])

  // --- О2: «прочитал» ------------------------------------------------------------------
  // Непрочитанная сессия открыта, окно перед глазами — через полсекунды демону уходит `agent.seen`
  // (отметка «видел» общая для окна, строки меню, дока и CLI). Новое событие внимания у открытой
  // сессии приходит обновлением `agent.list` и гасится тем же путём. Ключ — сессия и номер события:
  // отказ (старый демон или оболочка без метода) не повторяется в цикле.
  // ⌥⌘U держит пометку, пока человек не уйдёт с сессии и не вернётся: иначе её погасил бы этот же показ.
  // Отложенная (⌃⌘L) тоже не гаснет, пока к ней не придут сами: иначе «отложить» терял бы её из очереди.
  // Лента ещё грузится (старт по снимку) — человек ничего не видел, отметки нет.
  // `upTo` — номер события, которое было на экране: пришедшее, пока запрос летел, останется непрочитанным.
  const seenSent = useRef<string | null>(null)
  const heldUnread = useRef<string | null>(null)
  const seenTimer = useRef<number | null>(null)
  useEffect(() => { if (heldUnread.current !== currentName) heldUnread.current = null }, [currentName])
  const unreadKey = current?.unread ? `${current.name}:${current.attention?.id ?? 0}` : null
  const seenUpTo = current?.attention?.id ?? 0
  const currentSnoozed = current ? isSnoozed(current, snoozed) : false
  const historyShown = !currentName || !ui.lazy || ui.hydration[currentName] === 'done'
  useEffect(() => {
    if (!unreadKey) { seenSent.current = null; return }
    if (!currentName || !windowActive || conn.state !== 'up' || !historyShown || currentSnoozed
      || heldUnread.current === currentName || seenSent.current === unreadKey) return
    const t = window.setTimeout(() => {
      seenTimer.current = null
      // ⌥⌘U мог прийти, пока таймер ждал.
      if (heldUnread.current === currentName) return
      seenSent.current = unreadKey
      bridge.call('agent.seen', { name: currentName, upTo: seenUpTo }).then(() => refreshAgents(), () => { /* старый демон — точка просто не гаснет */ })
    }, 500)
    seenTimer.current = t
    return () => { clearTimeout(t); if (seenTimer.current === t) seenTimer.current = null }
  }, [bridge, unreadKey, seenUpTo, currentName, windowActive, conn.state, historyShown, currentSnoozed, refreshAgents])
  useEffect(() => { setSnoozed((s) => pruneSnoozed(s, agents)) }, [agents])

  useEffect(() => {
    if (!currentName || conn.state !== 'up' || !needsHydrate(uiRef.current, currentName)) return
    setUi((s) => beginHydrate(s, currentName))
    bridge.call('events.history', { sessionId: currentName, budget: INITIAL_HISTORY_BYTES }).then(
      (r) => setUi((s) => finishHydrate(s, currentName, r as HistoryPageReply)),
      (e: unknown) => {
        setUi((s) => failHydrate(s, currentName))
        // Переход из поиска ждал эту ленту — без неё ему некуда вести.
        setJump((j) => (j?.name === currentName ? null : j))
        setBannerError(tr`история сессии ${currentName} не загрузилась: ${errorText(e)}`)
      },
    )
  }, [bridge, currentName, conn, ui.lazy])
  const loadEarlier = useCallback((name: string): void => {
    const e = uiRef.current.earlier[name]
    if (!e || !e.more || e.loading || e.oldest === null) return
    setUi((s) => beginEarlier(s, name))
    bridge.call('events.history', { sessionId: name, before: e.oldest }).then(
      (r) => setUi((s) => finishEarlier(s, name, r as HistoryPageReply)),
      (err: unknown) => {
        setUi((s) => failEarlier(s, name))
        // Переход из поиска ждал эту страницу — бросаем его, иначе он просил бы её снова и снова.
        setJump(null)
        setBannerError(tr`ранняя история не загрузилась: ${errorText(err)}`)
      },
    )
  }, [bridge])
  // --- О2: переход к событию из поиска ⌘⇧F (model/search.ts jumpStep) ---------------------------------
  // Сессия открывается, лента собирается из истории, ранние страницы догружаются, пока событие не окажется
  // в ленте, — тогда Conversation прокручивает к нему и подсвечивает (`scrollTo`).
  const [jump, setJump] = useState<{ name: string; eventId: number; nonce: number; kind: string; parentId?: string } | null>(null)
  const jumpNonce = useRef(0)
  const jumpState = jump && currentName === jump.name ? jumpStep(ui, jump.name, jump.eventId) : null
  useEffect(() => {
    if (jump && jumpState === 'earlier') loadEarlier(jump.name)
    // Всё догружено, а элемента под событие в ленте нет (лента из другой истории, событие вне ленты) — бросаем.
    if (jump && jumpState === 'ready' && !itemForEvent(withEarlier(ui, jump.name), jump.eventId, jump)) setJump(null)
  }, [jump, jumpState, loadEarlier, ui])
  // Переход, который так и не случился за JUMP_TIMEOUT_MS, не должен выстрелить через минуты.
  const jumpLive = jump?.nonce ?? null
  useEffect(() => {
    if (jumpLive === null) return
    const t = window.setTimeout(() => setJump((j) => (j?.nonce === jumpLive ? null : j)), JUMP_TIMEOUT_MS)
    return () => clearTimeout(t)
  }, [jumpLive])
  // Ушёл на другую сессию, пока догружалось, — переход отменён.
  useEffect(() => { setJump((j) => (j && currentName !== null && j.name !== currentName ? null : j)) }, [currentName])
  const openHit = (hit: SearchHit): void => {
    setModal(null)
    // Сессию удалили, пока смотрели выдачу: открывать нечего.
    if (!agents.some((a) => a.name === hit.sessionId)) { setBannerError(tr`сессии ${hit.sessionId} больше нет`); return }
    select(hit.sessionId)
    setJump({ name: hit.sessionId, eventId: hit.eventId, nonce: ++jumpNonce.current, kind: hit.kind, ...(hit.parentId !== undefined ? { parentId: hit.parentId } : {}) })
  }
  const onScrolled = useCallback((nonce: number): void => { setJump((j) => (j?.nonce === nonce ? null : j)) }, [])
  /** Следующая сессия, которая ждёт тебя: кнопка в Inbox и ⌘⌥L делают одно и то же. */
  const goNextWaiting = (): void => {
    if (modal) return
    const next = nextWaiting(agents, current?.name ?? null, snoozed)
    if (next) select(next)
  }
  /** «в ленту» из карточки Inbox: открыть разговор и прыгнуть к карточке запроса (нет события — просто открыть). */
  const jumpToPerm = (sessionId: string, eventId?: number): void => {
    if (!agents.some((a) => a.name === sessionId)) { setBannerError(tr`сессии ${sessionId} больше нет`); return }
    select(sessionId)
    if (eventId !== undefined) setJump({ name: sessionId, eventId, nonce: ++jumpNonce.current, kind: 'permission.requested' })
  }
  const runSearch = useCallback((query: string): Promise<SearchReply> =>
    bridge.call('events.search', { query, limit: 100 }).then((r) => r as SearchReply), [bridge])
  const labels = useRef<Map<string, string>>(new Map())
  labels.current = new Map(agents.map((a) => [a.name, agentLabel(a)]))
  const labelOf = useCallback((name: string): string | null => labels.current.get(name) ?? null, [])
  // ⌥↑/⌥↓ — соседняя реплика человека в ленте открытой сессии.
  const [userJump, setUserJump] = useState<{ dir: -1 | 1; nonce: number } | null>(null)
  /** Меню сессии «Экспорт в Markdown»: демон пишет файл в PULT_HOME/exports, Finder показывает его. */
  const exportAgent = (name: string): void => {
    bridge.call('agent.export', { name }).then(
      (r) => bridge.revealPath((r as { path: string }).path).catch((e: unknown) => setBannerError(tr`файл выгружен, но Finder не открылся: ${errorText(e)}`)),
      (e: unknown) => setBannerError(tr`экспорт не удался: ${errorText(e)}`),
    )
  }
  const loadEvents = useCallback(
    (ids: number[]): Promise<PultEvent[]> => bridge.call('events.get', { ids }).then((r) => (r as { events: PultEvent[] }).events),
    [bridge],
  )
  /** Проект текущей сессии: ⌘N заводит новую сессию в нём же. */
  const inbox = useMemo(() => inboxList(ui.inbox), [ui.inbox])
  const providerSystemCards = useMemo(() => providerUpdateCards(status, providerUpdates.observation, {
    online: conn.state === 'up', canReconnect: !!bridge.restartDaemon, checking: providerUpdates.checking,
    reconnecting: providerUpdates.reconnecting, error: providerUpdates.error,
  }), [status, providerUpdates.observation, providerUpdates.checking, providerUpdates.reconnecting, providerUpdates.error, conn.state, bridge])
  const systemShown = useMemo(() => inboxSystemView(inboxFilter, providerSystemCards), [inboxFilter, providerSystemCards])
  // Inbox по фильтру (О2): запросы, ошибки, непрочитанное — model/inbox.ts.
  const inboxShown = useMemo(() => inboxView(inboxFilter, inbox, agents), [inboxFilter, inbox, agents])
  // ⌘↵ разрешает только видимую карточку: закрытый Inbox чужих запросов не показывает.
  const focused = focusedRequest(inbox, focusChosen, current?.name ?? null, inboxOpen ? inboxShown.perms : [], historyShown && hiddenParent !== current?.name)
  // Поле реплики знает только запрос СВОЕЙ сессии: ⌘↵ в нём не разрешает карточку другой сессии из Inbox.
  const ownFocused = composerApproves(focused, current?.name ?? null)
  const inboxNums = useMemo(() => {
    const counts = inboxCounts(inbox, agents, providerSystemCards)
    return { ...counts, all: counts.all + flowDecisions.items.length }
  }, [inbox, agents, providerSystemCards, flowDecisions.items.length])
  /** Очередь внимания (⌘⌥L): сколько сессий ждут — кнопка и подсказка в Inbox. */
  const waitingTotal = useMemo(() => waitingQueue(agents, snoozed).length, [agents, snoozed])
  const guard = useMemo(() => guardView([...guardFromDoctor(doctor.report), ...ui.guard]), [doctor.report, ui.guard])
  const doctorGroupsList = useMemo(() => doctorGroups(doctor.report), [doctor.report])
  const blocked = blockedProviders(status?.providers)
  const view = connView(conn)
  const waiting = waitingCount(agents)

  useEffect(() => { document.title = waiting ? tr`Пульт · ждут ${waiting}` : tr('Пульт') }, [waiting])

  // --- действия ----------------------------------------------------------------------
  const withPerm = (id: string, fn: () => Promise<unknown>): void => {
    setPermBusy((b) => new Set(b).add(id))
    fn().catch((e: unknown) => setBannerError(errorText(e))).finally(() => {
      setPermBusy((b) => { const n = new Set(b); n.delete(id); return n })
    })
  }
  // ⌘↵ зовёт `approve(id)` — без scope, то есть ОДИН раз. Шире — только кнопками карточки (M8d).
  const approve = (id: string, scope?: 'session' | 'rule'): void =>
    withPerm(id, () => bridge.call('perm.resolve', { id, decision: 'allow', ...(scope ? { scope } : {}) }))
  const answer = (id: string, answers: Record<string, { answers: string[] }>): void =>
    withPerm(id, () => bridge.call('perm.resolve', { id, decision: 'allow', answers }))
  const deny = (id: string, reason: string): void =>
    withPerm(id, () => bridge.call('perm.resolve', { id, decision: 'deny', ...(reason ? { message: reason } : {}) }))

  const sendPrompt = async (text: string, mode?: SendMode, attachments?: readonly PromptAttachment[]): Promise<boolean> => {
    if (!current) return false
    const name = current.name
    const sv = statusView(current.status)
    const nonce = ++pendingSeq.current
    // M8e: пузырь «отправляется…» сразу; реплика, которая встанет в очередь, ждёт под полем, а не в ленте.
    setOutgoing({
      name, text, ...(attachments?.length ? { attachments } : {}), ts: new Date().toISOString(), afterId: ui.lastId, phase: 'sending', nonce,
      inFeed: !willQueue(mode === 'queue' || mode === 'interrupt' ? mode : undefined,
        { busy: sv.busy, needsYou: sv.needsYou, queueLen: current.queue?.length ?? 0, queuePaused: current.queuePaused === true }),
    })
    const mine = (f: (p: PendingSend) => PendingSend | null) => (p: PendingSend | null): PendingSend | null => (p && p.nonce === nonce ? f(p) : p)
    const unmark = (r: { name: string; id: number } | null): { name: string; id: number } | null => (r?.id === nonce ? null : r)
    setRevealSend({ name, id: nonce })
    setSend({ sending: true, error: null })
    try {
      // О2: идёт ход — в очередь демона; ⌘Enter — прервать и сказать (демон ждёт, пока ход осядет).
      const r = (await bridge.call('agent.prompt', {
        name, text, ...(attachments?.length ? { attachments } : {}), ...(mode === 'queue' ? { queue: true } : {}), ...(mode === 'interrupt' ? { interrupt: true } : {}), ...(mode === 'steer' ? { steer: true } : {}),
      })) as { queued?: boolean } | null
      setSend({ sending: false, error: null })
      if (r?.queued) {
        // В очереди ход начнёт демон сам, позже: строку тогда не дёргаем.
        setRevealSend(unmark)
        // В очереди: реплика видна под полем, когда придёт свежий `agent.list`, — пузырь до тех пор.
        await refreshAgents()
        setOutgoing(mine(() => null))
      } else setOutgoing(mine((p) => ({ ...p, phase: 'sent' })))
      return true
    } catch (e) {
      // Отказ: пузырь уходит, черновик возвращает поле (только в пустое), ошибка — под полем, как раньше.
      setOutgoing(mine(() => null))
      setRevealSend(unmark)
      setSend({ sending: false, error: errorText(e) })
      return false
    }
  }
  // Демон сказал «принято»: пузырь живёт, пока в ленте не появится настоящая реплика (обычно она приходит
  // раньше ответа — демон пишет её до стража сети) или пока не выйдет срок (поток оборвался, старый демон).
  useEffect(() => {
    if (outgoing?.phase === 'sent' && pendingConfirmed(withEarlier(ui, outgoing.name), outgoing.afterId)) setOutgoing(null)
  }, [outgoing, ui])
  const sentNonce = outgoing?.phase === 'sent' ? outgoing.nonce : null
  useEffect(() => {
    if (sentNonce === null) return
    const t = window.setTimeout(() => setOutgoing((p) => (p && p.nonce === sentNonce ? null : p)), PENDING_SENT_MAX_MS)
    return () => window.clearTimeout(t)
  }, [sentNonce])
  /** Очередь реплик под полем: ×, ↑/↓, «Продолжить». После — свежий `agent.list` (очередь живёт в нём). */
  const queueCall = (method: 'agent.queue.remove' | 'agent.queue.move' | 'agent.queue.resume', params: Record<string, unknown>): void => {
    bridge.call(method, params).then(() => refreshAgents(), (e: unknown) => setBannerError(errorText(e)))
  }

  /**
   * Правка реплики очереди (0.3.2) — через `agent.queue.move` с `hold`/`text`: метод уже в белом списке моста,
   * новое окно не нужно. Отказы (`queue_item_sent`/`queue_item_removed`, пусто, длинно) разбирает список.
   */
  const queueEditApi = (name: string): QueueEditApi => ({
    hold: async (id) => {
      const r = (await bridge.call('agent.queue.move', { name, id, hold: true })) as { edit?: { text?: unknown; holdMs?: unknown; attachments?: unknown } } | null
      const text = r?.edit?.text
      // Старый демон молча переставил бы реплику вместо правки — без полного текста правку не открываем.
      if (typeof text !== 'string') throw new Error(tr('демон не умеет править очередь — обнови Пульт'))
      return { text, holdMs: typeof r?.edit?.holdMs === 'number' ? r.edit.holdMs : 10 * 60_000, attachments: parseUserAttachments(r?.edit?.attachments) }
    },
    save: async (id, text) => {
      try { await bridge.call('agent.queue.move', { name, id, text }) } finally { void refreshAgents() }
    },
    release: (id) => { bridge.call('agent.queue.move', { name, id, hold: false }).then(() => refreshAgents(), () => { /* реплики или сессии уже нет */ }) },
  })

  /** «Повторить» в карточке ошибки: последняя реплика заново (`agent.retry`), ошибка — прочитана. */
  const retryAgent = (name: string): void => {
    setRetrying((r) => new Set(r).add(name))
    bridge.call('agent.retry', { name }).then(() => refreshAgents(), (e: unknown) => setBannerError(errorText(e))).finally(() => {
      setRetrying((r) => { const n = new Set(r); n.delete(name); return n })
    })
  }
  /**
   * «Похоже, завис» (О2): «Ждать» — карточка прочитана до своего события, ход идёт дальше; «Прервать» — ещё и
   * стоп. Остановка события внимания не пишет — без отметки карточка «завис» висела бы после стопа.
   */
  const markSeen = (name: string, upTo: number): void => {
    bridge.call('agent.seen', { name, upTo }).then(() => refreshAgents(), (e: unknown) => setBannerError(errorText(e)))
  }
  /** ⌥⌘U: пометить непрочитанной — вернуться к ней позже. */
  const markUnread = (name: string): void => {
    heldUnread.current = name
    seenSent.current = null
    if (seenTimer.current !== null) { clearTimeout(seenTimer.current); seenTimer.current = null }
    bridge.call('agent.seen', { name, unread: true }).then(() => refreshAgents(), (e: unknown) => setBannerError(errorText(e)))
  }

  const stopAgent = (name: string): void => {
    setModal(null)
    bridge.call('agent.stop', { name }).catch((e: unknown) => setBannerError(errorText(e)))
  }
  const removeAgent = (name: string): void => {
    setModal(null)
    bridge.call('agent.rm', { name }).then(() => refreshAgents(), (e: unknown) => setBannerError(errorText(e)))
  }
  const renameAgent = async (name: string, title: string): Promise<boolean> => {
    try {
      await bridge.call('agent.rename', { name, title })
    } catch (e) {
      setBannerError(errorText(e))
      return false
    }
    await refreshAgents()
    return true
  }
  /** Кого останавливаем/удаляем: название, а рядом имя — названия не уникальны, имя — да. */
  const whoIs = (name: string): ReactElement => {
    const a = agents.find((x) => x.name === name)
    return a?.title ? <><b>{a.title}</b> (<span className="mono">{name}</span>)</> : <b>{name}</b>
  }

  // --- шаг B: черновики --------------------------------------------------------------------------------------------
  const inheritNow = settings?.access?.claudeDefaultMode ?? null
  // «Как в настройках Claude» — режим ЭТОЙ папки (её .claude/settings*.json) из `agent.preflight` (ревью M4 / Codex 1).
  const envFor = (cwd: string | null, info: Record<string, FolderInfo> = folderInfo): DraftEnv => {
    const folder = cwd ? info[cwd] ?? null : null
    return { settings, consent: settings?.access?.consent ?? null, folder, inheritMode: folder?.inheritMode ?? inheritNow }
  }
  const updateDraft = (id: string, f: (d: DraftChat) => DraftChat): void => {
    setDrafts((ds) => ds.map((d) => (d.id === id ? f(d) : d)))
    setDraftState((m) => (m[id]?.error && !m[id]?.sending ? { ...m, [id]: { sending: false, error: null } } : m))
  }
  /** Что демон скажет о папке до отправки: память доступа, «папки нет», «покрывает PULT_HOME» (§4). */
  const preflight = useCallback(async (cwd: string, worktree = false): Promise<FolderInfo | null> => {
    try {
      const r = (await bridge.call('agent.preflight', { cwd, ...(worktree ? { worktree: true } : {}) })) as FolderInfo
      setFolderInfo((m) => ({ ...m, [cwd]: r }))
      return r
    } catch { return null }
  }, [bridge])
  /** Память папки сменилась (доступ в живом чате) — черновик в этой папке увидит новое при следующем открытии. */
  const refreshFolderOf = (cwd: string): void => {
    for (const d of draftsRef.current) if (d.cwd && (d.cwd === cwd || cwd.startsWith(`${d.cwd}/`))) void preflight(d.cwd)
  }
  const refreshRecent = useCallback(async (): Promise<void> => {
    try { setRecent(((await bridge.call('folders.recent', { limit: 8 })) as { folders: RecentFolder[] }).folders) }
    catch { setRecent((r) => r ?? []) }
  }, [bridge])
  // Память папки пришла (или сменились умолчания и согласие) — неявные поля черновиков пересчитываются; выбранное
  // человеком и восстановленные снимки не трогаются.
  useEffect(() => {
    setDrafts((ds) => ds.map((d) => (d.restored ? d : fitEffort(resolveDraft(d, envFor(d.cwd)), providers))))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [folderInfo, settings, providers])
  /** Последняя папка (§3.1): последняя из чатов Пульта, если она ещё та же (ключ и inode сверил демон). */
  const focusDraftInput = (): void => { requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>('[data-testid="draft-input"]')?.focus()) }
  /**
   * Открыть черновик (§3.1): в этой папке (или без папки — «Где работаем?»). Пустой черновик той же папки не дублируется —
   * фокус возвращается в него. Ссылка всегда заводит новый черновик `origin: link`.
   */
  const openDraft = (cwd: string | null, link?: NewSessionPrefill): void => {
    showConversation()
    temporaryChats.activate(null)
    setMobileNavOpen(false)
    if (!link) {
      const same = drafts.find((x) => x.origin.kind === 'user' && x.cwd === cwd && draftEmpty(x) && !foreignDrafts.has(x.id))
      if (same) {
        if (activeDraft !== same.id) { leaveDraft(); setActiveDraft(same.id) }
        setDraftMenuReset((n) => n + 1)
        focusDraftInput()
        return
      }
    }
    const env = envFor(cwd)
    const d = fitEffort(createDraft({
      cwd,
      origin: link ? { kind: 'link', ...(link.provider ? { provider: link.provider } : {}), ...(link.pathRejected ? { pathRejected: true } : {}) } : { kind: 'user' },
      ...(link?.prompt ? { text: link.prompt } : {}),
    }, env), providers)
    const prev = activeDraftRef.current
    setDrafts((ds) => [d, ...ds.filter((x) => x.id !== prev || !draftEmpty(x))])
    setActiveDraft(d.id)
    if (link) setQuietDrafts((q) => new Set(q).add(d.id))
    if (cwd) void preflight(cwd)
    // «Где работаем?» — недавние папки свежие: чаты могли завести из терминала после подключения окна.
    else void refreshRecent()
    // Готовность провайдера проверяется в фоне: черновик открывается сразу (§4).
    if (conn.state === 'up' && !providersChecking && (!providers || Date.now() - Date.parse(providers.checkedAt) > READINESS_STALE_MS)) void checkProviders()
  }
  const openCleanupDraft = (): void => {
    showConversation()
    const text = settings?.disk?.settings.prompt ?? defaultCleanupPrompt()
    const previous = cleanupDraft.current
    const existing = previous?.text === text && draftsRef.current.find(d => d.id === previous.id && d.text === previous.text && d.scope === 'general' && !d.attachments?.length && !foreignDrafts.has(d.id) && !draftStateRef.current[d.id]?.sending)
    if (existing) { leaveDraft(); setActiveDraft(existing.id); setMobileNavOpen(false); focusDraftInput(); return }
    const d = fitEffort(createDraft({ cwd: null, text }, envFor(null)), providers)
    cleanupDraft.current = { id: d.id, text }
    leaveDraft(); setDrafts(ds => [d, ...ds]); setActiveDraft(d.id); setMobileNavOpen(false); focusDraftInput()
  }
  openDraftRef.current = openDraft
  const removeDraftRemote = (id: string): void => {
    if (draftsRemote.current) bridge.call('draft.remove', { id, owner: windowId }).catch(() => { /* уже нет или недоступен */ })
  }
  const discardDraft = (id: string): void => {
    const d = draftsRef.current.find((x) => x.id === id)
    delete draftDirty.current[id]
    const pendingPut = draftPuts.current.get(id)
    if (pendingPut) pendingPut.discarded = true
    setDrafts((ds) => ds.filter((x) => x.id !== id))
    if (activeDraftRef.current === id) setActiveDraft(null)
    setDraftState((m) => { const n = { ...m }; delete n[id]; return n })
    // Вложения черновика уходят с ним: и из хранилища окна, и из памяти «уже переложено».
    saveAttachmentDraft(attachmentStore, draftAttachmentSession(id), [], Date.now())
    finalized.current.delete(id)
    const timer = saveTimers.current.get(id)
    if (timer !== undefined) { clearTimeout(timer); saveTimers.current.delete(id) }
    // Первая запись уже могла сохраниться у демона, хотя её ACK ещё не принёс локальную rev.
    if ((d?.rev ?? 0) > 0 || pendingPut) removeDraftRemote(id)
    savedDrafts.current.delete(id)
  }
  const setDraftFolder = (id: string, cwd: string | null): void => {
    updateDraft(id, (d) => fitEffort(withDraftFolder(d, cwd, envFor(cwd)), providers))
    if (cwd) void preflight(cwd)
    // Папку выбрали (меню, системный выбор, бросок) — дальше печатать: фокус снова в поле.
    if (activeDraftRef.current === id) focusDraftInput()
  }
  const pickDraftFolder = async (id: string): Promise<void> => {
    const dir = await bridge.pickFolder()
    if (dir) setDraftFolder(id, dir)
  }
  /** Уровень доступа в черновике: полный без согласия — диалог согласия (один раз на всё время). */
  const draftApproval = (id: string, a: ApprovalMode): void => {
    const d = draftsRef.current.find((x) => x.id === id)
    if (!d) return
    if (needsConsent(d.provider, a, envFor(d.cwd).inheritMode, settings?.access?.consent)) {
      setConsentState({ busy: false, error: null })
      setModal({ type: 'consent-draft', id, approval: a })
      return
    }
    updateDraft(id, (x) => pickApproval(x, a, settings?.access?.consent.rev ?? null))
  }
  const grantForDraft = async (id: string, a: ApprovalMode): Promise<void> => {
    setConsentState({ busy: true, error: null })
    const r = await grantFull()
    if (typeof r === 'string') { setConsentState({ busy: false, error: r }); return }
    setConsentState({ busy: false, error: null })
    setModal(null)
    updateDraft(id, (x) => pickApproval(x, a, r.rev))
    focusDraftInput()
  }
  /**
   * Отправка черновика (§3.3): один `agent.start {requestId = id черновика, …, prompt}`. Имя выделяет демон; повтор —
   * тот же `requestId`, без второй сессии и второй реплики. Вложения — в папку вложений сессии, когда демон выдаст имя
   * (`reserveOnly`). Успех — чат открыт, черновик убран; реплика не ушла — сессия есть, «Повторить» отдаёт её снова.
   */
  const startDraft = async (id: string, files: DraftFiles | null): Promise<void> => {
    const d0 = draftsRef.current.find((x) => x.id === id)
    if (!d0 || (!d0.cwd && d0.scope !== 'general') || draftStateRef.current[id]?.sending || goneDrafts.has(id)) return
    const cwd = d0.cwd
    setDraftState((m) => ({ ...m, [id]: { sending: true, error: null } }))
    const fail = (error: DraftNotice): void => setDraftState((m) => ({ ...m, [id]: { sending: false, error } }))
    // Отложенная запись черновика больше не нужна: дальше демон сам сверит ревизию и уберёт отправленный.
    const pending = saveTimers.current.get(id)
    if (pending !== undefined) { clearTimeout(pending); saveTimers.current.delete(id) }
    try {
      const pre = cwd ? await preflight(cwd, d0.worktree) : null
      if (pre && !pre.ok) { setDraftState((m) => ({ ...m, [id]: { sending: false, error: null } })); return }
      // Свежая память и идентичность папки (ревью m3, Codex 2): изменился доступ — не отправлять молча.
      const env = envFor(cwd, pre && cwd ? { ...folderInfo, [cwd]: pre } : folderInfo)
      const fresh = refreshBeforeStart(d0, env)
      const d = fitEffort(fresh.draft, providers)
      updateDraft(id, () => d)
      if (fresh.changed) { fail({ text: tr('Папка или её память изменились — доступ пересчитан. Проверь его и отправь снова.'), retry: false }); return }
      const consentRev = settings?.access?.consent.rev ?? null
      const base = { consentRev, inheritMode: env.inheritMode, owner: windowId }
      const prompt = d.text
      let attachments: readonly SavedAttachment[] = []
      if (files && files.count) {
        const r = (await bridge.call('agent.start', { ...draftStartParams(d, { ...base, prompt: '' }), reserveOnly: true })) as { name: string }
        const done = finalized.current.get(id)
        const items = done && done.name === r.name ? done.items : await files.finalize(r.name)
        finalized.current.set(id, { name: r.name, items })
        attachments = items
      }
      const r = (await bridge.call('agent.start', { ...draftStartParams(d, { ...base, prompt }), ...(attachments.length ? { attachments } : {}) })) as
        { name: string; promptError?: { code: string; message: string }; duplicate?: boolean; promptSent?: boolean; promptDiffers?: boolean }
      void refreshRecent()
      // Память папки могла смениться этим стартом — следующий ⌘N в ней сразу увидит новую (кэш `agent.preflight`).
      if (cwd) void preflight(cwd)
      await refreshAgents()
      if (r.promptError) { fail({ text: tr`Чат ${r.name} заведён, но реплика не ушла: ${r.promptError.message} (${r.promptError.code})`, retry: true }); return }
      discardDraft(id)
      if (r.duplicate && r.promptDiffers && (prompt.trim() || attachments.length)) {
        // Ответ на первую отправку потерялся, а текст с тех пор правили (ревью M3): правка не выбрасывается — она в поле чата.
        saveDraft(draftsStore, r.name, d.text, Date.now())
        if (attachments.length) saveAttachmentDraft(attachmentStore, r.name, attachments, Date.now())
        setBannerError(tr`Этот черновик уже отправлен — чат ${r.name}. Исправленный текст не ушёл: он в поле ввода чата.`)
      }
      select(r.name)
    } catch (e) {
      const code = isBridgeError(e) ? e.code : null
      if (code === 'consent_changed' || code === 'consent_required') void refreshSettings()
      if (code === 'consent_required') {
        // Демон знает настройки Claude папки, а окно могло не знать: уровень оказался полным доступом без согласия.
        setDraftState((m) => ({ ...m, [id]: { sending: false, error: null } }))
        setConsentState({ busy: false, error: null })
        setModal({ type: 'consent-draft', id, approval: d0.approval })
        return
      }
      if (code === 'folder_changed') { if (cwd) void preflight(cwd); fail({ text: tr('Папку заменили или перенаправили с тех пор, как черновик её видел — доступ пересчитан. Проверь его и отправь снова.'), retry: false }); return }
      if (code === 'draft_conflict' || code === 'draft_owned') { fail({ text: errorText(e), retry: false }); void rereadDraft(id); return }
      if (code === 'draft_starting') { fail({ text: tr('Этот черновик уже отправляется (в другом окне или прошлой попыткой) — подожди чат.'), retry: true }); return }
      if (code === 'start_changed') {
        // Черновик уже заведён чатом с другими настройками (ответ терялся, потом их поменяли): не повтор — выбор человека.
        let chat: string | undefined
        try { chat = ((await bridge.call('agent.startStatus', { requestId: id })) as { name?: string }).name } catch { /* журнала нет */ }
        fail({ text: tr('Этот черновик уже заведён как чат с прежними настройками. Открой его или заведи новый с нынешними.'), retry: false, fork: true, ...(chat ? { openChat: chat } : {}) })
        return
      }
      fail({ text: errorText(e), retry: true })
    }
  }
  /**
   * Черновик у демона разошёлся с окном (ревью Codex 9): перечитать. Отправлен или удалён в другом окне — здесь остаётся
   * копия без автозаписи; изменён там — показать их версию и дать вернуть свой текст.
   */
  const rereadDraft = async (id: string): Promise<void> => {
    const local = draftsRef.current.find((x) => x.id === id)
    type Got = { rev: number; owner: string | null; ownerAlive: boolean; data: unknown }
    let got: Got | null = null
    try { got = ((await bridge.call('draft.get', { id })) as { draft: Got }).draft } catch (e) {
      if (isBridgeError(e) && e.code === 'not_found') {
        setGoneDrafts((g) => new Set(g).add(id))
        setDraftState((m) => ({ ...m, [id]: { sending: false, error: { text: tr('Черновик отправили или удалили в другом окне — здесь только копия.'), retry: false, fork: true } } }))
      }
      return
    }
    if (!got) return
    if (got.owner && got.owner !== windowId && got.ownerAlive) setForeignDrafts((f) => new Set(f).add(id))
    const remote = draftFromSnapshot(id, got.rev, got.data, envFor(null))
    if (!remote) return
    savedDrafts.current.set(id, JSON.stringify(draftSnapshot(remote)))
    setDrafts((ds) => ds.map((x) => (x.id === id ? remote : x)))
    if (local && local.text !== remote.text) {
      setDraftState((m) => ({ ...m, [id]: { sending: false, error: { text: tr('Черновик изменили в другом окне — показана их версия.'), retry: false, restoreText: local.text } } }))
    }
  }
  /** «Оставить копию»: черновик, ушедший в другом окне, продолжает жить здесь под новым id. */
  const forkDraft = (id: string): void => {
    const nid = newDraftId()
    setDrafts((ds) => ds.map((x) => (x.id === id ? { ...x, id: nid, rev: 0 } : x)))
    if (activeDraftRef.current === id) setActiveDraft(nid)
    setGoneDrafts((g) => { const n = new Set(g); n.delete(id); return n })
    setDraftState((m) => { const n = { ...m }; delete n[id]; return n })
  }
  // Черновики у демона: загрузка на связи, запись с задержкой, пульс владельца.
  const savedDrafts = useRef(new Map<string, string>())
  const saveTimers = useRef(new Map<string, number>())
  useEffect(() => () => { for (const t of saveTimers.current.values()) clearTimeout(t) }, [])
  // Восстановление черновиков — когда пришли настройки (ревью m1): без согласия в руках окна каждый полный снимок
  // спуталсь бы с «отозвано». Список — без тел, тела — по одному (`draft.get`, ревью Codex 12).
  const settingsKnown = settings !== null || settingsTried
  useEffect(() => {
    if (conn.state !== 'up' || !settingsKnown) return
    let gone = false
    void (async () => {
      let list: Array<{ id: string; rev: number; owner: string | null; ownerAlive: boolean }> = []
      try {
        for (let offset = 0; offset < 1000; offset += 50) {
          const page = (await bridge.call('draft.list', { offset, limit: 50 })) as { drafts: typeof list; total: number }
          list = [...list, ...page.drafts]
          if (list.length >= page.total || !page.drafts.length) break
        }
      } catch (e) {
        if (isBridgeError(e) && (e.code === 'method_not_allowed' || e.code === 'not_found')) draftsRemote.current = false
        return
      }
      const have = new Set(draftsRef.current.map((d) => d.id))
      for (const x of list) {
        if (gone || have.has(x.id)) continue
        let body: unknown
        try { body = ((await bridge.call('draft.get', { id: x.id })) as { draft: { data: unknown } }).draft.data } catch { continue }
        const d = draftFromSnapshot(x.id, x.rev, body, envFor(null))
        if (!d || gone) continue
        savedDrafts.current.set(x.id, JSON.stringify(draftSnapshot(d)))
        if (d.attachments?.length && !readAttachmentDraft(attachmentStore, draftAttachmentSession(d.id), Date.now()).length) {
          saveAttachmentDraft(attachmentStore, draftAttachmentSession(d.id), d.attachments, Date.now())
        }
        setDrafts((local) => (local.some((y) => y.id === d.id) ? local : [...local, d]))
      }
      if (!gone) setForeignDrafts(new Set(list.filter((x) => x.owner && x.owner !== windowId && x.ownerAlive).map((x) => x.id)))
    })()
    void refreshRecent()
    return () => { gone = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bridge, conn.state, windowId, refreshRecent, settingsKnown])
  const putDraft = (id: string): void => {
    const d = draftsRef.current.find((x) => x.id === id)
    // Не во время отправки (ревью m9: запись с baseRev 0 воскрешала убранный демоном черновик) и не копию ушедшего.
    if (!d || draftEmpty(d) || !draftsRemote.current || draftStateRef.current[id]?.sending || goneDrafts.has(id) || draftPuts.current.has(id)) return
    const json = JSON.stringify(draftSnapshot(d))
    const pendingPut = { discarded: false }
    draftPuts.current.set(id, pendingPut)
    bridge.call('draft.put', { id, data: draftSnapshot(d), baseRev: d.rev, owner: windowId }).then((r) => {
      // Закрытие владеет результатом записи: поздний ACK не восстанавливает ни ревизию, ни кэш.
      if (pendingPut.discarded) { removeDraftRemote(id); return }
      const rev = (r as { draft: { rev: number } }).draft.rev
      savedDrafts.current.set(id, json)
      setDrafts((ds) => ds.map((x) => (x.id === id ? { ...x, rev } : x)))
    }, (e: unknown) => {
      if (pendingPut.discarded) { removeDraftRemote(id); return }
      if (!isBridgeError(e)) return
      if (e.code === 'method_not_allowed' || e.code === 'not_found') { draftsRemote.current = false; return }
      if (e.code === 'draft_owned') { setForeignDrafts((f) => new Set(f).add(id)); return }
      // Чужая запись между нашими — не затирать её (ревью Codex 9): перечитать и показать расхождение.
      if (e.code === 'draft_conflict') void rereadDraft(id)
    }).finally(() => { draftPuts.current.delete(id) })
  }
  useEffect(() => {
    if (conn.state !== 'up' || !draftsRemote.current) return
    for (const d of drafts) {
      if (foreignDrafts.has(d.id) || goneDrafts.has(d.id) || draftState[d.id]?.sending) continue
      if (draftEmpty(d)) {
        // Стёр до пустого — копия у демона больше не нужна (пустой черновик при уходе исчезает).
        if (d.rev > 0) {
          setDrafts((ds) => ds.map((x) => (x.id === d.id ? { ...x, rev: 0 } : x)))
          savedDrafts.current.delete(d.id)
          bridge.call('draft.remove', { id: d.id, owner: windowId }).catch(() => { /* уже нет */ })
        }
        continue
      }
      if (savedDrafts.current.get(d.id) === JSON.stringify(draftSnapshot(d))) continue
      const old = saveTimers.current.get(d.id)
      if (old !== undefined) clearTimeout(old)
      saveTimers.current.set(d.id, window.setTimeout(() => { saveTimers.current.delete(d.id); putDraft(d.id) }, 400))
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [drafts, conn.state, foreignDrafts, goneDrafts])
  useEffect(() => {
    if (conn.state !== 'up') return
    const timer = setInterval(() => {
      const ids = draftsRef.current.filter((d) => d.rev > 0).map((d) => d.id)
      if (ids.length && draftsRemote.current) bridge.call('draft.touch', { ids, owner: windowId }).catch(() => { /* старая оболочка или связь */ })
    }, 10_000)
    return () => clearInterval(timer)
  }, [bridge, conn.state, windowId])
  const claimDraft = async (id: string): Promise<void> => {
    try {
      const r = (await bridge.call('draft.claim', { id, owner: windowId })) as { draft: { rev: number; data: unknown } }
      const d = draftFromSnapshot(id, r.draft.rev, r.draft.data, envFor(null))
      if (d) { setDrafts((ds) => ds.map((x) => (x.id === id ? d : x))); savedDrafts.current.set(id, JSON.stringify(draftSnapshot(d))) }
      setForeignDrafts((f) => { const n = new Set(f); n.delete(id); return n })
    } catch (e) { setBannerError(errorText(e)) }
  }

  const addProject = async (): Promise<void> => {
    const dir = await bridge.pickFolder()
    if (!dir) return
    try { await bridge.call('project.add', { path: dir }) } catch (e) { setBannerError(errorText(e)); return }
    await refreshProjects()
  }
  const pinProject = (path: string, pin: boolean): void => {
    bridge.call(pin ? 'project.add' : 'project.remove', { path }).then(() => refreshProjects(), (e: unknown) => setBannerError(errorText(e)))
  }
  /** M8d: «Убрать из списка» папки с сессиями — они в архив (вкладки закрываются), закрепление снимается. */
  const hideProject = (path: string, sessions: readonly string[]): void => {
    setModal(null)
    const before = { tabs, active: current?.name ?? null }
    for (const name of sessions) if (tabs.includes(name)) closeSessionTab(name)
    bridge.call('project.remove', { path, sessions: [...sessions] })
      .then(() => Promise.all([refreshProjects(), refreshAgents()]), (e: unknown) => {
        // Демон отказал (сессия занялась, пока шёл вопрос) — вкладки возвращаются как были.
        setTabs((t) => [...t, ...before.tabs.filter((n) => !t.includes(n))])
        if (before.active && sessions.includes(before.active)) setSelected(before.active)
        setBannerError(errorText(e))
      })
  }
  const toggleProject = (path: string): void => {
    setCollapsed((c) => { const n = new Set(c); if (n.has(path)) n.delete(path); else n.add(path); return n })
  }
  const archiveSession = (name: string, archived: boolean): void => {
    // В архиве вкладке нечего делать: сессия убрана с глаз. Вернуть — из секции «Архив».
    if (archived && tabs.includes(name)) closeSessionTab(name)
    bridge.call('agent.archive', { name, archived }).then(() => refreshAgents(), (e: unknown) => setBannerError(errorText(e)))
  }
  const closeSessionTab = (name: string): void => {
    const r = closeTab(tabs, name, current?.name ?? null)
    setTabs(r.tabs)
    setSelected(r.active)
  }

  /** О3: браузер для агента из меню сессии — со следующего хода. */
  const setBrowser = (name: string, on: boolean, headed: boolean): void => {
    bridge.call('agent.browser', { name, on, ...(on && headed ? { headed: true } : {}) }).then(() => refreshAgents(), (e: unknown) => setBannerError(errorText(e)))
  }
  /** «MCP-серверы»: серверы пользователя из ~/.claude.json. */
  const openMcp = (): void => {
    setModal({ type: 'mcp' })
    setMcp({ listing: null, loading: true, error: null, saving: false })
    bridge.call('mcp.list').then(
      (r) => setMcp((m) => ({ ...m, listing: r as McpListing, loading: false })),
      (e: unknown) => setMcp((m) => ({ ...m, loading: false, error: errorText(e) })),
    )
  }
  const saveMcp = (names: string[]): void => {
    setMcp((m) => ({ ...m, saving: true, error: null }))
    bridge.call('mcp.select', { names }).then(
      () => { setMcp((m) => ({ ...m, saving: false })); setModal(null); void runDoctor() },
      (e: unknown) => setMcp((m) => ({ ...m, saving: false, error: errorText(e) })),
    )
  }

  // --- M8f: модель, усилие, режим живой сессии; «Настройки» ---------------------------------------------
  const settingsOk = shellHasSettings(windowVersion)
  // Окна моделей из прошлых `context.updated` всех сессий: «не влезет: 300k > 200k» в меню подвала.
  const windows = useMemo(() => modelWindows(records.map((r) => ({ ...(r.model ? { model: r.model } : {}), context: ui.sessions[r.name]?.context ?? r.context ?? null }))), [records, ui.sessions])
  const consentNow = settings?.access?.consent ?? null
  const configureAgent = (name: string, pick: SettingsPick, confirmed = false, consent = consentNow): void => {
    const a = agents.find((x) => x.name === name)
    if (!a || isNoop(pick, a)) return
    // Шаг A: полный доступ без согласия — диалог согласия (один раз на всё время); с согласием — без вопроса: красная
    // метка и строка в ленте вместо модала «Полный доступ?» на каждой смене. `confirm: true` демон всё равно требует.
    const inheritMode = a.access?.inheritMode ?? a.claudeMode ?? settings?.access?.claudeDefaultMode ?? null
    const need = confirmed ? null : confirmNeeded(pick, consent, a.provider, inheritMode)
    if (need === 'full') { setConsentState({ busy: false, error: null }); setModal({ type: 'consent', name, pick }); return }
    if (need) { setModal({ type: 'configure', name, pick, reason: need }); return }
    setModal(null)
    const full = pick.kind === 'approval' && isFullLevel(a.provider, pick.approval, inheritMode)
    // Шаг B (§3.7): смена доступа в живом чате пишет память папки — следующий ⌘N в ней начнётся с этого уровня.
    bridge.call('agent.configure', { ...configureParams(name, pick, confirmed || full, consent?.rev), ...(pick.kind === 'approval' && a.scope !== 'general' ? { rememberAccess: true } : {}) }).then(() => { void refreshAgents(); void refreshFolderOf(a.repo ?? a.cwd) }, (e: unknown) => {
      // Окно не знало окна модели, а демон знает: спросить человека и повторить с подтверждением.
      if (isBridgeError(e) && e.code === 'needs_confirm') { setModal({ type: 'configure', name, pick, reason: 'misfit', text: e.message }); return }
      if (isBridgeError(e) && (e.code === 'consent_changed' || e.code === 'consent_required')) void refreshSettings()
      setBannerError(settingsErrorText(isBridgeError(e) ? e.code : null, errorText(e)))
    })
  }
  // --- шаг A: согласие на полный доступ ---------------------------------------------------------------
  const [consentState, setConsentState] = useState<{ busy: boolean; error: string | null }>({ busy: false, error: null })
  /** «Разрешить полный доступ»: `access.grantFull` (провайдеры и версия текста диалога); ответ — согласие или текст отказа. */
  const grantFull = async (): Promise<ConsentView | string> => {
    try {
      const r = await bridge.call('access.grantFull', { confirm: true, version: CONSENT_DIALOG_VERSION, providers: [...CONSENT_DIALOG_PROVIDERS] }) as { consent: ConsentView }
      setSettings((cur) => (cur?.access ? { ...cur, access: { ...cur.access, consent: r.consent } } : cur))
      void refreshSettings()
      return r.consent
    } catch (e) {
      return settingsErrorText(isBridgeError(e) ? e.code : null, errorText(e))
    }
  }
  const revokeFull = async (): Promise<string | null> => {
    try {
      const r = await bridge.call('access.revokeFull') as { consent: ConsentView }
      setSettings((cur) => (cur?.access ? { ...cur, access: { ...cur.access, consent: r.consent } } : cur))
      void refreshSettings()
      void refreshAgents()
      return null
    } catch (e) {
      return settingsErrorText(isBridgeError(e) ? e.code : null, errorText(e))
    }
  }
  const grantAndConfigure = async (name: string, pick: SettingsPick): Promise<void> => {
    setConsentState({ busy: true, error: null })
    const r = await grantFull()
    if (typeof r === 'string') { setConsentState({ busy: false, error: r }); return }
    setConsentState({ busy: false, error: null })
    configureAgent(name, pick, true, r)
  }
  const saveSettings = async (next: NewSessionSettings, autoCheck: boolean | null, guardRule: GuardChange | null, language?: LanguageSetting, modelGuards?: ModelGuardChange): Promise<string | null> => {
    // Флаг автопроверки и правило стража — только если сменились: старый демон их не принимает, и зря трогать файл незачем.
    const updates = autoCheck !== null && settings?.updates && autoCheck !== settings.updates.check ? autoCheck : undefined
    const guardNext = guardRule && settings?.network ? guardRule : undefined
    try {
      if (language !== undefined) await settleAttachmentDrafts()
      setSettings(await bridge.call('settings.set', { ...settingsParams(next, updates, guardNext?.rule, guardNext?.expect, modelGuards), ...(language !== undefined ? { language } : {}) }) as SettingsReply)
      if (language !== undefined) bridge.reloadWindow?.()
    } catch (e) {
      // Правило сменили снаружи — свежее в окне сразу; диалог открывается заново на нём.
      if (isBridgeError(e) && e.code === 'guard_changed') void refreshSettings()
      return settingsErrorText(isBridgeError(e) ? e.code : null, errorText(e))
    }
    if (updates !== undefined) void refreshStatus()
    setModal(null)
    return null
  }

  // План 16, № 11: «Отозвать» правило «Всегда» Codex — сразу, мимо «Сохранить»; ответ — свежие настройки со списком.
  const revokeRule = async (id: string): Promise<{ ok: string } | { error: string }> => {
    try {
      const r = await bridge.call('settings.set', revokeParams(id)) as SettingsReply & { codexRulesRevoked?: { text?: string } }
      setSettings(r)
      return { ok: r.codexRulesRevoked?.text ?? tr('Отозвано.') }
    } catch (e) {
      void refreshSettings()
      return { error: errorText(e) }
    }
  }

  const resetProvider = (provider: string): void => {
    bridge.call('provider.reset', { provider }).then(() => refreshStatus(), (e: unknown) => setBannerError(errorText(e)))
  }

  // «Перезапустить» / «Сейчас» / «Повторить» (0.3.16): `update.apply` без target — дальше демон сам: ждёт ходы, ставит
  // пакет и перезапускается, а новый демон закрывает это окно, меняет Pult.app и открывает новое (черновики полей ввода
  // переживут это — model/drafts.ts). «Вернуть <from>» — `target: 'app', rollback`.
  const applyUpdate = (a: UpdateAction): void => {
    setUpdBusy(true)
    setUpdCheck((c) => ({ ...c, applyError: null }))
    const params = a.target === 'app'
      ? { target: 'app', ...(a.rollback ? { rollback: true } : {}) }
      : a.force ? { force: true } : {}
    bridge.call('update.apply', params)
      .then(() => refreshStatus(), (e: unknown) => {
        const text = isBridgeError(e) ? applyErrorText(e.code, e.message, a.target) : applyErrorText(null, errorText(e), a.target)
        setBannerError(text)
        setUpdCheck((c) => ({ ...c, applyError: text }))
      })
      .finally(() => setUpdBusy(false))
  }
  // «Проверить сейчас» (⌘, → «Обновления»): ручная проверка идёт в сеть всегда. Есть что ставить — плашка сразу
  // (и снова, если эту версию скрывали крестиком: человек сам спросил); нечего — короткое «последняя версия».
  const checkUpdates = (): void => {
    if (updCheck.checking) return
    setUpdCheck({ checking: true, error: null, applyError: null })
    setUpdNote(null)
    bridge.call('update.check').then((r) => {
      const u = r as UpdateStatus
      putUpdate(u)
      void refreshStatus()
      setNow(Date.now())
      setUpdCheck({ checking: false, error: null, applyError: null })
      if (u.available && u.latest && updDismissed.includes(u.latest.version)) {
        const next = updDismissed.filter((k) => k !== u.latest?.version)
        setUpdDismissed(next)
        store.set('pult.updateDismissed', JSON.stringify(next))
      }
      const note = upToDateNote(u)
      if (note) {
        setUpdNote(note)
        if (updNoteTimer.current !== null) clearTimeout(updNoteTimer.current)
        updNoteTimer.current = window.setTimeout(() => { updNoteTimer.current = null; setUpdNote(null) }, 6_000)
      }
    }, (e: unknown) => {
      setUpdCheck({ checking: false, error: checkErrorText(isBridgeError(e) ? e.code : null, errorText(e)), applyError: null })
    })
  }
  const updateView = updateBanner(status?.update, windowVersion, updDismissed)
  const updateIcon = updateIndicator(status?.update, windowVersion, updDismissed)
  const openUpdate = (fromSettings = false): void => {
    const health = document.querySelector<HTMLDetailsElement>('.health-menu')
    if (health?.open) { health.open = false; health.querySelector<HTMLElement>('summary')?.focus() }
    setModal({ type: 'update', ...(fromSettings ? { fromSettings: true as const } : {}) })
  }
  const memorySupport = memoryAvailability(status, conn.state === 'up')
  const openMemory = (): void => {
    setMemoryOpened(true)
    setModal({ type: 'memory', fromSettings: true })
  }

  const startDaemon = (): void => {
    setStarting(true)
    setBannerError(null)
    bridge.startDaemon().then(
      () => setStarting(false),
      (e: unknown) => { setStarting(false); setBannerError(errorText(e)) },
    )
  }

  const copy = (text: string): void => {
    bridge.copyText(text).then(() => { setCopied(text); window.setTimeout(() => setCopied(null), 1600) }, () => { /* буфер недоступен */ })
  }

  // --- горячие клавиши ---------------------------------------------------------------
  const onHot = useRef<(a: HotAction, e: KeyboardEvent) => void>(() => {})
  onHot.current = (a, e) => {
    switch (a.type) {
      case 'openFiles':
        if (modal) return
        e.preventDefault(); showFiles(); return
      case 'quickSwitch':
        if (modal) return
        e.preventDefault()
        if (mobile) setMobileNavOpen(true)
        else setSidebarHidden(false)
        requestAnimationFrame(() => {
          const search = document.querySelector<HTMLElement>('[data-testid="chat-filter"]')
          const rail = document.querySelector<HTMLElement>('[data-testid="rail-project"]')
          const target = search ?? rail
          target?.focus()
        })
        return
      case 'toggleSidebar':
        if (modal) return
        e.preventDefault()
        setSidebarHidden((v) => !v)
        return
      case 'newAgent':
        // Шаг B: черновик сразу, фокус в поле (§3.5). Папка — открытого чата, черновика, иначе последняя. Модал — игнор;
        // открытое меню черновика закрывается само (черновик сменился).
        if (modal) return
        e.preventDefault()
        openDraft(null)
        return
      case 'selectAgent': {
        // ⌘1…9 — первые видимые беседы единственного списка, с учётом поиска.
        if (modal) return
        const visible = [...document.querySelectorAll<HTMLElement>('.chat-section [data-sidebar-chat]')].filter((el) => !el.closest('details:not([open])'))
        const names = [...new Set(visible.map((el) => el.dataset.agent).filter((name): name is string => !!name))]
        const name = names[a.index]
        if (name) { e.preventDefault(); select(name) }
        return
      }
      case 'search':
        if (modal && modal.type !== 'search') return
        e.preventDefault()
        if (modal?.type === 'search') document.querySelector<HTMLInputElement>('[data-testid="search-input"]')?.select()
        else setModal({ type: 'search' })
        return
      case 'userJump':
        if (modal || !current || !userJumpAllowed(document.activeElement as HTMLElement | null)) return
        e.preventDefault()
        setUserJump((j) => ({ dir: a.dir, nonce: (j?.nonce ?? 0) + 1 }))
        return
      case 'help':
        e.preventDefault()
        setModal((m) => (m?.type === 'help' ? null : m ?? { type: 'help' }))
        return
      case 'settings':
        e.preventDefault()
        if (conn.state === 'up') setModal((m) => (m?.type === 'settings' ? null : m ?? { type: 'settings' }))
        return
      case 'toggleInbox':
        if (modal) return
        e.preventDefault()
        toggleInbox()
        return
      case 'nextWaiting': {
        e.preventDefault()
        goNextWaiting()
        return
      }
      case 'snooze': {
        // Отложить: текущая уходит в конец своего класса очереди (до нового события внимания) — и к следующей.
        if (modal || !current) return
        e.preventDefault()
        const after = snooze(snoozed, current)
        setSnoozed(after)
        const next = nextWaiting(agents, current.name, after)
        if (next) select(next)
        return
      }
      case 'markUnread':
        if (modal || !current) return
        e.preventDefault()
        markUnread(current.name)
        return
      case 'approveFocused': {
        if (schedulesOpen || (e.target as Element | null)?.closest?.('.temporary-chat, .inbox-flow-decision')) { e.preventDefault(); return }
        // ⌘↵ из поля реплики — только свой запрос текущей сессии; вне поля — любой видимый (свой или в открытом Inbox).
        const fromComposer = (e.target as { getAttribute?(n: string): string | null } | null)?.getAttribute?.('data-testid') === 'composer'
        const target = fromComposer ? composerApproves(focused, current?.name ?? null) : focused
        if (modal || !target || (filesOpen && filesExpanded)) return
        if (hiddenParent === target.sessionId && !(inboxOpen && inboxShown.perms.some((p) => p.id === target.id))) return
        // Вопрос модели ⌘↵ не «разрешает»: на него отвечают выбором в карточке.
        if (isQuestionTool(target.toolName)) return
        e.preventDefault()
        approve(target.id)
        return
      }
      case 'escape': {
        const info = document.querySelector<HTMLDetailsElement>('.chat-info[open], .health-menu[open]')
        if (!modal && info) { e.preventDefault(); const fromInfo = info.contains(document.activeElement); info.open = false; if (fromInfo) info.querySelector('summary')?.focus(); return }
        if (modal) { e.preventDefault(); setModal(null); return }
        if (schedulesOpen) return
        // Меню и поле обрабатывают Esc первыми; здесь закрытие при фокусе вне черновика.
        if (draft && !draftState[draft.id]?.sending) { e.preventDefault(); if (draftDirty.current[draft.id] ?? !draftEmpty(draft)) setModal({ type: 'discard-draft', id: draft.id }); else discardDraft(draft.id); return }
        if (runtimeOpen) { e.preventDefault(); closeSessionPanel(); return }
        if (filesOpen) { e.preventDefault(); closeFiles(); return }
        if (current && statusView(current.status).busy) { e.preventDefault(); setModal({ type: 'stop', name: current.name }) }
        return
      }
    }
  }
  useEffect(() => {
    const h = (e: KeyboardEvent): void => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return
      const a = hotkeyAction(e, IS_MAC)
      if (a) onHot.current(a, e)
    }
    window.addEventListener('keydown', h)
    return () => window.removeEventListener('keydown', h)
  }, [])

  useEffect(() => {
    if (!flowsActive) return
    const shortcut = (event: MessageEvent): void => {
      if (event.source !== flowFrame.current?.contentWindow || event.data?.type !== 'pult:flow-shortcut' || typeof event.data.key !== 'string') return
      const key = new KeyboardEvent('keydown', event.data)
      const action = hotkeyAction(key, IS_MAC)
      if (action && ['settings', 'quickSwitch', 'newAgent'].includes(action.type)) onHot.current(action, key)
    }
    window.addEventListener('message', shortcut)
    return () => window.removeEventListener('message', shortcut)
  }, [flowsActive])
  useEffect(() => {
    const onFlowMessage = (event: MessageEvent): void => {
      const frame = flowFrame.current?.contentWindow
      const pending = pendingFlowAttempt.current
      if (!frame || event.source !== frame || !pending) return
      if (event.data?.type === 'pult:flow-ready') frame.postMessage({type:'pult:flow-open-attempt', ...pending}, '*')
      if (event.data?.type === 'pult:flow-attempt-received' && pending.runId === event.data.runId && pending.attemptId === event.data.attemptId) pendingFlowAttempt.current = null
    }
    window.addEventListener('message', onFlowMessage)
    return () => window.removeEventListener('message', onFlowMessage)
  }, [])
  const openFlows = (): void => {
    setSchedulesOpen(false)
    setFlowView('active')
    setMobileNavOpen(false)
    setInboxOpen(false)
    requestAnimationFrame(() => document.querySelector<HTMLHeadingElement>('#flow-workspace-heading')?.focus())
  }
  const effectiveSidebarHidden = mobile ? !mobileNavOpen : sidebarHidden
  const openTemporary = (id: string): void => {
    showConversation()
    leaveDraft()
    setInboxOpen(false); setMobileNavOpen(false)
    temporaryChats.activate(id)
  }
  const newTemporary = (): void => {
    showConversation()
    leaveDraft()
    setInboxOpen(false); setMobileNavOpen(false)
    void temporaryChats.start()
  }
  const summaryShown = appearance.mode === 'expanded' && !!current && !draft && !inboxOpen && !filesOpen && !runtimeOpen && !mobile
  const toggleNavigation = (): void => { if (mobile) setMobileNavOpen((v) => !v); else setSidebarHidden((v) => !v) }
  const workspaceActions = <WorkspaceActions sidebarHidden={effectiveSidebarHidden} onSidebar={toggleNavigation}
    filesOpen={filesOpen} runtimeOpen={runtimeOpen}
    {...(current && bridge.listFiles && bridge.previewFile ? { onFiles: () => filesOpen ? closeFiles() : showFiles() } : {})}
    {...(current && conn.state === 'up' ? { onRuntime: toggleRuntime } : {})}
    {...(draft || !current ? { mode: appearance.mode, onMode: (mode) => setAppearance({ mode }) } : {})} />
  return (
    // Реплики модели копируют код и открывают ссылки через мост — без прокидывания пропсов по ленте.
    <MdBridgeContext.Provider value={bridge}>
    <FilePreviewContext.Provider value={current && bridge.previewFile && bridge.listFiles ? { open: showFiles, basePath: current.cwd } : null}>
    <div className="app" data-conn={conn.state} data-interface-mode={appearance.mode} data-nav-open={mobileNavOpen ? "true" : "false"}>



      {mobile && mobileNavOpen && <button type="button" className="navigation-scrim" aria-label={tr("Закрыть навигацию")} onClick={() => setMobileNavOpen(false)} />}
      <WorkspaceLayout mode={appearance.mode} sidebarHidden={effectiveSidebarHidden} inboxOpen={inboxOpen || summaryShown} filesOpen={filesOpen || runtimeOpen} filesExpanded={filesOpen && filesExpanded}>
        <div className="agents-col">
          <ProjectTree mode={appearance.mode} flowsActive={flowsActive} onOpenFlows={openFlows} groups={groups} selected={current?.name ?? null} revealSend={revealSend} now={now} collapsed={collapsed}
            temporaryChats={temporaryChats.listing?.chats ?? []} activeTemporaryId={flowsActive ? null : temporaryChats.activeId}
            onSelectTemporary={openTemporary} onNewTemporary={newTemporary}
            temporaryAvailable={conn.state === 'up' && !!temporaryChats.listing?.capabilities.some((item) => item.available)} temporaryStarting={temporaryChats.starting}
            drafts={drafts} activeDraft={draft?.id ?? null} onDiscardDraft={discardDraft}
            onOpenDraft={(id) => {
              showConversation()
              temporaryChats.activate(null)
              setMobileNavOpen(false)
              // Открыл сам — поле черновика из ссылки дальше ведёт себя как обычное (фокус).
              setQuietDrafts((q) => { if (!q.has(id)) return q; const n = new Set(q); n.delete(id); return n })
              if (id !== activeDraft) { leaveDraft(); setActiveDraft(id) }
            }}
            onSelect={select} onNew={(cwd) => openDraft(cwd)} onToggle={toggleProject}
            onAddProject={() => void addProject()} onPin={pinProject}
            onHide={(path, sessions, busy) => setModal({ type: 'hide', path, sessions, busy })}
            archived={archivedViews} onRename={(name) => setModal({ type: 'rename', name })}
            onArchive={archiveSession} onRemove={(name) => setModal({ type: 'rm', name })} onExport={exportAgent}
            onReveal={(p) => void bridge.revealPath(p)} onBrowser={setBrowser} />
      <Header conn={conn} status={status} statusAt={statusAt} now={now} guard={guard} usage={ui.usage}
        providers={providers} providersChecking={providersChecking} onProvidersCheck={() => void checkProviders()}
        doctorTone={doctorTone(doctor.report)} inboxCount={inboxNums.all} inboxOpen={inboxOpen}
        sidebarHidden={sidebarHidden} onToggleSidebar={() => setSidebarHidden((v) => !v)}
        runtimeOpen={runtimeOpen} runtimeAvailable={!!current && conn.state === 'up'} onRuntime={toggleRuntime}
        filesOpen={filesOpen} filesAvailable={!!current && !!bridge.listFiles && !!bridge.previewFile} onFiles={() => filesOpen ? closeFiles() : showFiles()}
        onMaintenance={() => setModal({ type: 'maintenance' })}
        onDoctor={() => { setModal({ type: 'doctor' }); if (!doctor.loading) void runDoctor() }}
        onAddProject={() => void addProject()} onExternal={() => setModal({ type: 'external' })}
        onHelp={() => setModal({ type: 'help' })} onSettings={() => setModal({ type: 'settings' })}
        onNews={() => openUpdate()} update={updateIcon} onUpdate={() => openUpdate()}
        schedulesOpen={schedulesOpen} onSchedules={() => {
          if (schedulesOpen) { showConversation(); return }
          setSchedulesOpen(true); setMobileNavOpen(false); setInboxOpen(false)
        }}
        onInbox={toggleInbox}
        onGuardRecheck={() => { setModal({ type: 'doctor' }); void runDoctor() }}
        noticeTone={view.banner || blocked.length || guard.tone === 'fail' || bannerError ? 'fail' : updateView || updNote || settings?.disk?.status.state === 'low' ? 'wait' : undefined}>
      {view.banner && (
        <div className="banner banner-fail" role="alert" data-testid="conn-banner">
          <Icon name="alert" />
          <span className="grow" title={view.reason ?? undefined}>
            <b>{tr("Демон недоступен.")}</b> {view.banner}{tr(" Сессии ждут его: их ходы и история вернутся после запуска.")}{view.reasonVisible && view.reason ? <span className="banner-err"> {view.reason}</span> : null}
          </span>
          {bannerError && <span className="banner-err">{bannerError}</span>}
          <button type="button" className="btn btn-primary" onClick={startDaemon} disabled={starting} data-testid="start-daemon">
            {starting ? tr('запускаю…') : tr('Запустить демона')}
          </button>
        </div>
      )}
      {!view.banner && blocked.map((b) => (
        <div key={b.provider} className="banner banner-fail" role="alert" data-testid="provider-blocked">
          <Icon name="alert" />
          <span className="grow"><b>{tr("Провайдер ")}{b.provider}{tr(" остановлен целиком.")}</b> {b.reason ?? ''}{tr(" — проверь VPN и вход, потом сними остановку.")}</span>
          <button type="button" className="btn" onClick={() => resetProvider(b.provider)} data-testid="provider-reset">{tr("Снять остановку")}</button>
        </div>
      ))}
      {!view.banner && (
        <UpdateBanner view={updateView} busy={updBusy} onAction={() => openUpdate()}
          onNotes={() => openUpdate()}
          onDismiss={(v) => { const next = addDismissed(updDismissed, v); setUpdDismissed(next); store.set('pult.updateDismissed', JSON.stringify(next)) }} />
      )}
      {!view.banner && !updateView && updNote && (
        <div className="banner banner-update" role="status" data-testid="update-latest">
          <Icon name="info" />
          <span className="grow">{updNote}</span>
          <button type="button" className="btn btn-ghost btn-sm" title={tr("Скрыть")} aria-label={tr("Скрыть")} onClick={() => setUpdNote(null)}><Icon name="x" /></button>
        </div>
      )}
      {!view.banner && bannerError && (
        <div className="banner banner-wait" role="alert" data-testid="action-error">
          <Icon name="alert" />
          <span className="grow">{bannerError}</span>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setBannerError(null)}><Icon name="x" /></button>
        </div>
      )}

      {conn.state === 'up' && settings?.disk?.status.state === 'low' && <div className="banner" role="status" data-testid="disk-warning" style={{ flexWrap: 'wrap' }}>
        <Icon name="alert" /><span className="grow" style={{ flex: '1 1 240px', minWidth: 0 }} title={settings.disk.status.path}>{tr('Мало места на диске с данными Pult.')} {freeDiskText(settings.disk.status)}</span>
        <button type="button" className="btn" onClick={openCleanupDraft} data-testid="disk-cleanup">{tr('Начать уборку')}</button>
        <button type="button" className="btn" onClick={() => setModal({ type: 'settings', section: 'storage' })}>{tr('Настройки хранения')}</button>
      </div>}

      </Header>
          <div className="ag-foot mono journal" data-testid="event-count" title={tr("Курсор журнала демона (служебный, скрыт с экрана)")}>{tr("журнал #")}{ui.lastId}</div>
        </div>
        <div className={`conv-col${flowsActive ? ' flows-active' : ''}`}>
        {flowView !== 'unopened' && <section className="flow-screen" hidden={!flowsActive} aria-labelledby="flow-workspace-heading">
          {flowsActive && <header className="conv-head">
            <div className="conv-title"><h2 id="flow-workspace-heading" tabIndex={-1}>{tr('Потоки')}</h2></div>
            <button type="button" className="btn" data-testid="flows-back" onClick={() => {
              showConversation()
              requestAnimationFrame(() => {
                const input = document.querySelector<HTMLElement>('[data-testid="composer"], [data-testid="draft-input"]')
                const navigation = document.querySelector<HTMLElement>('[data-testid="toggle-sidebar"]')
                const target = input ?? navigation
                target?.focus()
              })
            }}>{tr('К беседам')}</button>
            {workspaceActions}
          </header>}
          <iframe ref={flowFrame} src="flows/index.html" title={tr('Редактор флоу')} data-testid="flow-workspace" />
        </section>}
        {schedulesOpen && <TaskSchedules bridge={bridge} online={conn.state === 'up'} consent={consentNow}
          onBack={() => { showConversation(); requestAnimationFrame(() => document.querySelector<HTMLButtonElement>('[data-testid="toggle-schedule"]')?.focus()) }}
          onOpenChat={(name) => { void refreshAgents(); select(name) }} onGrantFull={grantFull}
          headerActions={<WorkspaceActions sidebarHidden={effectiveSidebarHidden} onSidebar={toggleNavigation} filesOpen={false} runtimeOpen={false} />} />}
        {!flowsActive && !schedulesOpen && <>
        {!!temporaryChats.error && <div className="strip strip-fail" role="status" data-testid="temporary-error">{temporaryErrorMessage(temporaryChats.error)}<button type="button" className="chrome-icon" aria-label={tr('Закрыть')} onClick={temporaryChats.clearError}><Icon name="x" /></button></div>}
        {temporaryChats.activeId ? (temporaryChats.snapshot ? (
          <TemporaryChat key={`${temporaryChats.snapshot.epoch}:${temporaryChats.snapshot.id}`} chat={temporaryChats.snapshot}
            capabilities={temporaryChats.listing?.capabilities ?? []} catalog={providers} online={conn.state === 'up'} headerActions={workspaceActions}
            onDraft={temporaryChats.draft} onConfigure={temporaryChats.configure} onPrompt={temporaryChats.prompt} onStop={temporaryChats.stop}
            onEnd={(identity) => setModal({ type: 'temporary-end', identity })}
            copyText={(text) => bridge.copyText(text)} openExternal={async (url) => { await followLink(bridge, url, url) }} />
        ) : <section className="conv temporary-chat" data-testid="temporary-loading"><header className="conv-head"><h2>{tr('Временный чат')}</h2>{workspaceActions}</header><div className="conv-empty">{tr('Загружаю временный чат…')}</div></section>) : draft ? (
          <DraftView key={draft.id} headerActions={workspaceActions} draft={draft} env={envFor(draft.cwd)} catalog={providers} checking={providersChecking} now={now}
            recent={recent} projects={groups.filter((g) => g.scope !== 'general').map((g) => g.path)} sending={!!draftState[draft.id]?.sending} error={draftState[draft.id]?.error ?? null}
            online={conn.state === 'up'} foreign={foreignDrafts.has(draft.id)} obstructed={modal !== null} filePaths={filePaths}
            commands={draft.scope === 'general' || draft.cwd ? (force) => draftCommands(draft.provider, draft.scope, draft.cwd, force) : null}
            onDirtyChange={(dirty) => { draftDirty.current[draft.id] = dirty }}
            onClose={(dirty) => { if (dirty) setModal({ type: 'discard-draft', id: draft.id }); else discardDraft(draft.id) }}
            noAutoFocus={quietDrafts.has(draft.id)} menuReset={draftMenuReset}
            onAttachments={(items) => updateDraft(draft.id, (x) => ({ ...x, attachments: items }))}
            onRestoreText={(text) => { updateDraft(draft.id, (x) => ({ ...x, text })) }}
            onFork={() => forkDraft(draft.id)}
            onOpenChat={(name) => { if (records.some((r) => r.name === name)) select(name); else setBannerError(tr`Чата ${name} уже нет`) }}
            onChange={(d) => updateDraft(d.id, () => d)} onText={(text) => updateDraft(draft.id, (x) => ({ ...x, text }))}
            onFolder={(cwd) => setDraftFolder(draft.id, cwd)} onPickSystemFolder={() => void pickDraftFolder(draft.id)}
            onApproval={(a) => draftApproval(draft.id, a)} onSend={(f) => void startDraft(draft.id, f)} onDiscard={() => discardDraft(draft.id)}
            onCheckProviders={() => void checkProviders()} onClaim={() => void claimDraft(draft.id)} />
        ) : current ? (
          <Conversation key={current.name} headerActions={workspaceActions} menuExtras={modeMenuItems(appearance.mode, (mode) => setAppearance({ mode }))} agent={current} items={currentItems} now={now}
            historyLoading={ui.hydration[current.name] === 'loading'} loadEvents={loadEvents}
            earlier={ui.earlier[current.name]} onLoadEarlier={() => loadEarlier(current.name)}
            scrollTo={jump && jump.name === current.name && jumpState === 'ready'
              ? { eventId: jump.eventId, nonce: jump.nonce, kind: jump.kind, ...(jump.parentId !== undefined ? { parentId: jump.parentId } : {}) } : null}
            onScrolled={onScrolled} onParentVisibility={onParentVisibility} userJump={userJump}
            usage={ui.usage[current.provider]} focusedPerm={ownFocused?.id ?? null} permBusy={permBusy} link={conn.state}
            sending={send.sending} sendError={send.error}
            pending={pendingBubble(outgoing, current.name, currentItems)}
            onSend={sendPrompt} onAsyncAnswer={async (questionId, answers) => { await bridge.call('agent.question.answer', { name: current.name, questionId, answers }); await refreshAgents() }} filePaths={filePaths}
            commands={slashCommands}
            onQueueRemove={(id) => queueCall('agent.queue.remove', { name: current.name, id })}
            onQueueMove={(id, to) => queueCall('agent.queue.move', { name: current.name, id, to })}
            onQueueResume={() => queueCall('agent.queue.resume', { name: current.name })}
            {...(current.provider === 'codex' ? { onQueueSend: async (id: string) => { try { await bridge.call('agent.queue.send', { name: current.name, id }) } finally { await refreshAgents() } } } : {})}
            onQueueEdit={queueEditApi(current.name)} onHelp={() => setModal({ type: 'help' })} onRename={(title) => renameAgent(current.name, title)}
            onStop={() => setModal({ type: 'stop', name: current.name })}
            onRemove={() => setModal({ type: 'rm', name: current.name })}
            onReveal={(p) => void bridge.revealPath(p)}
            menu={{
              onRename: (name) => setModal({ type: 'rename', name }),
              onReveal: (path) => void bridge.revealPath(path),
              onExport: exportAgent,
              onBrowser: setBrowser,
              onArchive: archiveSession,
              onRemove: (name) => setModal({ type: 'rm', name }),
            }}
            onApprove={approve} onDeny={deny} onAnswer={answer} onFocusPerm={setFocusChosen}
            onOpenInbox={(permId) => { setInboxOpen(true); setFocusChosen(permId) }}
            {...(settingsOk && conn.state === 'up' ? { onConfigure: (pick: SettingsPick) => configureAgent(current.name, pick) } : {})}
            catalog={providers} windows={windows} consent={consentNow} />
        ) : (
          <section className="conv"><header className="conv-head"><div className="conv-title"><h2>{tr("Пульт")}</h2></div>{workspaceActions}</header>
            <div className="conv-empty" data-testid="conv-empty">
              <h3>{conn.state !== 'up' ? tr('Жду демона') : agents.length ? tr('Открой сессию слева') : tr('Здесь будет разговор')}</h3>
              <div>{agents.length
                ? tr('Выбери беседу слева. Вверху списка — агенты, которые ждут ответа, затем работающие и недавние.')
                : tr('Нажми «Новый чат» и напиши, что сделать — папка и настройки уже подставлены. Разрешения всех чатов собираются в Inbox справа.')}</div>
            </div>
          </section>
        )}
        </>}
        </div>
        {summaryShown && current && <ConversationSummary agent={current} items={currentItems} />}
        {current && bridge.previewFile && bridge.listFiles && <FileWorkspace bridge={bridge} sessionId={current.name} cwd={current.cwd}
          open={filesOpen} expanded={filesExpanded} request={fileRequest} onClose={closeFiles}
          onExpand={() => setSessionPanel(current, { kind: 'files', expanded: window.innerWidth < 1200 || !filesExpanded })} />}
        {current && runtimeOpen && <RuntimePanel key={current.name} bridge={bridge} sessionId={current.name} obstructed={modal !== null} onClose={closeSessionPanel} />}
        {inboxOpen && (
          <Inbox items={inboxShown.perms} cards={inboxShown.sessions} systemCards={systemShown} filter={inboxFilter} counts={inboxNums} onFilter={setInboxFilter}
            decisions={inboxFilter === 'all' ? flowDecisions.items : []} decisionBusy={flowDecisions.busy}
            decisionMessage={inboxFilter === 'all' ? flowDecisions.listError || flowDecisions.resultMessage : ''}
            onFlowDecision={flowDecisions.resolve}
            onFlowAttempt={({runId, attemptId}) => {
              pendingFlowAttempt.current = {runId, attemptId}
              openFlows()
              flowFrame.current?.contentWindow?.postMessage({type:'pult:flow-open-attempt', runId, attemptId}, '*')
            }}
            onSystemAction={(id) => {
              const card = providerSystemCards.find(item => item.id === id)
              if (card?.action === 'reconnect') void providerUpdates.reconnect()
              else if (card) { void refreshStatus(); void providerUpdates.refresh(true) }
            }}
            onSystemDetails={() => setModal({ type: 'maintenance' })}
            agents={agents} focused={focused?.id ?? null} busy={permBusy} retrying={retrying} now={now}
            waitingCount={waitingTotal} onNextWaiting={goNextWaiting} onJumpPerm={jumpToPerm}
            onFocus={setFocusChosen} onApprove={approve} onDeny={deny} onAnswer={answer} onClose={() => setInboxOpen(false)}
            onOpen={select} onRetry={retryAgent}
            onStop={(name, upTo, turnId) => {
              // Стоп только зависшего хода: он уже кончился — демон ответит `stopped: false` и ничего не тронет.
              bridge.call('agent.stop', { name, ...(turnId ? { turnId } : {}) }).catch((e: unknown) => setBannerError(errorText(e)))
              markSeen(name, upTo)
            }}
            onWait={markSeen} />
        )}
      </WorkspaceLayout>

      {modal?.type === 'external' && <ExternalSessions bridge={bridge} taken={records.map((r) => r.name)} onClose={() => setModal(null)}
        onImported={(name) => { select(name); setModal(null); void refreshAgents() }} />}
      {modal?.type === 'maintenance' && <MaintenancePanel bridge={bridge} conn={conn} status={status} doctor={doctor} starting={starting}
        onStart={startDaemon} onDoctor={() => setModal({ type: 'doctor' })}
        onRunDoctor={async () => { await runDoctor(); await providerUpdates.refresh(true); await refreshStatus() }} onCopy={copy}
        onReconnectProviders={() => void providerUpdates.reconnect()} reconnectingProviders={providerUpdates.reconnecting}
        onRefreshProviders={() => providerUpdates.refresh(true)}
        providerUpdateCount={providerSystemCards.filter(card => card.action === 'reconnect').length} providerConnectionError={providerUpdates.error}
        onUpdates={() => setModal({ type: 'settings', section: 'updates' })} onClose={() => setModal(null)} />}
      {modal?.type === 'doctor' && (
        <DoctorPanel report={doctor.report} groups={doctorGroupsList} loading={doctor.loading} error={doctor.error} copied={copied}
          onRerun={() => void runDoctor()} onCopy={copy} onClose={() => setModal(null)} onMcp={openMcp} />
      )}
      {modal?.type === 'mcp' && (
        <McpServersDialog listing={mcp.listing} loading={mcp.loading} error={mcp.error} saving={mcp.saving}
          onSave={saveMcp} onClose={() => setModal({ type: 'doctor' })} />
      )}
      {modal?.type === 'discard-draft' && <Confirm title={tr('Закрыть новый чат?')} testId="confirm-discard-draft" action={tr('Закрыть чат')} danger cancelFirst
        text={tr('Сообщение и вложения будут удалены.')} onCancel={() => { setModal(null); requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>('[data-testid="draft-input"]')?.focus()) }}
        onOk={() => { discardDraft(modal.id); setModal(null) }} />}
      {modal?.type === 'stop' && (
        <Confirm title={tr("Остановить ход?")} testId="confirm-stop" action={tr("Остановить")} danger
          text={<>{tr("Сессия ")}{whoIs(modal.name)}{tr(" прервёт текущий ход. Разговор сохранится — можно продолжить новой репликой.")}</>}
          onOk={() => stopAgent(modal.name)} onCancel={() => setModal(null)} />
      )}
      {modal?.type === 'temporary-end' && <Confirm title={tr('Завершить временный чат?')} testId="temporary-end-confirm" action={tr('Завершить и удалить')} danger
        text={tr('Разговор и черновик будут удалены из памяти Пульта. Восстановить их не получится.')}
        onOk={() => { const identity = modal.identity; void temporaryChats.remove(identity).then(() => setModal(null), () => setModal(null)) }} onCancel={() => setModal(null)} />}
      {modal?.type === 'help' && <HotkeysHelp onClose={() => setModal(null)} />}
      {(modal?.type === 'settings' || ((modal?.type === 'update' || modal?.type === 'memory') && modal.fromSettings)) && (
        <div hidden={modal.type !== 'settings'}><SettingsDialog active={modal.type === 'settings'} disk={settings?.disk} onDiskSave={async disk => { setSettings(await bridge.call('settings.set', { disk }) as SettingsReply) }} initialSection={modal.type === 'settings' ? modal.section : modal.type === 'memory' ? 'memory' : 'updates'} settings={settings?.newSession ?? null} catalog={providers} onSave={saveSettings} onClose={() => setModal(null)}
          memory={{ ...memorySupport, onOpen: openMemory }}
          language={settings?.language ?? 'auto'}
          usage={ui.usage} now={now} usageRefreshing={providersChecking} onUsageRefresh={() => { void checkProviders(); void refreshStatus() }}
          {...(settings?.attachments ? { retentionDays: settings.attachments.retentionDays, onRetentionChange: async (retentionDays: 7|30|90|null) => { setSettings(await bridge.call('settings.set', { attachments: { retentionDays } }) as SettingsReply) } } : {})}
          languageSupported={!!bridge.reloadWindow && !!bridge.language}
          languageOverride={bridge.languageOverride ?? null}
          autoCheck={settings?.updates?.check ?? null}
          {...(settings?.network ? {
            netGuard: {
              rule: settings.network.guard,
              modelGuards: settings.network.modelGuards,
              modelGuardsClosed: settings.network.modelGuardsClosed,
              checks: [...guardFromExits(settings.network.exits), ...guardFromDoctor(doctor.report), ...ui.guard],
              checking: doctor.loading,
              onCheck: () => { void runDoctor().then(() => refreshSettings()) },
            },
          } : {})}
          {...(settings?.access ? { access: { consent: settings.access.consent, onRevoke: revokeFull } } : {})}
          {...(settings?.codexRules ? {
            rules: {
              list: settings.codexRules,
              sessionLabel: (name: string) => {
                const a = agents.find((x) => x.name === name)
                return a ? (a.title ? `«${a.title}» (${name})` : name) : null
              },
              onRevoke: revokeRule,
            },
          } : {})}
          updates={{
            status: status?.update, packageVersion: status?.update?.current ?? (conn.state === 'up' ? conn.daemon.version : null), windowVersion,
            checking: updCheck.checking, error: updCheck.error, applyError: updCheck.applyError, busy: updBusy, now,
            onCheck: checkUpdates, onApply: applyUpdate, onNotes: () => openUpdate(true),
          }} /></div>
      )}
      {modal?.type === 'update' && <UpdateDialog status={status?.update} windowVersion={windowVersion} busy={updBusy} checking={updCheck.checking} error={updCheck.error} applyError={updCheck.applyError} now={now}
        onAction={applyUpdate} onCheck={checkUpdates} onExternal={(url) => { void followLink(bridge, url, url) }}
        onClose={() => setModal(modal.fromSettings ? { type: 'settings', section: 'updates' } : null)} />}
      {memoryOpened && <MemoryDialog bridge={bridge} active={modal?.type === 'memory'} available={memorySupport.available} availabilityError={memorySupport.error}
        initialSession={current?.scope === 'general' ? undefined : current?.name} online={conn.state === 'up'}
        onClose={() => setModal(modal?.type === 'memory' && modal.fromSettings ? { type: 'settings', section: 'memory' } : null)} />}
      {modal?.type === 'configure' && (
        <Confirm testId="confirm-configure" danger
          title={tr('Разговор не влезет в окно модели')}
          action={tr('Всё равно сменить')}
          text={<>{modal.text ?? (modal.pick.kind === 'model' ? tr`${modal.pick.misfit ?? ''}: разговор сессии больше окна модели ${modal.pick.model}` : '')}{tr(". Сменить модель сессии ")}{whoIs(modal.name)}{tr(" всё равно? Первый ход после смены модели дороже — кэш промпта у каждой модели свой.")}</>}
          onOk={() => configureAgent(modal.name, modal.pick, true)} onCancel={() => setModal(null)} />
      )}
      {modal?.type === 'consent' && (
        <ConsentDialog busy={consentState.busy} error={consentState.error}
          onGrant={() => void grantAndConfigure(modal.name, modal.pick)} onKeep={() => setModal(null)} />
      )}
      {modal?.type === 'consent-draft' && (
        <ConsentDialog busy={consentState.busy} error={consentState.error}
          onGrant={() => void grantForDraft(modal.id, modal.approval)} onKeep={() => { setModal(null); focusDraftInput() }} />
      )}
      {modal?.type === 'search' && <SearchDialog run={runSearch} labelOf={labelOf} now={now} onOpen={openHit} onClose={() => setModal(null)} />}
      {modal?.type === 'rename' && (
        <RenameDialog name={modal.name} title={agents.find((a) => a.name === modal.name)?.title ?? ''}
          onSave={(title) => renameAgent(modal.name, title)} onClose={() => setModal(null)} />
      )}
      {modal?.type === 'hide' && modal.busy.length > 0 && (
        <Confirm title={tr("Пока нельзя убрать")} testId="confirm-hide-busy" action={tr("Понятно")}
          text={<>{tr("Папка ")}<b>{projectName(modal.path)}</b>{tr(": сначала останови ")}{modal.busy.map((n, i) => <span key={n}>{i ? ', ' : ''}{whoIs(n)}</span>)} —
            {modal.busy.length === 1 ? tr(' она работает или ждёт тебя') : tr(' они работают или ждут тебя')}{tr(". Убрать в архив занятую сессию — потерять её из виду посреди дела.")}</>}
          onOk={() => setModal(null)} onCancel={() => setModal(null)} />
      )}
      {modal?.type === 'hide' && modal.busy.length === 0 && (
        <Confirm title={tr("Убрать из списка?")} testId="confirm-hide" action={tr("Убрать")}
          text={<>{tr("Папка ")}<b>{projectName(modal.path)}</b>: {modal.sessions.length} {plural(modal.sessions.length, tr('сессия уйдёт'), tr('сессии уйдут'), tr('сессий уйдут'))}{tr(" в архив, папка на диске не трогается. Новая сессия в этой папке вернёт её в список.")}</>}
          onOk={() => hideProject(modal.path, modal.sessions)} onCancel={() => setModal(null)} />
      )}
      {modal?.type === 'rm' && (
        <Confirm title={tr("Удалить сессию?")} testId="confirm-rm" action={tr("Удалить")} danger
          text={<>{tr("Сессия ")}{whoIs(modal.name)}{tr(" исчезнет из списка, её лента — тоже. Папка и worktree на диске останутся.")}</>}
          onOk={() => removeAgent(modal.name)} onCancel={() => setModal(null)} />
      )}
    </div>
    </FilePreviewContext.Provider>
    </MdBridgeContext.Provider>
  )
}
