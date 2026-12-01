//! Ordinary Codex Worker over one owned, shared app-server connection. Trusted
//! host configuration only; no RPC endpoint or provider login/model selection IO.
//! An owned parent can wait for explicitly tracked Codex subagents. Unconfirmed
//! background work retires the host and requires process cleanup.
//! Host installs panic_guard before callbacks. Driver owns the final status event.
//! Automatic model-capacity replay and ephemeral UI phase delivery are excluded.
//! Three consecutive provider retry notifications block only their owned ticket.
use crate::codex_events::{self, AgentActivity, Normalizer, Redactor, Subagents};
use crate::codex_process::{self, Cleanup, CleanupStatus, Connection};
use crate::codex_rpc::{Client, Event, ResponsePermit, RpcError};
use crate::prompt_attachments::{self, PromptAttachment, PromptAttachmentScope};
use crate::turn_completion::WorkerCompletion;
use crate::turn_coordinator::{Outcome, Ticket};
use crate::turn_driver::{
    DispatchDecision, DispatchGate, EventSink, Started, Task, Worker, WorkerError,
};
use crate::turn_snapshot::{Approval, Provider, SessionKey, TurnSnapshot};
use crate::worker_process::Launch;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::future::{Future, poll_fn};
use std::io::{self, Write};
use std::path::PathBuf;
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, AtomicU8, AtomicUsize, Ordering},
};
use std::task::{Context, Poll, Waker};
use std::time::Duration;
use tokio::sync::{Notify, OwnedSemaphorePermit, Semaphore, mpsc, oneshot, watch};
use tokio::task::JoinSet;
use tokio::time::Instant;
const PREPARING: u8 = 0;
const EXECUTING: u8 = 1;
const TERMINAL: u8 = 2;
const QUARANTINED: u8 = 3;
const MAX_TRACKED_ITEMS: usize = 256;
const MAX_CHILD_DEPTH: u8 = 32;
fn error(code: &str, message: &str) -> WorkerError {
    WorkerError {
        code: code.into(),
        message: message.into(),
    }
}
fn failure(code: &str, message: &str) -> Outcome {
    Outcome::Failure {
        code: code.into(),
        message: message.into(),
    }
}
fn unavailable() -> WorkerError {
    error("provider_unavailable", "Codex host is unavailable")
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HostStatus {
    Starting,
    Ready,
    Retiring,
    Stopped,
    Unconfirmed,
}
#[derive(Clone, Copy)]
pub struct Limits {
    pub sessions: usize,
    pub jobs: usize,
    pub event_slots: usize,
    pub event_bytes: usize,
    pub approvals: usize,
    pub completed_turns: usize,
}
impl Default for Limits {
    fn default() -> Self {
        Self {
            sessions: 64,
            jobs: 64,
            // A native turn can emit a burst before its start reply unlocks
            // the consumer. Match the RPC event queue and keep the byte cap.
            event_slots: 64,
            event_bytes: 32 * 1024 * 1024,
            approvals: 8,
            completed_turns: 1024,
        }
    }
}
#[derive(Clone, Copy)]
pub struct Timeouts {
    pub process: codex_process::Timeouts,
    pub control: Duration,
    pub interrupt: Duration,
    pub background: Duration,
}
impl Default for Timeouts {
    fn default() -> Self {
        Self {
            process: codex_process::Timeouts::default(),
            control: Duration::from_secs(30),
            interrupt: Duration::from_secs(3),
            background: Duration::from_secs(3600),
        }
    }
}
pub struct HostConfig {
    pub launch: Launch,
    pub fingerprint: String,
    pub limits: Limits,
    pub timeouts: Timeouts,
}
pub type RedactorFactory = Arc<dyn Fn() -> Box<dyn Redactor> + Send + Sync>;
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum SandboxMode {
    ReadOnly,
    WorkspaceWrite,
    Full,
}
/// Validated, bounded provider policy. This is authority metadata, never redacted JSON.
pub struct PreparedSandbox {
    pub mode: SandboxMode,
    pub network_access: Option<bool>,
    pub writable_roots: Vec<PathBuf>,
    pub exclude_slash_tmp: Option<bool>,
    pub exclude_tmpdir_env_var: Option<bool>,
}
/// Immutable trusted persistence request, freshly created for every prepare,
/// including warm reuse. The store must check session incarnation and ticket.
pub struct ThreadPrepared {
    session: SessionKey,
    ticket: Ticket,
    native_thread_id: String,
    fork_source: Option<String>,
    cwd: PathBuf,
    model: String,
    sandbox: PreparedSandbox,
    seal: Arc<()>,
}
impl ThreadPrepared {
    pub fn session(&self) -> &SessionKey {
        &self.session
    }
    pub fn ticket(&self) -> &Ticket {
        &self.ticket
    }
    pub fn native_thread_id(&self) -> &str {
        &self.native_thread_id
    }
    pub(crate) fn fork_source(&self) -> Option<&str> {
        self.fork_source.as_deref()
    }
    pub fn cwd(&self) -> &std::path::Path {
        &self.cwd
    }
    pub fn model(&self) -> &str {
        &self.model
    }
    pub fn sandbox(&self) -> &PreparedSandbox {
        &self.sandbox
    }
    /// Call only after the exact request has durably committed, or an idempotent
    /// checked read proves that its current incarnation already has this value.
    pub fn acknowledge(self) -> ThreadReceipt {
        ThreadReceipt { seal: self.seal }
    }
}
/// Single-use proof bound privately to one prepare request; not forgeable or cloneable.
pub struct ThreadReceipt {
    seal: Arc<()>,
}
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum ThreadStoreError {
    /// Known rejection before mutation, e.g. removed/archived/stale session.
    Rejected,
    /// Persistence outcome is unconfirmed; closes admission and latches storage failure.
    Unknown,
}
pub trait ThreadStore: Send + Sync + 'static {
    /// Once polled this IO stays owned until completion, including cancellation.
    /// A permanently pending store keeps cleanup unconfirmed and retains ownership.
    fn persist(&self, request: ThreadPrepared) -> Task<Result<ThreadReceipt, ThreadStoreError>>;
}
pub struct Services {
    pub sink: Arc<dyn EventSink>,
    pub redactors: RedactorFactory,
    pub fresh_gate: Arc<dyn DispatchGate>,
    pub approval: Option<Arc<dyn ApprovalHandler>>,
    pub fatal_storage: Arc<dyn Fn() + Send + Sync>,
    pub thread_store: Arc<dyn ThreadStore>,
}
/// This capability is routed only for the active trusted ticket and native turn.
/// Raw params/permission data are intentionally not Debug or journaled here.
pub struct ApprovalContext {
    pub responder: ScopedResponder,
    pub session: SessionKey,
    pub ticket: Ticket,
    pub thread_id: String,
    pub native_turn_id: String,
    pub effective_approval: Approval,
    pub method: String,
    pub params: RawParams,
}
/// Raw input with its byte reservation. Private fields prevent async closure
/// disjoint captures from dropping the reservation while retaining the value.
/// Deliberate copies made by a trusted handler belong to that handler's budget.
pub struct RawParams {
    value: Value,
    _budget: OwnedSemaphorePermit,
}
impl std::ops::Deref for RawParams {
    type Target = Value;
    fn deref(&self) -> &Value {
        &self.value
    }
}
/// Single-use reply authority. It has no public Client or ResponsePermit escape.
/// The only lock spans the first poll of our own Client.respond enqueue; no
/// user callback runs under it. A terminal or cancellation permanently revokes it.
pub struct ScopedResponder {
    client: Client,
    permit: Option<ResponsePermit>,
    job: Arc<Job>,
}
/// Exact-ticket policy IO ownership, independent of native response/process
/// lifetime. No RPC response authority escapes through this guard.
pub(crate) struct PolicyIoGuard {
    _check: CheckGuard,
}
impl ScopedResponder {
    /// Acquire synchronously before spawning an owned approval task. Even a
    /// retired/stopped native host must wait for this IO before Ticket closure.
    pub(crate) fn retain_policy_io(&self) -> PolicyIoGuard {
        PolicyIoGuard {
            _check: CheckGuard::new(&self.job),
        }
    }
    pub async fn respond(
        mut self,
        answer: Result<Value, crate::codex_rpc::ResponseError>,
    ) -> Result<(), RpcError> {
        let client = self.client.clone();
        let permit = self.permit.take().ok_or(RpcError::InvalidPermit)?;
        let mut response = std::pin::pin!(client.respond(permit, answer));
        let mut first = true;
        poll_fn(|cx| {
            if first {
                let revoked = self.job.approval_closed.borrow();
                if *revoked {
                    return Poll::Ready(Err(RpcError::InvalidPermit));
                }
                first = false;
                response.as_mut().poll(cx)
            } else {
                response.as_mut().poll(cx)
            }
        })
        .await
    }
}
impl ScopedResponder {
    /// The check and first enqueue poll share one blocking step. Its Job guard
    /// survives an aborted approval waiter, so cleanup cannot abandon policy IO.
    pub(crate) async fn respond_checked(
        self,
        gate: Arc<dyn DispatchGate>,
        snapshot: TurnSnapshot,
        expected: Approval,
        answer: Result<Value, crate::codex_rpc::ResponseError>,
    ) -> Result<(), RpcError> {
        let io = CheckGuard::new(&self.job);
        let checked = tokio::task::spawn_blocking(move || {
            let _io = io;
            if *self.job.approval_closed.borrow() {
                return Err(RpcError::InvalidPermit);
            }
            let decision = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                gate.check(&self.job.ticket, &snapshot)
            }))
            .unwrap_or(DispatchDecision::Deny);
            let effective = match decision {
                DispatchDecision::Allow => snapshot.settings.approval,
                DispatchDecision::Restrict(mode) => mode,
                DispatchDecision::Deny => return Err(RpcError::InvalidPermit),
            };
            if effective != expected {
                return Err(RpcError::InvalidPermit);
            }
            // respond rechecks the revocable scope and synchronously enqueues
            // on its first poll, without external callbacks under its guard.
            Ok(first_poll(Box::pin(self.respond(answer))))
        })
        .await
        .map_err(|_| RpcError::InvalidPermit)??;
        checked.finish().await
    }
}
struct FirstPoll<T> {
    future: Task<T>,
    result: Poll<T>,
}
fn first_poll<T>(mut future: Task<T>) -> FirstPoll<T> {
    let result = future
        .as_mut()
        .poll(&mut Context::from_waker(Waker::noop()));
    FirstPoll { future, result }
}
impl<T> FirstPoll<T> {
    async fn finish(self) -> T {
        match self.result {
            Poll::Ready(result) => result,
            Poll::Pending => self.future.await,
        }
    }
}
impl Drop for ScopedResponder {
    fn drop(&mut self) {
        drop(self.permit.take());
        self.job.responders.fetch_sub(1, Ordering::AcqRel);
        self.job.changed.notify_waiters();
    }
}
/// Construction must return promptly. No lock is held through this callback or
/// its future. Stashing a responder is revocable and retains its bounded slot.
pub trait ApprovalHandler: Send + Sync + 'static {
    fn handle(&self, context: ApprovalContext) -> Task<()>;
}
pub struct SessionSpec {
    pub key: SessionKey,
    pub home: PathBuf,
    pub cwd: PathBuf,
    pub resume_id: Option<String>,
    pub broker: bool,
    pub attachments: Vec<PromptAttachment>,
}
struct Session {
    broker: bool,
    home: PathBuf,
    cwd: PathBuf,
    thread: Option<String>,
    attached: bool,
    confirmed: bool,
    model: Option<String>,
    sandbox: Option<Value>,
    busy: Option<Ticket>,
    memory: Option<Arc<crate::codex_memory::Registration>>,
}
struct Route {
    ticket: Ticket,
    job: Arc<Job>,
    sender: mpsc::Sender<Envelope>,
}
struct State {
    status: HostStatus,
    sessions: HashMap<SessionKey, Session>,
    jobs: HashMap<Ticket, Arc<Job>>,
    routes: HashMap<String, Route>,
    child_threads: HashSet<String>,
    completed: HashSet<(String, String)>,
}
struct Shared {
    state: Mutex<State>,
    client: watch::Sender<Option<Client>>,
    changed: Notify,
    bytes: Arc<Semaphore>,
    limits: Limits,
    timeouts: Timeouts,
    services: Services,
    memory: Option<Arc<dyn crate::memory_turn::TurnMemory>>,
    memory_used: AtomicBool,
    bridge: Option<Arc<crate::codex_memory::Registry>>,
    epoch: String,
    cleanup: Cleanup,
    storage_failed: AtomicBool,
    unsupported_background: AtomicBool,
    background: tokio::sync::Mutex<HashMap<Ticket, Vec<BackgroundTask>>>,
    fingerprint: String,
}
pub struct CodexHost {
    shared: Arc<Shared>,
}
pub struct CodexWorker {
    host: Arc<CodexHost>,
    spec: Arc<SessionSpec>,
}
struct StartWaiter(Option<Arc<Job>>);
struct PendingStart {
    waiter: StartWaiter,
    receiver: oneshot::Receiver<Result<Started, WorkerError>>,
}
impl Drop for StartWaiter {
    fn drop(&mut self) {
        if let Some(job) = &self.0 {
            cancel_job(job);
        }
    }
}
struct Info {
    thread: Option<String>,
    native: Option<String>,
    model: Option<String>,
    effective: Approval,
    thread_inflight: bool,
    dispatched: bool,
    acknowledged: bool,
    uncertain_start: bool,
    dispatch_started: Option<Instant>,
    provider_terminal: bool,
    unsupported: bool,
    open_tools: HashMap<String, bool>,
    subagents: Subagents,
    waits: HashMap<String, bool>,
}
impl Info {
    fn observe_collab_wait(&mut self, item: &Value, done: bool, thread: &str) -> bool {
        // The recorded protocol announces spawns through subAgentActivity.
        // A collaboration call that could create or resume work is a different
        // profile, and needs its own lifecycle evidence before it can run here.
        if self.subagents.is_empty()
            || item["tool"] != "wait"
            || item["senderThreadId"].as_str() != Some(thread)
            || !item["receiverThreadIds"]
                .as_array()
                .is_some_and(|receivers| {
                    receivers.len() <= MAX_TRACKED_ITEMS
                        && receivers
                            .iter()
                            .all(|v| v.as_str().is_some_and(|t| self.subagents.contains(t)))
                })
        {
            return false;
        }
        let Some(tool) = item["id"].as_str().filter(|v| id(v)) else {
            return false;
        };
        if let Some(finished) = self.waits.get_mut(tool) {
            if done && matches!(item["status"].as_str(), Some("completed" | "failed")) {
                *finished = true;
                return true;
            }
            return !done && !*finished && item["status"] == "inProgress";
        }
        if done || item["status"] != "inProgress" || self.waits.len() >= MAX_TRACKED_ITEMS {
            return false;
        }
        self.waits.insert(tool.into(), false);
        true
    }

    fn rejects_activity(&self, shared: &Shared, job: &Job, turn: Option<&str>) -> bool {
        // The persistent bridge authenticates the parent thread, native turn
        // and item ledger. Child notifications never enter that ledger.
        self.unsupported
            || self.native.as_deref() != turn
            || (shared.memory.is_some() && job.memory_turn.get().is_none())
    }

    fn can_drain_background(&self, shared: &Shared, job: &Job) -> bool {
        !self.rejects_activity(shared, job, self.native.as_deref())
            && self.open_tools.values().all(|is_command| *is_command)
            && self.waits.values().all(|done| *done)
    }

    fn background_tasks(&self) -> Vec<BackgroundTask> {
        let mut tasks: Vec<_> = self
            .subagents
            .pending_nodes()
            .map(|id| BackgroundTask {
                id: id.into(),
                kind: "subagent",
                description: "субагент",
            })
            .collect();
        tasks.extend(
            self.open_tools
                .iter()
                .filter(|(_, is_command)| **is_command)
                .map(|(id, _)| BackgroundTask {
                    id: id.clone(),
                    kind: "command",
                    description: "команда",
                }),
        );
        tasks.sort_unstable_by(|a, b| a.id.cmp(&b.id));
        tasks
    }

    fn background_completion(&self, item: &Value) -> bool {
        item["type"] == "subAgentActivity"
            || (item["type"] == "commandExecution"
                && item["id"]
                    .as_str()
                    .is_some_and(|id| self.open_tools.get(id) == Some(&true)))
    }

    fn has_open_work(&self) -> bool {
        !self.open_tools.is_empty()
            || self.subagents.pending()
            || self.waits.values().any(|done| !done)
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Closed {
    Pending,
    Confirmed,
    Unconfirmed,
}
struct MemoryRegistration {
    registration: Arc<crate::codex_memory::Registration>,
    healthy_warm: bool,
}
struct Job {
    ticket: Ticket,
    public_id: String,
    info: Mutex<Info>,
    execution: AtomicU8,
    cancel: watch::Sender<bool>,
    approval_closed: watch::Sender<bool>,
    responders: AtomicUsize,
    checks: AtomicUsize,
    event_stop: watch::Sender<bool>,
    background_visible: AtomicBool,
    prepared: watch::Sender<bool>,
    detached: AtomicBool,
    closed: watch::Sender<Closed>,
    changed: Notify,
    persistence: Mutex<Option<tokio::task::JoinHandle<()>>>,
    memory_turn: std::sync::OnceLock<Arc<crate::codex_memory::Turn>>,
    memory_registration: std::sync::OnceLock<MemoryRegistration>,
}
// Only synchronous checks consume blocking-pool threads. A guard is registered
// before spawn and moved into its closure; async cancellation cannot detach IO
// from the Job's final cleanup proof.
struct CheckGuard(Arc<Job>);
impl CheckGuard {
    fn new(job: &Arc<Job>) -> Self {
        job.checks.fetch_add(1, Ordering::AcqRel);
        Self(job.clone())
    }
}
impl Drop for CheckGuard {
    fn drop(&mut self) {
        self.0.checks.fetch_sub(1, Ordering::AcqRel);
        self.0.changed.notify_waiters();
    }
}
async fn wait_checks(job: &Job) {
    loop {
        let changed = job.changed.notified();
        tokio::pin!(changed);
        changed.as_mut().enable();
        if job.checks.load(Ordering::Acquire) == 0 {
            return;
        }
        changed.await;
    }
}
#[derive(Clone, serde::Serialize, PartialEq, Eq)]
struct BackgroundTask {
    id: String,
    #[serde(rename = "type")]
    kind: &'static str,
    description: &'static str,
}
struct Envelope {
    payload: Payload,
    _budget: OwnedSemaphorePermit,
}
enum Payload {
    Provider(Event, Option<String>),
    ForegroundComplete(Event),
    Background(Vec<BackgroundTask>),
}
struct PendingTerminal {
    thread: String,
    native: String,
    job: Arc<Job>,
    sender: mpsc::Sender<Envelope>,
    terminal: Option<Envelope>,
    deadline: Instant,
    tasks: Vec<BackgroundTask>,
}
impl CodexHost {
    pub fn start(config: HostConfig, services: Services) -> Result<Arc<Self>, WorkerError> {
        Self::start_inner(config, services, None)
    }
    /// Single-turn dedicated host. Its caller retains ownership through shutdown;
    /// memory credentials are supplied only in the trusted thread MCP config.
    pub(crate) fn start_with_memory(
        config: HostConfig,
        services: Services,
        memory: Arc<dyn crate::memory_turn::TurnMemory>,
    ) -> Result<Arc<Self>, WorkerError> {
        if memory.persistent().is_none() && (config.limits.sessions != 1 || config.limits.jobs != 1)
        {
            return Err(error("invalid_params", "memory host must be dedicated"));
        }
        Self::start_inner(config, services, Some(memory))
    }
    fn start_inner(
        config: HostConfig,
        services: Services,
        memory: Option<Arc<dyn crate::memory_turn::TurnMemory>>,
    ) -> Result<Arc<Self>, WorkerError> {
        tokio::runtime::Handle::try_current().map_err(|_| unavailable())?;
        if [
            "PULT_MEMORY_KEY",
            "PULT_MEMORY_TURN_KEY",
            "PULT_CODEX_MEMORY_KEY",
        ]
        .iter()
        .any(|key| config.launch.env.contains_key(std::ffi::OsStr::new(key)))
        {
            return Err(error(
                "invalid_params",
                "shared Codex host cannot inherit session memory authority",
            ));
        }
        let l = config.limits;
        if config.fingerprint.is_empty()
            || config.fingerprint.len() > 256
            || l.sessions == 0
            || l.sessions > 256
            || l.jobs == 0
            || l.jobs > 128
            || l.event_slots == 0
            || l.event_slots > 64
            || l.event_bytes < 16 * 1024 * 1024
            || l.event_bytes > 64 * 1024 * 1024
            || l.approvals == 0
            || l.approvals > 32
            || l.completed_turns == 0
            || l.completed_turns > 4096
            || config.timeouts.background > Duration::from_secs(3600)
            || config.timeouts.control.is_zero()
            || config.timeouts.control > Duration::from_secs(120)
            || config.timeouts.interrupt.is_zero()
            || config.timeouts.interrupt > Duration::from_secs(30)
        {
            return Err(error("invalid_params", "invalid Codex host limits"));
        }
        let connection = codex_process::start(config.launch, config.timeouts.process)
            .map_err(|_| unavailable())?;
        let cleanup = connection.cleanup();
        let (client, _) = watch::channel(None);
        let bridge = memory.as_ref().and_then(|m| m.persistent());
        let epoch = crate::codex_memory::nonce().map_err(|_| unavailable())?;
        let shared = Arc::new(Shared {
            state: Mutex::new(State {
                status: HostStatus::Starting,
                sessions: HashMap::new(),
                jobs: HashMap::new(),
                routes: HashMap::new(),
                child_threads: HashSet::new(),
                completed: HashSet::new(),
            }),
            client,
            changed: Notify::new(),
            bytes: Arc::new(Semaphore::new(l.event_bytes)),
            limits: l,
            timeouts: config.timeouts,
            services,
            memory,
            memory_used: AtomicBool::new(false),
            bridge,
            epoch,
            cleanup,
            storage_failed: AtomicBool::new(false),
            unsupported_background: AtomicBool::new(false),
            background: Default::default(),
            fingerprint: config.fingerprint,
        });
        tokio::spawn(route(shared.clone(), connection));
        Ok(Arc::new(Self { shared }))
    }
    pub fn status(&self) -> HostStatus {
        self.shared.state.lock().expect("Codex host state").status
    }
    pub fn unsupported_background(&self) -> bool {
        self.shared.unsupported_background.load(Ordering::Acquire)
    }
    pub fn fingerprint(&self) -> &str {
        &self.shared.fingerprint
    }
    pub fn cleanup(&self) -> Cleanup {
        self.shared.cleanup.clone()
    }
    pub fn retry_cleanup(&self) -> bool {
        self.shared.cleanup.retry()
    }
    pub fn worker(self: &Arc<Self>, spec: SessionSpec) -> Result<Arc<CodexWorker>, WorkerError> {
        if spec.key.validate().is_err()
            || !spec.home.is_absolute()
            || !spec.cwd.is_absolute()
            || spec.home.as_os_str().len() > 4096
            || spec.cwd.as_os_str().len() > 4096
            || spec.resume_id.as_ref().is_some_and(|s| !id(s))
            || spec.attachments.len() > prompt_attachments::MAX_PROMPT_ATTACHMENTS
        {
            return Err(error("invalid_params", "invalid trusted Codex session"));
        }
        let mut state = self.shared.state.lock().expect("Codex host state");
        if matches!(
            state.status,
            HostStatus::Retiring | HostStatus::Stopped | HostStatus::Unconfirmed
        ) {
            return Err(unavailable());
        }
        if let Some(existing) = state.sessions.get(&spec.key) {
            if existing.home != spec.home
                || existing.cwd != spec.cwd
                || existing.broker != spec.broker
            {
                return Err(error("invalid_params", "Codex session scope changed"));
            }
        } else {
            if state.sessions.len() >= self.shared.limits.sessions
                || state.sessions.keys().any(|k| k.name == spec.key.name)
            {
                return Err(error("capacity", "Codex session capacity reached"));
            }
            state.sessions.insert(
                spec.key.clone(),
                Session {
                    broker: spec.broker,
                    home: spec.home.clone(),
                    cwd: spec.cwd.clone(),
                    thread: spec.resume_id.clone(),
                    attached: false,
                    confirmed: spec.resume_id.is_some(),
                    model: None,
                    sandbox: None,
                    busy: None,
                    memory: self
                        .shared
                        .bridge
                        .as_ref()
                        .map(|b| b.register(spec.key.clone(), &self.shared.epoch))
                        .transpose()
                        .map_err(|_| {
                            error("capacity", "Codex memory registration capacity reached")
                        })?,
                },
            );
        }
        Ok(Arc::new(CodexWorker {
            host: self.clone(),
            spec: Arc::new(spec),
        }))
    }
    /// Adds input to one confirmed active ticket. Native identities never leave
    /// this host. Authorization and the first RPC poll share a blocking step;
    /// dropping the waiter cannot abandon a send or its durable receipt.
    pub(crate) fn steer(
        &self,
        ticket: Ticket,
        snapshot: TurnSnapshot,
        home: std::path::PathBuf,
        input: crate::turn_driver::Input,
        cancelled: Option<watch::Receiver<bool>>,
    ) -> Task<Result<String, WorkerError>> {
        let shared = self.shared.clone();
        let selection = {
            let state = shared.state.lock().expect("Codex host state");
            state
                .jobs
                .get(&ticket)
                .filter(|job| !*job.approval_closed.borrow())
                .map(|job| (job.clone(), CheckGuard::new(job)))
        };
        let Some((job, io)) = selection else {
            return Box::pin(async { Err(error("invalid_params", "no active Codex turn")) });
        };
        let (send, receive) = oneshot::channel();
        tokio::spawn(async move {
            let _io = io;
            let result = steer_owned(shared, job, snapshot, home, input, cancelled).await;
            let _ = send.send(result);
        });
        Box::pin(async move { receive.await.unwrap_or_else(|_| Err(unavailable())) })
    }
    pub(crate) fn has_detached(&self, key: &SessionKey) -> bool {
        self.shared
            .state
            .lock()
            .expect("Codex host state")
            .jobs
            .values()
            .any(|job| job.ticket.session() == key && job.detached.load(Ordering::Acquire))
    }
    /// The owned router performs cleanup even if this waiting future is dropped.
    pub fn shutdown(&self) -> Task<Result<(), WorkerError>> {
        retire(&self.shared, true);
        let shared = self.shared.clone();
        Box::pin(async move {
            loop {
                let notified = shared.changed.notified();
                tokio::pin!(notified);
                notified.as_mut().enable();
                let (status, quiet) = {
                    let state = shared.state.lock().expect("Codex host state");
                    (state.status, state.jobs.is_empty())
                };
                match status {
                    HostStatus::Stopped if quiet => return Ok(()),
                    HostStatus::Unconfirmed => {
                        return Err(error(
                            "cleanup_unconfirmed",
                            "Codex host cleanup is unconfirmed",
                        ));
                    }
                    _ => {}
                }
                notified.await;
            }
        })
    }
}
impl Drop for CodexHost {
    fn drop(&mut self) {
        retire(&self.shared, true);
    }
}
impl Worker for CodexWorker {
    fn start(
        &self,
        ticket: Ticket,
        snapshot: TurnSnapshot,
        text: String,
    ) -> Task<Result<Started, WorkerError>> {
        let result = begin(
            self.host.shared.clone(),
            self.spec.clone(),
            ticket,
            snapshot,
            text,
        );
        // Construct outside the future, so dropping an unpolled start also
        // revokes dispatch synchronously against the final cancellation gate.
        Box::pin(async move {
            match result {
                Ok(PendingStart {
                    mut waiter,
                    receiver,
                }) => {
                    let result = receiver.await.unwrap_or_else(|_| Err(unavailable()));
                    if result.is_ok() {
                        waiter.0 = None;
                    }
                    result
                }
                Err(error) => Err(error),
            }
        })
    }
    fn close(&self, ticket: Ticket) -> Task<Result<(), WorkerError>> {
        if ticket.session() != &self.spec.key {
            return Box::pin(async { Err(error("invalid_params", "foreign Codex ticket")) });
        }
        let job = self
            .host
            .shared
            .state
            .lock()
            .expect("Codex host state")
            .jobs
            .get(&ticket)
            .cloned();
        if let Some(job) = &job {
            if job.detached.load(Ordering::Acquire) {
                return Box::pin(async { Ok(()) });
            }
            cancel_job(job);
            job.changed.notify_waiters();
        }
        Box::pin(async move {
            let Some(job) = job else {
                return Ok(());
            };
            let mut closed = job.closed.subscribe();
            loop {
                match *closed.borrow_and_update() {
                    Closed::Confirmed => return Ok(()),
                    Closed::Unconfirmed => {
                        return Err(error(
                            "cleanup_unconfirmed",
                            "Codex turn cleanup is unconfirmed",
                        ));
                    }
                    Closed::Pending => {}
                }
                closed.changed().await.map_err(|_| unavailable())?;
            }
        })
    }
}
fn id(value: &str) -> bool {
    !value.is_empty() && value.len() <= 512 && !value.chars().any(char::is_control)
}
// ECMAScript String.trim whitespace, matching Driver input validation.
fn js_space(value: char) -> bool {
    matches!(
        value,
        '\u{0009}'..='\u{000d}'
            | '\u{0020}'
            | '\u{00a0}'
            | '\u{1680}'
            | '\u{2000}'..='\u{200a}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202f}'
            | '\u{205f}'
            | '\u{3000}'
            | '\u{feff}'
    )
}
fn public_id() -> Result<String, WorkerError> {
    let mut bytes = [0; 16];
    getrandom::fill(&mut bytes).map_err(|_| unavailable())?;
    Ok(format!(
        "pult-{}-{}",
        bytes[..8]
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>(),
        bytes[8..]
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>()
    ))
}
fn begin(
    shared: Arc<Shared>,
    spec: Arc<SessionSpec>,
    ticket: Ticket,
    snapshot: TurnSnapshot,
    text: String,
) -> Result<PendingStart, WorkerError> {
    if snapshot.validate().is_err()
        || snapshot.provider != Provider::Codex
        || snapshot.key != spec.key
        || ticket.session() != &spec.key
        || snapshot.cwd != spec.cwd
        || text.len() > 1024 * 1024
        || (text.chars().all(js_space) && spec.attachments.is_empty())
        || snapshot.settings.browser.is_some()
    {
        return Err(error(
            "invalid_params",
            "unsupported or mismatched Codex turn snapshot",
        ));
    }
    if shared.bridge.is_none()
        && shared.memory.is_some()
        && shared.memory_used.swap(true, Ordering::AcqRel)
    {
        return Err(error("invalid_params", "memory host is single-use"));
    }
    let (cancel, _) = watch::channel(false);
    let (approval_closed, _) = watch::channel(false);
    let (event_stop, _) = watch::channel(false);
    let (closed, _) = watch::channel(Closed::Pending);
    let job = Arc::new(Job {
        ticket: ticket.clone(),
        public_id: public_id()?,
        info: Mutex::new(Info {
            thread: None,
            native: None,
            model: snapshot.settings.model.clone(),
            effective: snapshot.settings.approval,
            thread_inflight: false,
            dispatched: false,
            acknowledged: false,
            uncertain_start: false,
            dispatch_started: None,
            provider_terminal: false,
            unsupported: false,
            open_tools: HashMap::new(),
            subagents: Subagents::default(),
            waits: HashMap::new(),
        }),
        execution: AtomicU8::new(PREPARING),
        cancel,
        approval_closed,
        responders: AtomicUsize::new(0),
        checks: AtomicUsize::new(0),
        event_stop,
        background_visible: AtomicBool::new(false),
        prepared: watch::channel(false).0,
        detached: AtomicBool::new(false),
        closed,
        changed: Notify::new(),
        persistence: Mutex::new(None),
        memory_turn: std::sync::OnceLock::new(),
        memory_registration: std::sync::OnceLock::new(),
    });
    {
        let mut state = shared.state.lock().expect("Codex host state");
        if shared.storage_failed.load(Ordering::Acquire)
            || !matches!(state.status, HostStatus::Starting | HostStatus::Ready)
        {
            return Err(if shared.unsupported_background.load(Ordering::Acquire) {
                error(
                    "unsupported_background",
                    "Codex server-initiated work is unsupported",
                )
            } else {
                unavailable()
            });
        }
        if state.jobs.len() >= shared.limits.jobs {
            return Err(error("capacity", "Codex job capacity reached"));
        }
        let session = state.sessions.get_mut(&spec.key).ok_or_else(unavailable)?;
        if session.busy.is_some() {
            return Err(error("busy", "Codex session already owns a turn"));
        }
        if let Some(registration) = &session.memory {
            job.memory_registration
                .set(MemoryRegistration {
                    registration: registration.clone(),
                    healthy_warm: session.attached && session.confirmed && registration.available(),
                })
                .map_err(|_| unavailable())?;
        }
        session.busy = Some(ticket.clone());
        state.jobs.insert(ticket, job.clone());
    }
    let (sender, receiver) = mpsc::channel(shared.limits.event_slots);
    let (started, started_rx) = oneshot::channel();
    tokio::spawn(run_job(
        shared,
        spec,
        job.clone(),
        snapshot,
        text,
        sender,
        receiver,
        started,
    ));
    Ok(PendingStart {
        waiter: StartWaiter(Some(job)),
        receiver: started_rx,
    })
}
fn cancel_job(job: &Job) {
    if let Some(turn) = job.memory_turn.get() {
        turn.close();
    }
    job.approval_closed.send_replace(true);
    job.cancel.send_replace(true);
    job.changed.notify_waiters();
}
fn retire(shared: &Shared, cancel_all: bool) {
    let jobs = {
        let mut state = shared.state.lock().expect("Codex host state");
        if matches!(state.status, HostStatus::Starting | HostStatus::Ready) {
            state.status = HostStatus::Retiring;
        }
        state.jobs.values().cloned().collect::<Vec<_>>()
    };
    if cancel_all {
        for job in jobs {
            cancel_job(&job);
        }
    }
    shared.changed.notify_waiters();
}
fn fatal_storage(shared: &Shared) {
    let already_failed = shared.storage_failed.swap(true, Ordering::AcqRel);
    retire(shared, true);
    if already_failed {
        return;
    }
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        (shared.services.fatal_storage)()
    }));
}
fn native(shared: &Shared, job: &Job, value: &str) -> Result<(), WorkerError> {
    if job.info.lock().expect("Codex job").native.as_deref() == Some(value) {
        return Ok(());
    }
    if !id(value) {
        return Err(error(
            "provider_unavailable",
            "malformed Codex turn identity",
        ));
    }
    let thread = job
        .info
        .lock()
        .expect("Codex job")
        .thread
        .clone()
        .ok_or_else(unavailable)?;
    if shared
        .state
        .lock()
        .expect("Codex host state")
        .completed
        .contains(&(thread, value.into()))
    {
        return Err(error("provider_unavailable", "stale Codex turn identity"));
    }
    {
        let mut info = job.info.lock().expect("Codex job");
        if info.native.as_ref().is_some_and(|old| old != value) {
            return Err(error(
                "provider_unavailable",
                "conflicting Codex turn identity",
            ));
        }
        info.native = Some(value.into());
    }
    job.changed.notify_waiters();
    Ok(())
}
struct Count {
    bytes: usize,
}
impl Write for Count {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        self.bytes = self
            .bytes
            .checked_add(data.len())
            .filter(|n| *n <= codex_rpc_limit())
            .ok_or_else(|| io::Error::other("event budget"))?;
        Ok(data.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}
fn codex_rpc_limit() -> usize {
    crate::codex_rpc::MAX_PAYLOAD
}
fn event_bytes(event: &Event) -> Option<usize> {
    let value = match event {
        Event::Notification { method, params } => json!({"method":method,"params":params}),
        Event::ServerRequest {
            method,
            params,
            permit,
        } => json!({"method":method,"params":params,"id":permit.id()}),
    };
    let mut count = Count { bytes: 0 };
    serde_json::to_writer(&mut count, &value).ok()?;
    Some(count.bytes)
}
fn event_turn(event: &Event) -> Option<&str> {
    match event {
        Event::Notification { method, params }
            if matches!(method.as_str(), "turn/started" | "turn/completed") =>
        {
            params["turn"]["id"].as_str()
        }
        Event::Notification { params, .. } | Event::ServerRequest { params, .. } => {
            params["turnId"].as_str()
        }
    }
}

fn event_thread(event: &Event) -> Option<&str> {
    match event {
        Event::Notification { params, .. } | Event::ServerRequest { params, .. } => {
            params.get("threadId").and_then(Value::as_str)
        }
    }
}
struct ChildRoute {
    ticket: Ticket,
    parent_thread: String,
    node: String,
    turn: Option<String>,
    terminal: bool,
    depth: u8,
}

impl ChildRoute {
    fn accepts_event(&mut self, event: &Event) -> bool {
        let Event::Notification { method, params } = event else {
            return false;
        };
        if method == "turn/started"
            && self.turn.is_none()
            && params["turn"]["status"] == "inProgress"
        {
            self.turn = params["turn"]["id"]
                .as_str()
                .filter(|v| id(v))
                .map(str::to_owned);
        }
        let Some(turn) = self.turn.as_deref().filter(|_| !self.terminal) else {
            return false;
        };
        if method == "turn/completed"
            && params["turn"]["id"].as_str() == Some(turn)
            && matches!(
                params["turn"]["status"].as_str(),
                Some("completed" | "interrupted" | "failed")
            )
        {
            self.terminal = true;
        }
        params["turnId"].as_str() == Some(turn)
            && (method == "item/agentMessage/delta"
                || (method == "item/completed" && params["item"]["type"] == "agentMessage")
                || delegation_item(method, params).is_some())
    }
}

fn reserve_child(shared: &Shared, thread: &str) -> bool {
    let mut state = shared.state.lock().expect("Codex host state");
    // Reserve child thread identities for this host generation. A late start
    // must not bind to a reused alias or a newly attached top-level session.
    state.child_threads.len() < shared.limits.completed_turns
        && !state.routes.contains_key(thread)
        && !state
            .sessions
            .values()
            .any(|session| session.thread.as_deref() == Some(thread))
        && state.child_threads.insert(thread.to_owned())
}

fn reserve_event(shared: &Shared, event: Event, child_node: Option<String>) -> Option<Envelope> {
    let bytes = event_bytes(&event)?;
    let budget = shared
        .bytes
        .clone()
        .try_acquire_many_owned(bytes as u32)
        .ok()?;
    Some(Envelope {
        payload: Payload::Provider(event, child_node),
        _budget: budget,
    })
}

fn queue_event(
    shared: &Shared,
    job: &Job,
    sender: &mpsc::Sender<Envelope>,
    envelope: Option<Envelope>,
) -> bool {
    if envelope.is_some_and(|value| sender.try_send(value).is_ok()) {
        return true;
    }
    job.info.lock().expect("Codex job").unsupported = true;
    cancel_job(job);
    job.execution.store(QUARANTINED, Ordering::Release);
    retire(shared, false);
    false
}

fn queue_background(
    shared: &Shared,
    job: &Job,
    sender: &mpsc::Sender<Envelope>,
    tasks: &[BackgroundTask],
) -> bool {
    let bytes = 64 + tasks.iter().map(|task| 128 + task.id.len()).sum::<usize>();
    let budget = shared
        .bytes
        .clone()
        .try_acquire_many_owned(bytes as u32)
        .ok();
    queue_event(
        shared,
        job,
        sender,
        budget.map(|permit| Envelope {
            payload: Payload::Background(tasks.to_vec()),
            _budget: permit,
        }),
    )
}

fn finish_route(
    shared: &Shared,
    job: &Job,
    children: &mut HashMap<String, ChildRoute>,
    thread: String,
    turn: String,
) {
    children.retain(|_, child| child.ticket != job.ticket);
    // The terminal must be queued before publishing cleanup proof. A closer
    // may immediately close the receiver after it observes that proof.
    job.info.lock().expect("Codex job").provider_terminal = true;
    job.execution.store(TERMINAL, Ordering::Release);
    if !remember_terminal(shared, thread, turn) {
        retire(shared, false);
    }
    shared.changed.notify_waiters();
    job.changed.notify_waiters();
}

fn remember_terminal(shared: &Shared, thread: String, turn: String) -> bool {
    let mut state = shared.state.lock().expect("Codex host state");
    let key = (thread, turn);
    if state.completed.contains(&key) {
        return true;
    }
    if state.completed.len() >= shared.limits.completed_turns
        || state.child_threads.len() >= shared.limits.completed_turns
    {
        return false;
    }
    state.completed.insert(key);
    true
}

fn poll_background(
    shared: &Shared,
    children: &mut HashMap<String, ChildRoute>,
    pending: &mut HashMap<Ticket, PendingTerminal>,
) {
    let mut finished = Vec::new();
    pending.retain(|_, hold| {
        if *hold.job.cancel.borrow() {
            return false;
        }
        let tasks = hold.job.info.lock().expect("Codex job").background_tasks();
        if Instant::now() >= hold.deadline && !tasks.is_empty() {
            hold.job.info.lock().expect("Codex job").unsupported = true;
            shared.unsupported_background.store(true, Ordering::Release);
            finished.push((hold.job.ticket.clone(), true));
            return true;
        }
        if tasks != hold.tasks {
            if !queue_background(shared, &hold.job, &hold.sender, &tasks) {
                return false;
            }
            hold.tasks = tasks;
        }
        if hold.tasks.is_empty() {
            finished.push((hold.job.ticket.clone(), false));
        }
        true
    });
    for (ticket, expired) in finished {
        let hold = pending.remove(&ticket).expect("known root terminal");
        if let Some(terminal) = hold.terminal {
            if queue_event(shared, &hold.job, &hold.sender, Some(terminal)) {
                finish_route(shared, &hold.job, children, hold.thread, hold.native);
            }
        } else if expired {
            // No later provider outcome can revise the foreground result. The
            // process still owns this unconfirmed tail until actual retirement.
            hold.job.execution.store(QUARANTINED, Ordering::Release);
        } else {
            finish_route(shared, &hold.job, children, hold.thread, hold.native);
        }
        if expired {
            cancel_job(&hold.job);
            retire(shared, false);
        }
    }
}

fn delegation_item<'a>(method: &str, params: &'a Value) -> Option<&'a Value> {
    let item = &params["item"];
    (matches!(method, "item/started" | "item/completed")
        && matches!(
            item["type"].as_str(),
            Some("subAgentActivity" | "collabAgentToolCall")
        ))
    .then_some(item)
}

struct Delegation<'a> {
    root: &'a str,
    owner: &'a str,
    depth: u8,
    done: bool,
    item: &'a Value,
}

fn track_delegation(
    shared: &Shared,
    job: &Job,
    children: &mut HashMap<String, ChildRoute>,
    event: Delegation<'_>,
) -> bool {
    let Delegation {
        root,
        owner,
        depth,
        done,
        item,
    } = event;
    if item["type"] == "collabAgentToolCall" {
        return job
            .info
            .lock()
            .expect("Codex job")
            .observe_collab_wait(item, done, owner);
    }
    let activity =
        job.info
            .lock()
            .expect("Codex job")
            .subagents
            .observe(item, done, owner, MAX_TRACKED_ITEMS);
    match activity {
        Ok(AgentActivity::Spawned) => {
            let child = item["agentThreadId"].as_str().expect("validated child");
            if depth >= MAX_CHILD_DEPTH || !reserve_child(shared, child) {
                return false;
            }
            children.insert(
                child.to_owned(),
                ChildRoute {
                    ticket: job.ticket.clone(),
                    parent_thread: root.into(),
                    node: item["id"].as_str().expect("validated node").into(),
                    turn: None,
                    terminal: false,
                    depth: depth + 1,
                },
            );
            true
        }
        Ok(AgentActivity::Finished { .. }) => {
            let child = item["agentThreadId"].as_str().expect("validated child");
            children.remove(child);
            true
        }
        Ok(AgentActivity::Repeat) => true,
        Err(_) => false,
    }
}

async fn route(shared: Arc<Shared>, mut connection: Connection) {
    loop {
        let changed = shared.changed.notified();
        tokio::pin!(changed);
        changed.as_mut().enable();
        if shared.state.lock().expect("Codex host state").status == HostStatus::Retiring {
            {
                let state = shared.state.lock().expect("Codex host state");
                for session in state.sessions.values() {
                    if let Some(registration) = &session.memory {
                        registration.close();
                    }
                }
            }
            connection.shutdown();
            break;
        }
        let ready = tokio::select! {ready=connection.ready()=>Some(ready),_=&mut changed=>None};
        let retiring =
            shared.state.lock().expect("Codex host state").status == HostStatus::Retiring;
        if retiring {
            connection.shutdown();
            break;
        }
        if let Some(ready) = ready {
            match ready {
                Ok(client) => {
                    shared.client.send_replace(Some(client));
                    let mut state = shared.state.lock().expect("Codex host state");
                    if state.status == HostStatus::Starting {
                        state.status = HostStatus::Ready;
                    }
                    drop(state);
                    shared.changed.notify_waiters();
                    break;
                }
                Err(_) => {
                    retire(&shared, true);
                    break;
                }
            }
        }
    }
    let mut children = HashMap::<String, ChildRoute>::new();
    let mut pending = HashMap::<Ticket, PendingTerminal>::new();
    loop {
        poll_background(&shared, &mut children, &mut pending);
        let changed = shared.changed.notified();
        tokio::pin!(changed);
        changed.as_mut().enable();
        let stop = {
            let state = shared.state.lock().expect("Codex host state");
            state.status == HostStatus::Retiring
                && state
                    .jobs
                    .values()
                    .all(|j| j.execution.load(Ordering::Acquire) != EXECUTING)
        };
        if stop {
            connection.shutdown();
            break;
        }
        let deadline = pending.values().map(|hold| hold.deadline).min();
        let event = tokio::select! {
            event=connection.events.recv()=>event,
            _=&mut changed=>continue,
            _=async { tokio::time::sleep_until(deadline.expect("background deadline")).await },if deadline.is_some()=>continue,
        };
        let Some(event) = event else {
            retire(&shared, true);
            break;
        };
        let Some(thread) = event_thread(&event).filter(|s| id(s)).map(str::to_owned) else {
            continue;
        };
        let native_turn = event_turn(&event);
        let detached_root = native_turn.and_then(|turn| {
            pending
                .values()
                .find(|hold| hold.thread == thread && hold.native == turn)
        });
        if detached_root.is_none()
            && native_turn.is_some_and(|turn| {
                shared
                    .state
                    .lock()
                    .expect("Codex host state")
                    .completed
                    .contains(&(thread.clone(), turn.into()))
            })
        {
            continue;
        }
        let route = detached_root
            .map(|hold| {
                (
                    hold.job.ticket.clone(),
                    hold.job.clone(),
                    hold.sender.clone(),
                )
            })
            .or_else(|| {
                let state = shared.state.lock().expect("Codex host state");
                state
                    .routes
                    .get(&thread)
                    .map(|r| (r.ticket.clone(), r.job.clone(), r.sender.clone()))
            });
        let Some((ticket, job, sender)) = route else {
            if let Some(child) = children.get_mut(&thread)
                && child.accepts_event(&event)
            {
                let (root, node, ticket, depth) = (
                    child.parent_thread.clone(),
                    child.node.clone(),
                    child.ticket.clone(),
                    child.depth,
                );
                let parent = pending
                    .get(&ticket)
                    .map(|hold| (hold.job.clone(), hold.sender.clone()))
                    .or_else(|| {
                        let state = shared.state.lock().expect("Codex host state");
                        state
                            .routes
                            .get(&root)
                            .filter(|route| route.ticket == ticket)
                            .map(|route| (route.job.clone(), route.sender.clone()))
                    });
                if let Some((job, sender)) = parent
                    && !*job.cancel.borrow()
                {
                    if let Event::Notification { method, params } = &event
                        && let Some(item) = delegation_item(method, params)
                        && (pending.contains_key(&ticket)
                            && method == "item/started"
                            && item["kind"] == "started"
                            || !track_delegation(
                                &shared,
                                &job,
                                &mut children,
                                Delegation {
                                    root: &root,
                                    owner: &thread,
                                    depth,
                                    done: method == "item/completed",
                                    item,
                                },
                            ))
                    {
                        shared.unsupported_background.store(true, Ordering::Release);
                        job.info.lock().expect("Codex job").unsupported = true;
                        cancel_job(&job);
                        retire(&shared, false);
                        continue;
                    }
                    let envelope = reserve_event(&shared, event, Some(node));
                    queue_event(&shared, &job, &sender, envelope);
                }
                continue;
            }
            if let Event::Notification { method, params } = &event
                && method == "turn/started"
                && params["turn"]["status"] == "inProgress"
                && let Some(native) = params["turn"]["id"].as_str().filter(|v| id(v))
            {
                let known_idle = {
                    let state = shared.state.lock().expect("Codex host state");
                    state
                        .sessions
                        .values()
                        .any(|s| s.thread.as_deref() == Some(thread.as_str()))
                        && !state.completed.contains(&(thread.clone(), native.into()))
                };
                if known_idle {
                    shared.unsupported_background.store(true, Ordering::Release);
                    retire(&shared, false);
                }
            }
            continue;
        };
        if ticket != job.ticket {
            continue;
        }
        if pending.contains_key(&ticket) {
            if *job.cancel.borrow() {
                continue;
            }
            let Event::Notification { method, params } = &event else {
                continue;
            };
            let mut info = job.info.lock().expect("Codex job");
            let item = &params["item"];
            if method == "item/started" && params["turnId"].as_str() == info.native.as_deref() {
                let new_work = match item["type"].as_str() {
                    Some("commandExecution") => !info.background_completion(item),
                    Some("subAgentActivity") if item["kind"] == "started" => !item["agentThreadId"]
                        .as_str()
                        .is_some_and(|id| info.subagents.contains(id)),
                    Some("mcpToolCall" | "collabAgentToolCall") => true,
                    _ => false,
                };
                if new_work {
                    info.unsupported = true;
                    drop(info);
                    shared.unsupported_background.store(true, Ordering::Release);
                    cancel_job(&job);
                    retire(&shared, false);
                    continue;
                }
            }
            if method == "turn/completed"
                || (method == "turn/started"
                    && params["turn"]["id"].as_str() == info.native.as_deref())
                || (method != "turn/started"
                    && (method != "item/completed" || !info.background_completion(&params["item"])))
            {
                continue;
            }
        }
        let mut unsupported = false;
        let mut rejected_activity = false;
        let mut background = None;
        let mut split_foreground = false;
        let mut terminal_turn = None;
        match &event {
            Event::Notification { method, params } => {
                if !matches!(
                    method.as_str(),
                    "turn/started"
                        | "turn/completed"
                        | "item/started"
                        | "item/completed"
                        | "item/agentMessage/delta"
                        | "thread/tokenUsage/updated"
                        | "model/rerouted"
                        | "error"
                        | "warning"
                        | "item/reasoning/summaryTextDelta"
                        | "item/reasoning/summaryPartAdded"
                        | "item/commandExecution/outputDelta"
                ) {
                    continue;
                }
                let turn = if matches!(method.as_str(), "turn/started" | "turn/completed") {
                    params["turn"]["id"].as_str()
                } else {
                    params["turnId"].as_str()
                };
                let (finished, expected) = {
                    let info = job.info.lock().expect("Codex job");
                    (info.provider_terminal, info.native.clone())
                };
                if finished
                    || (expected.is_none() && job.execution.load(Ordering::Acquire) != EXECUTING)
                {
                    if method == "turn/started"
                        && params["turn"]["status"] == "inProgress"
                        && let Some(new_turn) = turn.filter(|v| id(v))
                    {
                        let stale = shared
                            .state
                            .lock()
                            .expect("Codex host state")
                            .completed
                            .contains(&(thread.clone(), new_turn.into()));
                        if !stale {
                            shared.unsupported_background.store(true, Ordering::Release);
                            job.info.lock().expect("Codex job").unsupported = true;
                            cancel_job(&job);
                            retire(&shared, false);
                        }
                    }
                    continue;
                }
                if expected
                    .as_ref()
                    .is_some_and(|id| turn.is_some_and(|t| t != id))
                {
                    if method == "turn/started"
                        && params["turn"]["status"] == "inProgress"
                        && let Some(turn) = turn.filter(|v| id(v))
                    {
                        let stale = shared
                            .state
                            .lock()
                            .expect("Codex host state")
                            .completed
                            .contains(&(thread.clone(), turn.into()));
                        if !stale {
                            {
                                let mut info = job.info.lock().expect("Codex job");
                                info.unsupported = true;
                                info.uncertain_start = true;
                            }
                            cancel_job(&job);
                            retire(&shared, false);
                        }
                    }
                    continue;
                }
                if method == "turn/started" {
                    if job.execution.load(Ordering::Acquire) != EXECUTING {
                        continue;
                    }
                    let Some(turn) = turn else {
                        continue;
                    };
                    if native(&shared, &job, turn).is_err() {
                        continue;
                    }
                    if let Some(memory) = job.memory_turn.get()
                        && memory.native(turn, false, true).is_err()
                    {
                        cancel_job(&job);
                        continue;
                    }
                } else if turn.is_none() && method != "warning" {
                    continue;
                }
                if matches!(method.as_str(), "item/started" | "item/completed") {
                    let done = method == "item/completed";
                    let item = &params["item"];
                    let kind = item["type"].as_str();
                    if !done
                        && kind == Some("mcpToolCall")
                        && let (Some(memory), Some(native)) = (job.memory_turn.get(), turn)
                        && memory.ledger(native, item).is_err()
                    {
                        unsupported = true;
                    }
                    match kind {
                        Some("subAgentActivity" | "collabAgentToolCall") => {
                            let rejected = job
                                .info
                                .lock()
                                .expect("Codex job")
                                .rejects_activity(&shared, &job, turn);
                            rejected_activity = rejected
                                || !track_delegation(
                                    &shared,
                                    &job,
                                    &mut children,
                                    Delegation {
                                        root: &thread,
                                        owner: &thread,
                                        depth: 0,
                                        done,
                                        item,
                                    },
                                );
                            unsupported |= rejected_activity;
                        }
                        Some("commandExecution" | "mcpToolCall") => {
                            if let Some(tool) = item["id"].as_str().filter(|v| id(v)) {
                                let mut info = job.info.lock().expect("Codex job");
                                if done {
                                    info.open_tools.remove(tool);
                                } else if info.open_tools.len() >= MAX_TRACKED_ITEMS {
                                    unsupported = true;
                                } else {
                                    info.open_tools
                                        .insert(tool.into(), kind == Some("commandExecution"));
                                }
                            }
                        }
                        _ => {}
                    }
                }
                if method == "turn/completed"
                    && let Some(turn) = turn
                {
                    if !matches!(
                        params["turn"]["status"].as_str(),
                        Some("completed" | "interrupted" | "failed")
                    ) {
                        continue;
                    }
                    let matches =
                        job.info.lock().expect("Codex job").native.as_deref() == Some(turn);
                    if !matches {
                        continue;
                    }
                    job.approval_closed.send_replace(true);
                    if let Some(memory) = job.memory_turn.get() {
                        memory.finish_native(turn);
                    }
                    let info = job.info.lock().expect("Codex job");
                    if info.has_open_work() {
                        if info.can_drain_background(&shared, &job)
                            && !shared.timeouts.background.is_zero()
                        {
                            background = Some(info.background_tasks());
                            split_foreground = params["turn"]["status"] == "completed"
                                && info.effective != Approval::Full
                                && info.subagents.owns_pending_chain(&thread)
                                && (shared.memory.is_none() || shared.bridge.is_some());
                        } else {
                            unsupported = true;
                        }
                    }
                    terminal_turn = Some(turn.to_owned());
                }
            }
            Event::ServerRequest { params, .. } => {
                if shared.services.approval.is_none() {
                    continue;
                }
                let expected = job.info.lock().expect("Codex job").native.clone();
                if expected.is_none() && job.execution.load(Ordering::Acquire) != EXECUTING {
                    continue;
                }
                if job.cancel.borrow().to_owned()
                    || expected
                        .as_ref()
                        .is_some_and(|id| params["turnId"].as_str() != Some(id.as_str()))
                {
                    continue;
                }
            }
        }
        if unsupported {
            shared.unsupported_background.store(true, Ordering::Release);
            job.info.lock().expect("Codex job").unsupported = true;
            cancel_job(&job);
            retire(&shared, false);
        }
        if rejected_activity {
            continue;
        }
        let envelope = reserve_event(&shared, event, None);
        if let (Some(tasks), Some(native)) = (background, terminal_turn.as_ref()) {
            if let Some(mut envelope) = envelope {
                if queue_background(&shared, &job, &sender, &tasks) {
                    let terminal = if split_foreground
                        && remember_terminal(&shared, thread.clone(), native.clone())
                    {
                        let Payload::Provider(event, _) = envelope.payload else {
                            unreachable!()
                        };
                        envelope.payload = Payload::ForegroundComplete(event);
                        if !queue_event(&shared, &job, &sender, Some(envelope)) {
                            continue;
                        }
                        None
                    } else {
                        Some(envelope)
                    };
                    pending.insert(
                        ticket,
                        PendingTerminal {
                            thread,
                            native: native.clone(),
                            job,
                            sender,
                            terminal,
                            deadline: Instant::now() + shared.timeouts.background,
                            tasks,
                        },
                    );
                }
            } else {
                queue_event(&shared, &job, &sender, None);
            }
        } else if queue_event(&shared, &job, &sender, envelope)
            && let Some(turn) = terminal_turn
        {
            finish_route(&shared, &job, &mut children, thread, turn);
        }
    }
    {
        let state = shared.state.lock().expect("Codex host state");
        for session in state.sessions.values() {
            if let Some(registration) = &session.memory {
                registration.close();
            }
        }
    }
    connection.shutdown();
    {
        shared
            .state
            .lock()
            .expect("Codex host state")
            .routes
            .clear();
    }
    shared.changed.notify_waiters();
    let mut cleanup = connection.cleanup();
    let mut changes = cleanup.subscribe();
    loop {
        let status = cleanup.finished().await;
        shared.state.lock().expect("Codex host state").status = if status == CleanupStatus::Stopped
        {
            HostStatus::Stopped
        } else {
            HostStatus::Unconfirmed
        };
        shared.changed.notify_waiters();
        if status == CleanupStatus::Stopped {
            break;
        }
        if changes.changed().await.is_err() {
            break;
        }
    }
}
async fn ready_client(shared: &Shared, job: &Job) -> Result<Client, WorkerError> {
    let mut client = shared.client.subscribe();
    let mut cancel = job.cancel.subscribe();
    loop {
        if *cancel.borrow() {
            return Err(error("interrupted", "Codex start cancelled"));
        }
        if let Some(value) = client.borrow().clone() {
            return Ok(value);
        }
        let state = shared.state.lock().expect("Codex host state").status;
        if matches!(
            state,
            HostStatus::Retiring | HostStatus::Stopped | HostStatus::Unconfirmed
        ) {
            return Err(unavailable());
        }
        tokio::select! {_=client.changed()=>{},_=cancel.changed()=>{},_=shared.changed.notified()=>{}}
    }
}
fn policy(approval: Approval, broker: bool) -> (&'static str, &'static str) {
    let sandbox = match approval {
        Approval::ReadOnly => "read-only",
        Approval::Full => "danger-full-access",
        _ => "workspace-write",
    };
    (
        sandbox,
        if broker && matches!(approval, Approval::ReadOnly | Approval::Ask) {
            "on-request"
        } else {
            "never"
        },
    )
}
fn narrowing(old: Approval, new: Approval) -> bool {
    old == new
        || match old {
            Approval::Full => matches!(
                new,
                Approval::Workspace | Approval::Ask | Approval::ReadOnly
            ),
            Approval::Workspace => matches!(new, Approval::Ask | Approval::ReadOnly),
            Approval::Ask => new == Approval::ReadOnly,
            _ => false,
        }
}
fn typed_sandbox(value: &Value) -> Result<Value, WorkerError> {
    let kind = value["type"].as_str().ok_or_else(unavailable)?;
    if !matches!(kind, "readOnly" | "workspaceWrite" | "dangerFullAccess") {
        return Err(error(
            "provider_policy",
            "unsupported reported Codex sandbox",
        ));
    }
    let mut out = json!({"type":kind});
    for key in ["networkAccess", "excludeSlashTmp", "excludeTmpdirEnvVar"] {
        if let Some(value) = value.get(key) {
            if !value.is_boolean() {
                return Err(error("provider_policy", "malformed reported Codex sandbox"));
            }
            out[key] = value.clone();
        }
    }
    if let Some(roots) = value.get("writableRoots") {
        let roots = roots
            .as_array()
            .filter(|a| a.len() <= 32)
            .ok_or_else(unavailable)?;
        if roots.iter().any(|r| {
            !r.as_str()
                .is_some_and(|s| s.len() <= 4096 && std::path::Path::new(s).is_absolute())
        }) {
            return Err(error("provider_policy", "malformed Codex writable roots"));
        }
        out["writableRoots"] = Value::Array(roots.clone());
    }
    Ok(out)
}
fn workspace_config(value: &Value) -> Result<Value, WorkerError> {
    let config = &value["config"]["sandbox_workspace_write"];
    let mut out = json!({"type":"workspaceWrite"});
    for (from, to) in [
        ("network_access", "networkAccess"),
        ("exclude_slash_tmp", "excludeSlashTmp"),
        ("exclude_tmpdir_env_var", "excludeTmpdirEnvVar"),
        ("writable_roots", "writableRoots"),
    ] {
        if let Some(value) = config.get(from) {
            out[to] = value.clone();
        }
    }
    typed_sandbox(&out)
}
fn sandbox_rank(value: &Value) -> u8 {
    match value["type"].as_str() {
        Some("readOnly") => 0,
        Some("workspaceWrite") => 1,
        _ => 2,
    }
}
async fn persist_thread(
    shared: &Arc<Shared>,
    spec: &SessionSpec,
    job: &Arc<Job>,
    thread: &str,
    actual: &Value,
    model: &str,
    fork_source: Option<&str>,
) -> Result<(), WorkerError> {
    if *job.cancel.borrow() || shared.storage_failed.load(Ordering::Acquire) {
        return Err(unavailable());
    }
    let seal = Arc::new(());
    let request = ThreadPrepared {
        session: spec.key.clone(),
        ticket: job.ticket.clone(),
        native_thread_id: thread.to_owned(),
        fork_source: fork_source.map(str::to_owned),
        cwd: spec.cwd.clone(),
        model: model.to_owned(),
        sandbox: PreparedSandbox {
            mode: match actual["type"].as_str() {
                Some("readOnly") => SandboxMode::ReadOnly,
                Some("workspaceWrite") => SandboxMode::WorkspaceWrite,
                _ => SandboxMode::Full,
            },
            network_access: actual["networkAccess"].as_bool(),
            writable_roots: actual["writableRoots"]
                .as_array()
                .map(|roots| {
                    roots
                        .iter()
                        .filter_map(Value::as_str)
                        .map(PathBuf::from)
                        .collect()
                })
                .unwrap_or_default(),
            exclude_slash_tmp: actual["excludeSlashTmp"].as_bool(),
            exclude_tmpdir_env_var: actual["excludeTmpdirEnvVar"].as_bool(),
        },
        seal: seal.clone(),
    };
    let (completed, mut result) = watch::channel(None);
    let store = shared.services.thread_store.clone();
    let owner = shared.clone();
    let task = tokio::spawn(async move {
        let outcome = match tokio::spawn(async move { store.persist(request).await }).await {
            Ok(Ok(receipt)) if Arc::ptr_eq(&receipt.seal, &seal) => Ok(()),
            Ok(Err(ThreadStoreError::Rejected)) => Err(ThreadStoreError::Rejected),
            _ => Err(ThreadStoreError::Unknown),
        };
        if outcome == Err(ThreadStoreError::Unknown) {
            fatal_storage(&owner);
        }
        completed.send_replace(Some(outcome));
    });
    *job.persistence.lock().expect("Codex persistence") = Some(task);
    loop {
        if let Some(outcome) = *result.borrow_and_update() {
            return outcome.map_err(|fault| match fault {
                ThreadStoreError::Rejected => error(
                    "thread_store_rejected",
                    "Codex thread persistence was rejected",
                ),
                ThreadStoreError::Unknown => error(
                    "storage_unavailable",
                    "Codex thread persistence is unconfirmed",
                ),
            });
        }
        result.changed().await.map_err(|_| unavailable())?;
    }
}
async fn prepare(
    shared: Arc<Shared>,
    spec: Arc<SessionSpec>,
    job: Arc<Job>,
    snapshot: TurnSnapshot,
    text: String,
    sender: mpsc::Sender<Envelope>,
) -> Result<(), WorkerError> {
    let client = ready_client(&shared, &job).await?;
    if let Some(bridge) = &shared.bridge {
        let registration = job
            .memory_registration
            .get()
            .map(|admission| admission.registration.clone())
            .ok_or_else(unavailable)?;
        if !registration.available() {
            return Err(error(
                "memory_unavailable",
                "Codex memory registration requires cold attachment",
            ));
        }
        let ticket = job.ticket.clone();
        let snapshot = snapshot.clone();
        let public_id = job.public_id.clone();
        let bridge = bridge.clone();
        let io = CheckGuard::new(&job);
        let cancellation = job.cancel.subscribe();
        let lease = tokio::spawn(async move {
            let _io = io;
            bridge
                .prepare(ticket, snapshot, public_id, cancellation)
                .await
        })
        .await
        .map_err(|_| unavailable())??;
        let registration = job
            .memory_registration
            .get()
            .map(|admission| admission.registration.clone())
            .ok_or_else(unavailable)?;
        let turn = registration.turn(job.ticket.clone(), lease).map_err(|_| {
            error(
                "memory_unavailable",
                "Codex memory registration is unavailable",
            )
        })?;
        if job.memory_turn.set(turn.clone()).is_err() {
            turn.close();
            return Err(unavailable());
        }
        if *job.cancel.borrow() {
            turn.close();
            return Err(unavailable());
        }
    }
    let memory = if let Some(memory) = shared.memory.clone().filter(|_| shared.bridge.is_none()) {
        let io = CheckGuard::new(&job);
        let ticket = job.ticket.clone();
        let at = snapshot.clone();
        let public_id = job.public_id.clone();
        Some(
            tokio::spawn(async move {
                let _io = io;
                memory.prepare(ticket, at, public_id).await
            })
            .await
            .map_err(|_| unavailable())??,
        )
    } else {
        None
    };
    let initial = snapshot.settings.approval;
    let (sandbox, approval) = policy(initial, spec.broker);
    let existing = {
        let state = shared.state.lock().expect("Codex host state");
        let session = state.sessions.get(&spec.key).ok_or_else(unavailable)?;
        (
            session.thread.clone(),
            session.attached,
            session.confirmed,
            session.sandbox.clone(),
            session.model.clone(),
        )
    };
    let mut fork_source = None;
    let (thread, actual, model) = if existing.1 {
        (
            existing.0.ok_or_else(unavailable)?,
            existing.3.ok_or_else(unavailable)?,
            existing.4,
        )
    } else {
        let mut params = json!({"cwd":spec.cwd,"sandbox":sandbox,"approvalPolicy":approval,"serviceTier":snapshot.settings.service_tier.map(|v|v.as_str()).unwrap_or("default"),"config":{"features.default_mode_request_user_input":true}});
        if let Some(model) = &snapshot.settings.model {
            params["model"] = json!(model);
        }
        if let Some(memory) = &memory {
            params["config"]["mcp_servers"] = json!({"pult_memory":memory.server()});
        }
        if shared.bridge.is_some() {
            let registration = job
                .memory_registration
                .get()
                .map(|admission| admission.registration.clone())
                .ok_or_else(unavailable)?;
            params["config"]["mcp_servers"] =
                json!({"pult_memory":registration.server().map_err(|_|unavailable())?});
        }
        let mut resume = existing.0.filter(|_| existing.2);
        let method = if resume.is_some() {
            "thread/resume"
        } else {
            "thread/start"
        };
        if let Some(id) = &resume {
            params["threadId"] = json!(id);
            params["excludeTurns"] = json!(true);
        }
        job.info.lock().expect("Codex job").thread_inflight = true;
        let mut reply = client
            .request(method, params.clone(), shared.timeouts.control)
            .await;
        // Only qualified resume refusals may switch thread identity. A lost
        // reply may already have changed server state and never triggers a copy.
        if let Some(source) = resume.as_ref()
            && matches!(&reply, Err(RpcError::Remote(error))
                if error.code == -32600 && error.message == format!("thread {source} already has an active writer"))
        {
            if *job.cancel.borrow() || shared.storage_failed.load(Ordering::Acquire) {
                return Err(unavailable());
            }
            reply = client
                .request("thread/fork", params, shared.timeouts.control)
                .await;
            fork_source = Some(source.clone());
        } else if shared.bridge.is_none()
            && resume.is_some()
            && matches!(&reply,Err(RpcError::Remote(error)) if error.message.to_lowercase().contains("no rollout found for thread id"))
        {
            resume = None;
            {
                let mut state = shared.state.lock().expect("Codex host state");
                if let Some(session) = state.sessions.get_mut(&spec.key) {
                    session.thread = None;
                    session.attached = false;
                    session.confirmed = false;
                    session.sandbox = None;
                }
            }
            params
                .as_object_mut()
                .expect("thread params")
                .remove("threadId");
            params
                .as_object_mut()
                .expect("thread params")
                .remove("excludeTurns");
            reply = client
                .request("thread/start", params, shared.timeouts.control)
                .await;
        }
        let reply = match reply {
            Ok(reply) => reply,
            Err(RpcError::Remote(_)) => {
                job.info.lock().expect("Codex job").thread_inflight = false;
                return Err(error(
                    "provider_unavailable",
                    "Codex thread preparation was rejected",
                ));
            }
            Err(_) => {
                return Err(error(
                    "start_unknown",
                    "Codex thread preparation outcome is unknown",
                ));
            }
        };
        let thread = reply["thread"]["id"]
            .as_str()
            .filter(|v| id(v))
            .ok_or_else(|| error("start_unknown", "Codex thread reply is malformed"))?
            .to_owned();
        if fork_source.as_ref().is_some_and(|source| source == &thread) {
            return Err(error(
                "start_unknown",
                "Codex did not return a different thread for the copy",
            ));
        }
        if fork_source.is_none() && resume.as_ref().is_some_and(|id| id != &thread) {
            return Err(error("start_unknown", "Codex resumed a different thread"));
        }
        if reply["cwd"]
            .as_str()
            .is_none_or(|cwd| std::path::Path::new(cwd) != spec.cwd)
        {
            return Err(error(
                "start_unknown",
                "Codex thread cwd differs from trusted scope",
            ));
        }
        let actual = typed_sandbox(&reply["sandbox"])?;
        let requested_rank = match initial {
            Approval::ReadOnly => 0,
            Approval::Full => 2,
            _ => 1,
        };
        if sandbox_rank(&actual) > requested_rank {
            job.info.lock().expect("Codex job").unsupported = true;
            return Err(error(
                "provider_policy",
                "Codex reported a wider sandbox than requested",
            ));
        }
        let model = reply["model"]
            .as_str()
            .filter(|s| !s.is_empty() && s.len() <= 256)
            .map(str::to_owned);
        if model.is_none() {
            return Err(error(
                "start_unknown",
                "Codex thread model reply is malformed",
            ));
        }
        if fork_source.is_none() {
            let mut state = shared.state.lock().expect("Codex host state");
            let session = state.sessions.get_mut(&spec.key).ok_or_else(unavailable)?;
            session.thread = Some(thread.clone());
            session.attached = true;
            session.sandbox = Some(actual.clone());
            session.model = model.clone();
        }
        job.info.lock().expect("Codex job").thread_inflight = false;
        (thread, actual, model)
    };
    {
        let mut info = job.info.lock().expect("Codex job");
        info.thread = Some(thread.clone());
        info.model = snapshot.settings.model.clone().or_else(|| model.clone());
    }
    persist_thread(
        &shared,
        &spec,
        &job,
        &thread,
        &actual,
        model.as_deref().ok_or_else(unavailable)?,
        fork_source.as_deref(),
    )
    .await?;
    if fork_source.is_some() {
        {
            let mut state = shared.state.lock().expect("Codex host state");
            let session = state.sessions.get_mut(&spec.key).ok_or_else(unavailable)?;
            session.thread = Some(thread.clone());
            session.attached = true;
            session.confirmed = false;
            session.sandbox = Some(actual.clone());
            session.model = model.clone();
        }
        session_started(&shared, &spec, &job, &snapshot, Some("active_writer_fork")).await?;
    }
    if shared.bridge.is_some() {
        let registration = job
            .memory_registration
            .get()
            .map(|admission| admission.registration.clone())
            .ok_or_else(unavailable)?;
        registration.bind(&thread).map_err(|_| unavailable())?;
        memory_ready(&client, &thread, true, shared.timeouts.control).await?;
    }
    {
        let mut state = shared.state.lock().expect("Codex host state");
        if state.routes.contains_key(&thread) || state.child_threads.contains(&thread) {
            job.info.lock().expect("Codex job").unsupported = true;
            return Err(error("start_unknown", "Codex thread is already owned"));
        }
        state.routes.insert(
            thread.clone(),
            Route {
                ticket: job.ticket.clone(),
                job: job.clone(),
                sender,
            },
        );
    }
    if let Some(memory) = &memory {
        memory_ready(&client, &thread, memory.writable(), shared.timeouts.control).await?;
    }
    // Complete all async preparation before the final fresh synchronous gate.
    let config = client
        .request(
            "config/read",
            json!({"cwd":spec.cwd}),
            shared.timeouts.control,
        )
        .await
        .map_err(|_| {
            error(
                "provider_policy",
                "Codex workspace policy could not be read",
            )
        })?;
    let workspace = workspace_config(&config)?;
    let checking_spec = spec.clone();
    let io = CheckGuard::new(&job);
    let mut input = tokio::task::spawn_blocking(move || {
        let _io = io;
        prompt_attachments::codex_prompt_input(
            &PromptAttachmentScope {
                home: &checking_spec.home,
                session_id: &checking_spec.key.name,
            },
            &text,
            &checking_spec.attachments,
        )
        .map_err(|_| error("invalid_params", "Codex prompt attachment is unavailable"))
    })
    .await
    .map_err(|_| unavailable())??;
    if let Some(memory) = shared
        .memory
        .clone()
        .filter(|_| shared.bridge.is_none() || job.memory_turn.get().is_some_and(|t| t.enabled()))
    {
        let io = CheckGuard::new(&job);
        let ticket = job.ticket.clone();
        let catalog = tokio::spawn(async move {
            let _io = io;
            memory.catalog(ticket).await
        })
        .await
        .map_err(|_| unavailable())??;
        input.push(json!({"type":"text","text":catalog}));
    }
    // A previous terminal status must not survive into a newly dispatched turn.
    // Persist before the final fresh gate and before any native permission event:
    // writing after turn/start could overwrite an early blocked-permission state.
    append(
        &shared,
        json!({"sessionId":spec.key.name,"provider":"codex",
        "kind":"status.changed","data":{"status":"working","turnId":job.public_id}}),
    )
    .await?;
    let checking = shared.clone();
    let checking_job = job.clone();
    let io = CheckGuard::new(&job);
    // This blocking step contains the fresh host check, policy selection and
    // first request poll. There is no await between authorization and enqueue.
    let sealed = tokio::task::spawn_blocking(move || {
        let _io = io;
        if *checking_job.cancel.borrow() || checking.storage_failed.load(Ordering::Acquire) {
            return Err(error("interrupted", "Codex start cancelled"));
        }
        let decision = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            checking.services.fresh_gate.check(&checking_job.ticket, &snapshot)
        })).unwrap_or(DispatchDecision::Deny);
        if checking.memory.as_ref().is_some_and(|memory| (checking.bridge.is_none() || checking_job.memory_turn.get().is_some_and(|t|t.enabled())) && !memory.check(&checking_job.ticket)) {
            return Err(error("memory_unavailable","memory authority changed before dispatch"));
        }
        let effective = match decision {
            DispatchDecision::Allow => initial,
            DispatchDecision::Restrict(mode) if narrowing(initial, mode) => mode,
            _ => return Err(error("access_denied", "fresh Codex authority check denied dispatch")),
        };
        let (sandbox, approval) = policy(effective, spec.broker);
        let target_type = match sandbox {
            "read-only" => "readOnly",
            "danger-full-access" => "dangerFullAccess",
            _ => "workspaceWrite",
        };
        let effective_sandbox = if actual["type"] == target_type { actual }
            else if target_type == "workspaceWrite" { workspace }
            else { json!({"type":target_type}) };
        input.push(json!({"type":"text","text":approval_context(effective,spec.broker)}));
        let mut params = json!({"threadId":thread,"input":input,"serviceTier":snapshot.settings.service_tier.map(|v|v.as_str()).unwrap_or("default"),"approvalPolicy":approval,"sandboxPolicy":effective_sandbox});
        if let Some(model) = &snapshot.settings.model { params["model"] = json!(model); }
        if let Some(effort) = &snapshot.settings.effort { params["effort"] = json!(effort); }
        let timeout = checking.timeouts.control;
        let request = Box::pin(async move { client.request("turn/start", params, timeout).await });
        let state = checking.state.lock().expect("Codex host state");
        let cancellation = checking_job.cancel.borrow();
        if *cancellation || state.status != HostStatus::Ready || checking.storage_failed.load(Ordering::Acquire) {
            return Err(error("interrupted", "Codex start cancelled"));
        }
        checking_job.execution.store(EXECUTING, Ordering::Release);
        {
            let mut info = checking_job.info.lock().expect("Codex job");
            info.effective = effective;
            info.dispatched = true;
            info.dispatch_started = Some(Instant::now());
        }
        // Client.request enqueues synchronously before its first await. Never
        // replace this with merely constructing an unpolled request future.
        Ok(first_poll(request))
    }).await.map_err(|_| unavailable())??;
    let reply = sealed.finish().await;
    let reply = match reply {
        Ok(reply) => reply,
        Err(_) if *job.cancel.borrow() => {
            return Err(error("interrupted", "Codex start cancelled"));
        }
        Err(_) => {
            {
                let mut info = job.info.lock().expect("Codex job");
                info.unsupported = true;
                info.uncertain_start = true;
            }
            return Err(error(
                "start_unknown",
                "Codex turn start outcome is unknown",
            ));
        }
    };
    let turn = reply["turn"]["id"].as_str().filter(|v| id(v));
    if turn.is_none_or(|turn| native(&shared, &job, turn).is_err()) {
        {
            let mut info = job.info.lock().expect("Codex job");
            info.unsupported = true;
            info.uncertain_start = true;
        }
        return Err(error(
            "start_unknown",
            "Codex turn identity could not be confirmed",
        ));
    }
    job.info.lock().expect("Codex job").acknowledged = true;
    if let Some(turn) = job.memory_turn.get() {
        let native = job
            .info
            .lock()
            .expect("Codex job")
            .native
            .clone()
            .ok_or_else(unavailable)?;
        turn.native(&native, true, false)
            .map_err(|_| unavailable())?;
    }
    job.changed.notify_waiters();
    Ok(())
}
async fn steer_owned(
    shared: Arc<Shared>,
    job: Arc<Job>,
    snapshot: TurnSnapshot,
    home: std::path::PathBuf,
    input: crate::turn_driver::Input,
    cancelled: Option<watch::Receiver<bool>>,
) -> Result<String, WorkerError> {
    if input.text.chars().count() > 50_000
        || input.text.len() > 200_000
        || (input.text.chars().all(js_space) && input.metadata.attachments.is_empty())
    {
        return Err(error("invalid_params", "empty steering input"));
    }
    let checking = shared.clone();
    let checking_job = job.clone();
    let metadata = input.metadata.clone();
    let (sealed, public_text) = tokio::task::spawn_blocking(move || {
        let mut redact = redactor(&checking)?;
        let safe = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            redact.redact(&json!(input.text))
        }))
        .map_err(|_| error("redaction_failed", "steering redaction failed"))?
        .map_err(|_| error("redaction_failed", "steering redaction failed"))?;
        let public_text = safe
            .as_str()
            .filter(|s| s.len() <= 200_000)
            .ok_or_else(|| error("redaction_failed", "invalid steering redaction"))?
            .to_owned();
        let blocks = prompt_attachments::codex_prompt_input(
            &PromptAttachmentScope {
                home: &home,
                session_id: &checking_job.ticket.session().name,
            },
            &input.text,
            &input.metadata.attachments,
        )
        .map_err(|_| error("invalid_params", "steering attachment unavailable"))?;
        let decision = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            checking
                .services
                .fresh_gate
                .check(&checking_job.ticket, &snapshot)
        }))
        .unwrap_or(DispatchDecision::Deny);
        // Steering cannot mutate the sandbox of the active turn. A newly
        // narrowed policy must stop the old turn instead of granting its input.
        let effective = checking_job.info.lock().expect("Codex job").effective;
        if !matches!(decision, DispatchDecision::Allow)
            && decision != DispatchDecision::Restrict(effective)
        {
            return Err(error("access_denied", "fresh steering authority denied"));
        }
        let client = checking.client.borrow().clone().ok_or_else(unavailable)?;
        let cancellation = cancelled.as_ref().map(|cancel| cancel.borrow());
        if cancellation.as_ref().is_some_and(|v| **v) {
            return Err(error("interrupted", "steering command was stopped"));
        }
        let state = checking.state.lock().expect("Codex host state");
        let cancelled = checking_job.cancel.borrow();
        let info = checking_job.info.lock().expect("Codex job");
        if state.status != HostStatus::Ready
            || *cancelled
            || *checking_job.approval_closed.borrow()
            || info.provider_terminal
            || !info.acknowledged
            || checking.storage_failed.load(Ordering::Acquire)
        {
            return Err(error("interrupted", "steering scope is closed"));
        }
        let thread = info.thread.clone().ok_or_else(unavailable)?;
        let native = info.native.clone().ok_or_else(unavailable)?;
        let params = json!({"threadId":thread,"expectedTurnId":native,"input":blocks});
        let timeout = checking.timeouts.control;
        Ok((
            first_poll(Box::pin(async move {
                let expected = params["expectedTurnId"].as_str().map(str::to_owned);
                let reply = client.request("turn/steer", params, timeout).await?;
                if reply["turnId"].as_str() != expected.as_deref() {
                    return Err(RpcError::InvalidFrame);
                }
                Ok(reply)
            })),
            public_text,
        ))
    })
    .await
    .map_err(|_| unavailable())??;
    match sealed.finish().await {
        Ok(_) => {}
        Err(RpcError::Remote(_)) => return Err(error("invalid_params", "Codex rejected steering")),
        Err(_) => {
            cancel_job(&job);
            return Err(error(
                "send_unknown",
                "steering outcome is unknown; do not retry automatically",
            ));
        }
    }
    let mut data = json!({"text":public_text,"steering":true,"turnId":job.public_id});
    if let Some(id) = metadata.question_id {
        data["questionId"] = json!(id);
    }
    if !metadata.attachments.is_empty() {
        data["attachments"] = json!(
            metadata
                .attachments
                .iter()
                .map(|a| a.value())
                .collect::<Vec<_>>()
        );
    }
    if let Some(id) = metadata.queue_item_id {
        data["queueItemId"] = json!(id);
        data["queueItemAt"] = json!(metadata.queue_item_at);
    }
    append(&shared,json!({"sessionId":job.ticket.session().name,"provider":"codex","kind":"message.user","data":data})).await?;
    Ok(job.public_id.clone())
}

async fn memory_ready(
    client: &Client,
    thread: &str,
    writable: bool,
    timeout: Duration,
) -> Result<(), WorkerError> {
    let wait = async {
        loop {
            let reply = client
                .request(
                    "mcpServerStatus/list",
                    json!({"threadId":thread,"serverName":"pult_memory","limit":1}),
                    timeout,
                )
                .await
                .map_err(|_| error("memory_unavailable", "memory MCP readiness failed"))?;
            let servers = reply["data"]
                .as_array()
                .filter(|servers| servers.len() <= 16)
                .ok_or_else(|| error("memory_unavailable", "memory MCP status is invalid"))?;
            if let Some(server) = servers
                .iter()
                .find(|server| server["name"] == "pult_memory")
            {
                match server["runtimeStatus"].as_str() {
                    Some("connected") => {
                        let tools = server["tools"].as_object().ok_or_else(|| {
                            error("memory_unavailable", "memory MCP tool catalog is invalid")
                        })?;
                        if server["serverInfo"]["name"] != "pult-memory"
                            || !server["toolsError"].is_null()
                            || [
                                "memory_catalog",
                                "memory_list",
                                "memory_search",
                                "memory_get",
                            ]
                            .iter()
                            .any(|name| !tools.contains_key(*name))
                            || tools.contains_key("memory_propose") != writable
                        {
                            return Err(error(
                                "memory_unavailable",
                                "memory MCP capabilities differ from trusted policy",
                            ));
                        }
                        return Ok(());
                    }
                    Some("failed" | "disconnected") => {
                        return Err(error("memory_unavailable", "memory MCP did not start"));
                    }
                    _ => {}
                }
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    };
    tokio::time::timeout(timeout.min(Duration::from_secs(15)), wait)
        .await
        .map_err(|_| error("memory_unavailable", "memory MCP readiness timed out"))?
}
async fn append(shared: &Shared, draft: Value) -> Result<(), WorkerError> {
    if shared.storage_failed.load(Ordering::Acquire) {
        return Err(error("storage_unavailable", "Codex journal is unavailable"));
    }
    let sink = shared.services.sink.clone();
    let receipt = tokio::spawn(async move { sink.append(draft).await }).await;
    match receipt {
        Ok(Ok(receipt))
            if receipt.id > 0
                && receipt.id <= 9_007_199_254_740_991
                && !receipt.ts.is_empty()
                && receipt.ts.len() <= 128 =>
        {
            Ok(())
        }
        _ => {
            fatal_storage(shared);
            Err(error(
                "storage_unavailable",
                "Codex journal outcome is unknown",
            ))
        }
    }
}
fn redactor(shared: &Shared) -> Result<Box<dyn Redactor>, WorkerError> {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        (shared.services.redactors)()
    }))
    .map_err(|_| error("redaction_failed", "Codex event redactor is unavailable"))
}
async fn session_started(
    shared: &Shared,
    spec: &SessionSpec,
    job: &Job,
    snapshot: &TurnSnapshot,
    reason: Option<&str>,
) -> Result<(), WorkerError> {
    let needed = {
        let state = shared.state.lock().expect("Codex host state");
        state.sessions.get(&spec.key).is_some_and(|s| !s.confirmed)
    };
    if !needed {
        return Ok(());
    }
    let (thread, model, effective) = {
        let info = job.info.lock().expect("Codex job");
        (info.thread.clone(), info.model.clone(), info.effective)
    };
    let mut data = json!({"providerSessionId":thread,"model":model,"cwd":snapshot.cwd,"sandbox":policy(effective,spec.broker).0});
    if let Some(reason) = reason {
        data["reason"] = json!(reason);
    }
    let mut redact = redactor(shared)?;
    let safe = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| redact.redact(&data)))
        .map_err(|_| error("redaction_failed", "Codex metadata redaction failed"))?
        .map_err(|_| error("redaction_failed", "Codex metadata redaction failed"))?;
    if !safe.is_object() || serde_json::to_vec(&safe).map_or(true, |v| v.len() > 768 * 1024) {
        return Err(error(
            "redaction_failed",
            "Codex metadata exceeded its budget",
        ));
    }
    append(
        shared,
        json!({"sessionId":spec.key.name,"provider":"codex","kind":"session.started","data":safe}),
    )
    .await?;
    if let Some(session) = shared
        .state
        .lock()
        .expect("Codex host state")
        .sessions
        .get_mut(&spec.key)
    {
        session.confirmed = true;
    }
    Ok(())
}
fn mapped_outcome(outcome: codex_events::TurnOutcome) -> WorkerCompletion {
    let mapped = if outcome.ok {
        Outcome::Success
    } else {
        match outcome.error_code {
            Some(codex_events::OutcomeCode::Interrupted) => Outcome::Interrupted,
            Some(codex_events::OutcomeCode::ProviderUnavailable) => failure(
                "provider_unavailable",
                outcome
                    .message
                    .as_deref()
                    .unwrap_or("Codex provider unavailable"),
            ),
            Some(codex_events::OutcomeCode::Limited) => failure(
                "limited",
                outcome.message.as_deref().unwrap_or("Codex limit reached"),
            ),
            _ => failure(
                "internal",
                outcome.message.as_deref().unwrap_or("Codex turn failed"),
            ),
        }
    };
    WorkerCompletion::normalized(mapped, outcome)
}
fn background_event(session: &str, count: usize, tasks: &[&BackgroundTask]) -> Value {
    json!({"sessionId":session,"provider":"codex","kind":"background.changed","data":{"count":count,"tasks":tasks}})
}

async fn publish_background(
    shared: &Shared,
    job: &Job,
    tasks: Vec<BackgroundTask>,
) -> Result<(), WorkerError> {
    let mut owned = shared.background.lock().await;
    if tasks.is_empty() {
        if owned.remove(&job.ticket).is_none() {
            return Ok(());
        }
    } else {
        owned.insert(job.ticket.clone(), tasks);
    }
    let mut visible: Vec<_> = owned
        .iter()
        .filter(|(ticket, _)| ticket.session() == job.ticket.session())
        .flat_map(|(_, tasks)| tasks)
        .collect();
    visible.sort_unstable_by(|a, b| (&a.id, a.kind).cmp(&(&b.id, b.kind)));
    let count = visible.len();
    visible.truncate(MAX_TRACKED_ITEMS);
    append(
        shared,
        background_event(&job.ticket.session().name, count, &visible),
    )
    .await
}

// The Driver may release its foreground handle only after the actual start
// acknowledgment, revoked authorizations and in-flight host IO have drained.
async fn release_foreground(shared: &Shared, job: &Job, thread: &str) -> bool {
    let mut prepared = job.prepared.subscribe();
    let mut cancel = job.cancel.subscribe();
    while !*prepared.borrow_and_update() {
        if *cancel.borrow_and_update() {
            return false;
        }
        tokio::select! {
            _ = prepared.changed() => {},
            _ = cancel.changed() => return false,
        }
    }
    wait_checks(job).await;
    if let Some(memory) = &shared.memory {
        memory.revoke(&job.ticket);
        if memory.drain(job.ticket.clone()).await.is_err() {
            return false;
        }
    }
    let mut state = shared.state.lock().expect("Codex host state");
    if *job.cancel.borrow()
        || state.status != HostStatus::Ready
        || job.responders.load(Ordering::Acquire) != 0
        || !state
            .routes
            .get(thread)
            .is_some_and(|route| route.ticket == job.ticket)
    {
        return false;
    }
    let Some(session) = state.sessions.get_mut(job.ticket.session()) else {
        return false;
    };
    if session.busy.as_ref() != Some(&job.ticket) {
        return false;
    }
    session.busy = None;
    state.routes.remove(thread);
    job.detached.store(true, Ordering::Release);
    drop(state);
    job.changed.notify_waiters();
    true
}

fn publish_outcome(
    sender: &mut Option<oneshot::Sender<WorkerCompletion>>,
    outcome: impl Into<WorkerCompletion>,
) {
    if let Some(sender) = sender.take() {
        let _ = sender.send(outcome.into());
    }
}
async fn events(
    shared: Arc<Shared>,
    spec: Arc<SessionSpec>,
    job: Arc<Job>,
    snapshot: TurnSnapshot,
    mut receiver: mpsc::Receiver<Envelope>,
    outcome: oneshot::Sender<WorkerCompletion>,
) {
    let mut outcome = Some(outcome);
    let mut stop = job.event_stop.subscribe();
    let mut cancel = job.cancel.subscribe();
    let mut approvals = JoinSet::new();
    let mut closing = *cancel.borrow();
    let mut retries = 0u8;
    let mut stormed = false;
    let mut forced_outcome = None;
    let identities = loop {
        let changed = job.changed.notified();
        tokio::pin!(changed);
        changed.as_mut().enable();
        if *stop.borrow() {
            publish_outcome(&mut outcome, Outcome::Interrupted);
            return;
        }
        let identities = {
            let info = job.info.lock().expect("Codex job");
            if info.acknowledged {
                info.thread
                    .clone()
                    .zip(info.native.clone())
                    .map(|(thread, native)| (thread, native, info.model.clone()))
            } else {
                None
            }
        };
        if let Some(ids) = identities {
            break ids;
        }
        tokio::select! {_=&mut changed=>{},_=stop.changed()=>{}}
    };
    let (thread, native, model) = identities;
    let mut normalizer = match redactor(&shared).and_then(|r| {
        Normalizer::new(
            codex_events::Binding {
                session: spec.key.clone(),
                ticket: job.ticket.clone(),
                generation: 1,
                thread_id: thread.clone(),
                provider_turn_id: native.clone(),
                public_turn_id: job.public_id.clone(),
                model,
                started_ms: 0,
            },
            codex_events::Limits::default(),
            r,
        )
        .map_err(|_| error("normalization_failed", "Codex normalizer could not start"))
    }) {
        Ok(n) => Some(n),
        Err(_) => {
            publish_outcome(
                &mut outcome,
                failure("normalization_failed", "Codex normalizer could not start"),
            );
            cancel_job(&job);
            None
        }
    };
    let callback = codex_events::TrustedCallback {
        generation: 1,
        ticket: job.ticket.clone(),
    };
    loop {
        if !closing && *cancel.borrow() {
            closing = true;
            approvals.abort_all();
            while approvals.join_next().await.is_some() {}
        }
        let envelope = tokio::select! {
            envelope=receiver.recv()=>envelope,
            _=cancel.changed(),if !closing=>continue,
            _=approvals.join_next(),if !approvals.is_empty()=>continue,
            _=stop.changed()=>{receiver.close();continue;}
        };
        let Some(envelope) = envelope else {
            break;
        };
        let (event, child_node, split_foreground) = match envelope.payload {
            Payload::Provider(event, child_node) => (event, child_node, false),
            Payload::ForegroundComplete(event) => (event, None, true),
            Payload::Background(tasks) => {
                let visible = !tasks.is_empty();
                if publish_background(&shared, &job, tasks).await.is_err() {
                    publish_outcome(
                        &mut outcome,
                        failure(
                            "storage_unavailable",
                            "Codex background status could not be committed",
                        ),
                    );
                    cancel_job(&job);
                    normalizer = None;
                } else {
                    job.background_visible.store(visible, Ordering::Release);
                }
                continue;
            }
        };
        match event {
            Event::ServerRequest {
                method,
                params,
                permit,
            } => {
                if closing
                    || outcome.is_none()
                    || *job.approval_closed.borrow()
                    || !spec.broker
                    || params["threadId"] != thread
                    || params["turnId"] != native
                {
                    continue;
                }
                let Some(handler) = shared.services.approval.clone() else {
                    continue;
                };
                if approvals.len() >= shared.limits.approvals
                    || job.responders.load(Ordering::Acquire) >= shared.limits.approvals
                {
                    job.info.lock().expect("Codex job").unsupported = true;
                    cancel_job(&job);
                    retire(&shared, false);
                    continue;
                }
                let Some(client) = shared.client.borrow().clone() else {
                    continue;
                };
                job.responders.fetch_add(1, Ordering::AcqRel);
                let context = ApprovalContext {
                    session: spec.key.clone(),
                    responder: ScopedResponder {
                        client,
                        permit: Some(permit),
                        job: job.clone(),
                    },
                    ticket: job.ticket.clone(),
                    thread_id: thread.clone(),
                    native_turn_id: native.clone(),
                    effective_approval: job.info.lock().expect("Codex job").effective,
                    method,
                    params: RawParams {
                        value: params,
                        _budget: envelope._budget,
                    },
                };
                let job = job.clone();
                approvals.spawn(async move {
                    // No internal guard through external construction or poll:
                    // handlers may synchronously re-enter host shutdown/close.
                    let mut revoked = job.approval_closed.subscribe();
                    if *revoked.borrow() {
                        return;
                    }
                    let pending = handler.handle(context);
                    tokio::pin!(pending);
                    tokio::select! {biased;_=revoked.changed()=>{},_=&mut pending=>{}}
                });
            }
            Event::Notification { method, params } => {
                if method == "turn/started"
                    && outcome.is_some()
                    && let Err(error) = session_started(&shared, &spec, &job, &snapshot, None).await
                {
                    publish_outcome(&mut outcome, failure(&error.code, &error.message));
                    cancel_job(&job);
                    normalizer = None;
                }
                let Some(mapper) = normalizer.as_mut() else {
                    continue;
                };
                let elapsed_ms = {
                    job.info
                        .lock()
                        .expect("Codex job")
                        .dispatch_started
                        .map(|t| t.elapsed().as_millis().min(9_007_199_254_740_991) as u64)
                        .unwrap_or(0)
                };
                let batch = if let Some(node) = child_node {
                    mapper.child_event(&callback, &node, &method, &params)
                } else if split_foreground {
                    mapper.finish_foreground(&callback, &params, elapsed_ms)
                } else if job.detached.load(Ordering::Acquire) {
                    mapper.background_completion(&callback, &method, &params, elapsed_ms)
                } else {
                    mapper.push(&callback, &method, &params, elapsed_ms)
                };
                if batch
                    .drafts
                    .iter()
                    .any(|d| d.kind == codex_events::Kind::MessageDone && d.parent_id.is_none())
                {
                    retries = 0;
                }
                let mut io_failed = false;
                for draft in batch.drafts {
                    let value = match serde_json::to_value(draft) {
                        Ok(value) => value,
                        Err(_) => {
                            io_failed = true;
                            break;
                        }
                    };
                    if append(&shared, value).await.is_err() {
                        io_failed = true;
                        break;
                    }
                }
                if io_failed {
                    publish_outcome(
                        &mut outcome,
                        failure("storage_unavailable", "Codex event could not be committed"),
                    );
                    normalizer = None;
                    closing = true;
                    continue;
                }
                for signal in batch.signals {
                    if let codex_events::Signal::Retry { message, .. } = signal
                        && !stormed
                    {
                        retries = retries.saturating_add(1);
                        if retries >= 3 {
                            stormed = true;
                            let draft = json!({"sessionId":spec.key.name,"provider":"codex","kind":"net.blocked","data":{"reason":"error_retry_storm","retries":retries,"turnId":job.public_id,"message":message}});
                            if append(&shared, draft).await.is_err() {
                                publish_outcome(
                                    &mut outcome,
                                    failure(
                                        "storage_unavailable",
                                        "Codex retry outcome could not be committed",
                                    ),
                                );
                                normalizer = None;
                            } else {
                                forced_outcome = Some(failure(
                                    "blocked_network",
                                    &format!(
                                        "{retries} подряд error/willRetry — ход прерван: {message}"
                                    ),
                                ));
                            }
                            // The owner interrupts independently; never await our
                            // own event task from a policy signal.
                            cancel_job(&job);
                        }
                    }
                }
                if batch.fault.is_some() {
                    cancel_job(&job);
                }
                if let Some(terminal) = batch.terminal {
                    if split_foreground && terminal.ok && forced_outcome.is_none() {
                        approvals.abort_all();
                        while approvals.join_next().await.is_some() {}
                        if !release_foreground(&shared, &job, &thread).await {
                            cancel_job(&job);
                            publish_outcome(
                                &mut outcome,
                                failure(
                                    "cleanup_unconfirmed",
                                    "Codex foreground cleanup could not be confirmed",
                                ),
                            );
                            continue;
                        }
                    }
                    let (unsupported, uncertain) = {
                        let info = job.info.lock().expect("Codex job");
                        (info.unsupported, info.uncertain_start)
                    };
                    publish_outcome(
                        &mut outcome,
                        if uncertain {
                            failure(
                                "start_unknown",
                                "Codex turn identity could not be confirmed",
                            )
                            .into()
                        } else if unsupported {
                            failure(
                                "unsupported_background",
                                "Codex background execution is unsupported",
                            )
                            .into()
                        } else {
                            forced_outcome
                                .take()
                                .map(WorkerCompletion::from)
                                .unwrap_or_else(|| mapped_outcome(terminal))
                        },
                    );
                }
            }
        }
    }
    approvals.abort_all();
    while approvals.join_next().await.is_some() {}
    let (unsupported, uncertain) = {
        let info = job.info.lock().expect("Codex job");
        (info.unsupported, info.uncertain_start)
    };
    publish_outcome(
        &mut outcome,
        if uncertain {
            failure(
                "start_unknown",
                "Codex turn identity could not be confirmed",
            )
        } else if let Some(forced) = forced_outcome {
            forced
        } else if unsupported {
            failure(
                "unsupported_background",
                "Codex background execution is unsupported",
            )
        } else if *cancel.borrow() {
            Outcome::Interrupted
        } else {
            failure(
                "provider_unavailable",
                "Codex event stream ended before a terminal notification",
            )
        },
    );
}
#[allow(clippy::too_many_arguments)]
async fn run_job(
    shared: Arc<Shared>,
    spec: Arc<SessionSpec>,
    job: Arc<Job>,
    snapshot: TurnSnapshot,
    text: String,
    sender: mpsc::Sender<Envelope>,
    receiver: mpsc::Receiver<Envelope>,
    mut started: oneshot::Sender<Result<Started, WorkerError>>,
) {
    if started.is_closed() {
        cancel_job(&job);
    }
    let (done, done_rx) = oneshot::channel();
    let event_owner = tokio::spawn(events(
        shared.clone(),
        spec.clone(),
        job.clone(),
        snapshot.clone(),
        receiver,
        done,
    ));
    let mut preparation = tokio::spawn(prepare(
        shared.clone(),
        spec.clone(),
        job.clone(),
        snapshot,
        text,
        sender,
    ));
    let mut cancel = job.cancel.subscribe();
    let prepared = if *cancel.borrow() {
        preparation.abort();
        let _ = preparation.await;
        Err(error("interrupted", "Codex start cancelled"))
    } else {
        tokio::select! {result=&mut preparation=>result.unwrap_or_else(|_|Err(error("provider_unavailable","Codex preparation failed"))),_=cancel.changed()=>{preparation.abort();let _=preparation.await;Err(error("interrupted","Codex start cancelled"))},_=started.closed()=>{cancel_job(&job);preparation.abort();let _=preparation.await;Err(error("interrupted","Codex start waiter dropped"))}}
    };
    if prepared.is_ok() {
        let result = Started {
            turn_id: job.public_id.clone(),
            done: Box::pin(async move {
                done_rx.await.unwrap_or_else(|_| {
                    failure("provider_unavailable", "Codex event owner failed").into()
                })
            }),
        };
        if started.send(Ok(result)).is_err() {
            cancel_job(&job);
        } else {
            job.prepared.send_replace(true);
        }
        loop {
            let changed = job.changed.notified();
            tokio::pin!(changed);
            changed.as_mut().enable();
            if *cancel.borrow_and_update()
                || (job.detached.load(Ordering::Acquire)
                    && job.info.lock().expect("Codex job").provider_terminal)
            {
                break;
            }
            tokio::select! { _ = cancel.changed() => {}, _ = changed => {} }
        }
    } else {
        let uncertain = job.info.lock().expect("Codex job").uncertain_start;
        let failure = if uncertain {
            error(
                "start_unknown",
                "Codex turn identity could not be confirmed",
            )
        } else {
            prepared.err().unwrap_or_else(unavailable)
        };
        if let Some(admission) = job.memory_registration.get() {
            let never_sent = {
                let info = job.info.lock().expect("Codex job");
                !info.dispatched && !info.thread_inflight && !info.uncertain_start
            };
            let keep_healthy = admission.healthy_warm
                && failure.code == "interrupted"
                && never_sent
                && admission.registration.available();
            if !keep_healthy {
                admission.registration.close();
            }
        }
        let _ = started.send(Err(failure));
        cancel_job(&job);
    }
    if let Some(memory) = &shared.memory {
        memory.revoke(&job.ticket);
    }
    cleanup_job(&shared, &job).await;
    // Revoke/interrupt/stop above before waiting on policy IO. A stopped OS
    // process alone cannot prove a detached host filesystem check has finished.
    wait_checks(&job).await;
    if let Some(memory) = &shared.memory {
        while memory.drain(job.ticket.clone()).await.is_err() {
            job.closed.send_replace(Closed::Unconfirmed);
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }
    // Removing the only route sender closes the per-ticket queue in order. Its
    // owner drains queued terminal/tail frames and joins all approval tasks.
    {
        let thread = job.info.lock().expect("Codex job").thread.clone();
        if let Some(thread) = thread {
            let mut state = shared.state.lock().expect("Codex host state");
            if state
                .routes
                .get(&thread)
                .is_some_and(|r| r.ticket == job.ticket)
            {
                state.routes.remove(&thread);
            }
        }
    }
    job.event_stop.send_replace(true);
    job.changed.notify_waiters();
    let _ = event_owner.await;
    if job.background_visible.swap(false, Ordering::AcqRel) {
        let _ = publish_background(&shared, &job, Vec::new()).await;
    }
    {
        let mut state = shared.state.lock().expect("Codex host state");
        state.jobs.remove(&job.ticket);
        if let Some(session) = state.sessions.get_mut(&spec.key)
            && session.busy.as_ref() == Some(&job.ticket)
        {
            session.busy = None;
        }
    }
    job.closed.send_replace(Closed::Confirmed);
    shared.changed.notify_waiters();
}
async fn wait_provider_terminal(
    info: &Mutex<Info>,
    changed: &Notify,
    shared_changed: &Notify,
    #[cfg(test)] mut after_false: Option<Box<dyn FnOnce() + Send>>,
) {
    loop {
        // Register both wakeups before checking the predicate. The router can
        // publish terminal + notify_waiters from another runtime worker.
        let changed = changed.notified();
        let shared_changed = shared_changed.notified();
        tokio::pin!(changed, shared_changed);
        changed.as_mut().enable();
        shared_changed.as_mut().enable();
        if info.lock().expect("Codex job").provider_terminal {
            return;
        }
        #[cfg(test)]
        if let Some(hook) = after_false.take() {
            hook();
        }
        tokio::select! {_=changed=>{},_=shared_changed=>{}}
    }
}

async fn cleanup_job(shared: &Shared, job: &Job) {
    // Never release the ticket/daemon ownership while its durable write can
    // still mutate the registry. Preparation cancellation cannot detach this IO.
    let persistence = { job.persistence.lock().expect("Codex persistence").take() };
    if let Some(persistence) = persistence {
        let _ = persistence.await;
    }
    let responders_quiet = tokio::time::timeout(shared.timeouts.interrupt, async {
        loop {
            let changed = job.changed.notified();
            tokio::pin!(changed);
            changed.as_mut().enable();
            if job.responders.load(Ordering::Acquire) == 0 {
                return;
            }
            changed.await;
        }
    })
    .await
    .is_ok();
    let (thread, native, dispatched, terminal, unknown, unsupported) = {
        let info = job.info.lock().expect("Codex job");
        (
            info.thread.clone(),
            info.native.clone(),
            info.dispatched,
            info.provider_terminal,
            info.thread_inflight,
            info.unsupported,
        )
    };
    let mut confirmed = !dispatched && !unknown && !unsupported && responders_quiet;
    if dispatched && terminal && !unsupported && responders_quiet {
        confirmed = true;
    }
    if !confirmed
        && dispatched
        && let Some((thread, native)) = thread.zip(native)
    {
        let client = { shared.client.borrow().clone() };
        if let Some(client) = client {
            let timeout = shared.timeouts.interrupt;
            let wait = async {
                let _ = client
                    .request(
                        "turn/interrupt",
                        json!({"threadId":thread,"turnId":native}),
                        timeout,
                    )
                    .await;
                wait_provider_terminal(
                    &job.info,
                    &job.changed,
                    &shared.changed,
                    #[cfg(test)]
                    None,
                )
                .await;
            };
            let _ = tokio::time::timeout(timeout, wait).await;
        }
        {
            let info = job.info.lock().expect("Codex job");
            confirmed = info.provider_terminal && !info.unsupported && responders_quiet;
        }
    }
    if confirmed {
        job.execution.store(TERMINAL, Ordering::Release);
        shared.changed.notify_waiters();
        return;
    }
    job.execution.store(QUARANTINED, Ordering::Release);
    retire(shared, false);
    loop {
        let notified = shared.changed.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        let status = shared.state.lock().expect("Codex host state").status;
        match status {
            HostStatus::Stopped => return,
            HostStatus::Unconfirmed => {
                job.closed.send_replace(Closed::Unconfirmed);
            }
            _ => {}
        }
        notified.await;
    }
}
fn approval_context(mode: Approval, broker: bool) -> String {
    let label = match mode {
        Approval::ReadOnly => "Только чтение",
        Approval::Ask => "Спрашивать",
        Approval::Workspace => "Правки в папке без вопросов",
        Approval::Full => "Полный доступ",
        Approval::Inherit => "Как в настройках Claude",
    };
    let (sandbox, policy) = policy(mode, broker);
    let mut lines = vec![
        "<pult_runtime_context>".into(),
        format!(
            "Контекст Пульта для этого хода: провайдер codex; выбран режим «{label}» ({}). При смене режима ориентируйся на контекст текущего хода и действующие ограничения инструментов.",
            mode.as_str()
        ),
        format!("Codex: sandbox={sandbox}, approval_policy={policy}."),
    ];
    if mode == Approval::ReadOnly {
        lines.push("Песочница разрешает чтение; расширение доступа запрашивается отдельно.".into());
    }
    if mode == Approval::Workspace {
        lines.push("Разрешены правки в рабочей папке. Запросить запуск вне песочницы в этом режиме нельзя: «без вопросов» означает автоматический отказ для действий, требующих расширения доступа.".into());
    }
    if policy == "on-request" {
        lines.push("Для необходимого действия за пределами песочницы используй штатный запрос разрешения: он приходит человеку в Inbox Пульта.".into());
    }
    if mode != Approval::Full {
        lines.push("Вложенные процессы, включая claude и codex, наследуют песочницу. Сеть, localhost, Keychain или файлы авторизации могут быть недоступны, даже когда CLI работает в обычном терминале.".into());
    }
    if mode == Approval::Workspace && broker {
        lines.push("Если задача требует выхода из песочницы, объясни причину и предложи пользователю переключить режим этой сессии на «Спрашивать», затем повторить запрос. Сам режим не меняй и ограничения не обходи.".into());
    }
    if !broker {
        lines.push("Сейчас брокер разрешений недоступен: действия, требующие подтверждения, отклоняются. Объясни это пользователю; подтверждение в тексте чата не заменяет разрешение инструмента.".into());
    }
    if mode == Approval::Full {
        lines.push("Пульт не ставит свою песочницу или запросы разрешений в этом режиме. Это не гарантирует доступ к сети, Keychain, учётной записи или ресурсам ОС.".into());
    }
    lines.push("При отказе доступа или ответе вложенной CLI «Not logged in» сначала различай ограничения текущего процесса и состояние входа пользователя. Сообщай наблюдаемый факт и источник ограничения; такой ответ сам по себе не доказывает, что пользователь вышел из аккаунта. Повторный вход предлагай после подтверждения проблемы авторизации вне ограниченного процесса.".into());
    lines.push("</pult_runtime_context>".into());
    lines.join("\n")
}

#[cfg(test)]
mod blocking_check_tests {
    use super::*;

    #[tokio::test]
    async fn cancelled_approval_waiter_retains_blocked_check_until_it_finishes() {
        let snapshot = TurnSnapshot {
            key: SessionKey {
                name: "fixture".into(),
                created_at: "fixture".into(),
            },
            provider: Provider::Codex,
            cwd: "/fixture".into(),
            settings: Default::default(),
        };
        let ticket = crate::turn_coordinator::Coordinator::new(Default::default())
            .unwrap()
            .reserve(snapshot.clone())
            .unwrap();
        let job = Arc::new(Job {
            ticket,
            public_id: "fixture".into(),
            info: Mutex::new(Info {
                thread: None,
                native: None,
                model: None,
                effective: snapshot.settings.approval,
                thread_inflight: false,
                dispatched: false,
                acknowledged: true,
                uncertain_start: false,
                dispatch_started: None,
                provider_terminal: false,
                unsupported: false,
                open_tools: HashMap::new(),
                subagents: Subagents::default(),
                waits: HashMap::new(),
            }),
            execution: AtomicU8::new(EXECUTING),
            cancel: watch::channel(false).0,
            approval_closed: watch::channel(false).0,
            responders: AtomicUsize::new(1),
            checks: AtomicUsize::new(0),
            event_stop: watch::channel(false).0,
            background_visible: AtomicBool::new(false),
            prepared: watch::channel(false).0,
            detached: AtomicBool::new(false),
            closed: watch::channel(Closed::Pending).0,
            changed: Notify::new(),
            persistence: Mutex::new(None),
            memory_turn: std::sync::OnceLock::new(),
            memory_registration: std::sync::OnceLock::new(),
        });
        let (wire, mut peer) = crate::codex_rpc::memory_wire(2);
        let (client, mut events) = crate::codex_rpc::spawn(wire, Default::default()).unwrap();
        peer.outbound
            .send(Ok(json!({"id":"approval","method":"approve","params":{}})))
            .await
            .unwrap();
        let Event::ServerRequest { permit, .. } = events.recv().await.unwrap() else {
            panic!("server request");
        };
        let responder = ScopedResponder {
            client: client.clone(),
            permit: Some(permit),
            job: job.clone(),
        };
        let entered = Arc::new(Notify::new());
        let arriving = entered.clone();
        let release = Arc::new((Mutex::new(false), std::sync::Condvar::new()));
        let barrier = release.clone();
        let gate = Arc::new(move |_: &Ticket, _: &TurnSnapshot| {
            arriving.notify_one();
            let (lock, changed) = &*barrier;
            let mut released = lock.lock().unwrap();
            while !*released {
                released = changed.wait(released).unwrap();
            }
            DispatchDecision::Allow
        });
        let expected = snapshot.settings.approval;
        let task = tokio::spawn(responder.respond_checked(
            gate,
            snapshot,
            expected,
            Ok(json!({"decision":"allow"})),
        ));
        tokio::time::timeout(Duration::from_secs(5), entered.notified())
            .await
            .unwrap();
        cancel_job(&job);
        task.abort();
        let _ = task.await;
        let retained = job.checks.load(Ordering::Acquire) == 1;
        let mut waiting = Box::pin(wait_checks(&job));
        let pending = waiting
            .as_mut()
            .poll(&mut Context::from_waker(Waker::noop()))
            .is_pending();
        *release.0.lock().unwrap() = true;
        release.1.notify_all();
        tokio::time::timeout(Duration::from_secs(5), waiting)
            .await
            .unwrap();
        let frame = tokio::time::timeout(Duration::from_secs(5), peer.inbound.recv())
            .await
            .unwrap()
            .unwrap();
        assert!(
            retained && pending,
            "cancelled handler detached an unfinished policy check"
        );
        assert!(
            frame.get("error").is_some(),
            "revoked check sent a late native allow"
        );
        assert_eq!(job.responders.load(Ordering::Acquire), 0);
        client.shutdown();
    }

    #[tokio::test]
    async fn first_poll_enqueues_request_and_response_before_async_wait() {
        let (wire, mut peer) = crate::codex_rpc::memory_wire(2);
        let (client, mut events) = crate::codex_rpc::spawn(wire, Default::default()).unwrap();
        let request_client = client.clone();
        let request = first_poll(Box::pin(async move {
            request_client
                .request("fixture", json!({}), Duration::from_secs(5))
                .await
        }));
        assert!(request.result.is_pending());
        // Never repoll the request until the peer observes its enqueued frame.
        let frame = tokio::time::timeout(Duration::from_secs(5), peer.inbound.recv())
            .await
            .unwrap()
            .unwrap();
        peer.outbound
            .send(Ok(json!({"id":frame["id"],"result":{}})))
            .await
            .unwrap();
        request.finish().await.unwrap();
        peer.outbound
            .send(Ok(json!({"id":"fixture","method":"approve","params":{}})))
            .await
            .unwrap();
        let Event::ServerRequest { permit, .. } = events.recv().await.unwrap() else {
            panic!("server request");
        };
        let response_client = client.clone();
        let response = first_poll(Box::pin(async move {
            response_client
                .respond(permit, Ok(json!({"decision":"deny"})))
                .await
        }));
        let frame = tokio::time::timeout(Duration::from_secs(5), peer.inbound.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(frame["id"], "fixture");
        assert_eq!(frame["result"]["decision"], "deny");
        response.finish().await.unwrap();
        client.shutdown();
    }
}

#[cfg(test)]
mod terminal_wait_tests {
    use super::*;
    fn info() -> Arc<Mutex<Info>> {
        Arc::new(Mutex::new(Info {
            thread: None,
            native: None,
            model: None,
            effective: Approval::ReadOnly,
            thread_inflight: false,
            dispatched: true,
            acknowledged: true,
            uncertain_start: false,
            dispatch_started: None,
            provider_terminal: false,
            unsupported: false,
            open_tools: HashMap::new(),
            subagents: Subagents::default(),
            waits: HashMap::new(),
        }))
    }
    #[tokio::test]
    async fn terminal_between_false_read_and_wait_registration_is_never_lost() {
        for job_notification in [true, false] {
            let info = info();
            let changed = Arc::new(Notify::new());
            let shared_changed = Arc::new(Notify::new());
            let publishing = info.clone();
            let notify = if job_notification {
                changed.clone()
            } else {
                shared_changed.clone()
            };
            let mut waiting = Box::pin(wait_provider_terminal(
                &info,
                &changed,
                &shared_changed,
                Some(Box::new(move || {
                    publishing.lock().unwrap().provider_terminal = true;
                    notify.notify_waiters();
                })),
            ));
            assert!(
                waiting
                    .as_mut()
                    .poll(&mut Context::from_waker(Waker::noop()))
                    .is_ready(),
                "known terminal plus notification was lost between predicate and wait; job_notification={job_notification}"
            );
        }
    }
    #[tokio::test]
    async fn unrelated_notification_does_not_confirm_a_nonterminal_turn() {
        let info = info();
        let changed = Arc::new(Notify::new());
        let shared_changed = Arc::new(Notify::new());
        let unrelated = shared_changed.clone();
        let mut waiting = Box::pin(wait_provider_terminal(
            &info,
            &changed,
            &shared_changed,
            Some(Box::new(move || unrelated.notify_waiters())),
        ));
        assert!(
            waiting
                .as_mut()
                .poll(&mut Context::from_waker(Waker::noop()))
                .is_pending()
        );
        info.lock().unwrap().provider_terminal = true;
        changed.notify_waiters();
        assert!(
            waiting
                .as_mut()
                .poll(&mut Context::from_waker(Waker::noop()))
                .is_ready()
        );
    }
    #[tokio::test]
    async fn already_terminal_needs_no_notification() {
        let info = info();
        info.lock().unwrap().provider_terminal = true;
        let changed = Notify::new();
        let shared_changed = Notify::new();
        let mut waiting = Box::pin(wait_provider_terminal(
            &info,
            &changed,
            &shared_changed,
            None,
        ));
        assert!(
            waiting
                .as_mut()
                .poll(&mut Context::from_waker(Waker::noop()))
                .is_ready()
        );
    }
}
