//! Dedicated Route B execution. No Runtime activation or production memory wiring.
use crate::turn_completion::{CompletionUnavailable, WorkerCompletion};
use crate::{
    memory_policy::Policy,
    prompt_attachments::{self, PromptAttachment},
    turn_coordinator::{Outcome, Ticket},
    turn_driver::{
        DispatchDecision, DispatchGate, Driver, EventSink, Progress, Started, Task, Worker,
        WorkerError,
    },
    turn_snapshot::{Approval, Provider, SessionKey, TurnSnapshot},
    worker_process::{
        Framing, Launch, PreparedInput, Process, SpawnDenied, SpawnGate, SpawnPermit,
        StartingProcess, StderrPolicy, StopSignal,
    },
    zcode_appserver_protocol::{
        self as codec, Incoming, OutboundRequest, RequestId, Response, ReverseRequest, SessionMode,
        SnapshotAcknowledgement, SnapshotMethod, StdioMcpServer, SubscribeAcknowledgement,
        Workspace,
    },
    zcode_events::{self, HostBinding, Normalizer, TrustedCallback},
    zcode_host_services::{
        AppServerAttempt, AppServerInputFrontier, AppServerNativeObserver, AppServerSessionStore,
        AppServerStartedEvidence, HostInputIds, JoinedCleanup, ReserveRequest, ZcodeOwner,
    },
    zcode_launch::ContextLanguage,
    zcode_worker::SpawnGateFactory,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs::{self, Metadata, OpenOptions},
    future::Future,
    io::{self, Read},
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex, Weak,
        atomic::{AtomicBool, AtomicU8, AtomicU64, AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};
use tokio::sync::{Notify, mpsc, oneshot, watch};
use tokio::task::JoinHandle;
const QUEUE: usize = 16;
const EARLY_BYTES: usize = 2 * 1024 * 1024;
// Installed ZCode 0.18.3 vendor CLI whose Build+Plan behavior was audited.
const ZCODE_PLAN_BUNDLE_SHA256: [u8; 32] = [
    0x4d, 0x21, 0xa0, 0xe0, 0xfc, 0xe9, 0xd9, 0x61, 0xc8, 0x0d, 0xe5, 0xf1, 0x10, 0x45, 0xcf, 0x56,
    0xd7, 0xcc, 0xc8, 0x90, 0xaa, 0xe7, 0x6f, 0x51, 0x3f, 0x34, 0x37, 0x90, 0x1e, 0x28, 0x4b, 0x1d,
];
const MAX_ZCODE_PLAN_BUNDLE_BYTES: u64 = 20 * 1024 * 1024;

#[derive(PartialEq, Eq)]
struct PlanProgramIdentity {
    device: u64,
    inode: u64,
    len: u64,
    mode: u32,
    modified: (i64, i64),
    changed: (i64, i64),
}
impl PlanProgramIdentity {
    fn of(file: &Metadata) -> Option<Self> {
        (file.is_file() && file.mode() & 0o111 != 0 && file.len() <= MAX_ZCODE_PLAN_BUNDLE_BYTES)
            .then(|| Self {
                device: file.dev(),
                inode: file.ino(),
                len: file.len(),
                mode: file.mode(),
                modified: (file.mtime(), file.mtime_nsec()),
                changed: (file.ctime(), file.ctime_nsec()),
            })
    }
    fn matches_path(&self, path: &Path) -> bool {
        fs::symlink_metadata(path)
            .ok()
            .and_then(|m| Self::of(&m))
            .as_ref()
            == Some(self)
    }
    fn audit(path: &Path, expected: &[u8; 32]) -> Option<Self> {
        let mut file = OpenOptions::new()
            .read(true)
            .custom_flags(nix::libc::O_NOFOLLOW | nix::libc::O_NONBLOCK)
            .open(path)
            .ok()?;
        let identity = Self::of(&file.metadata().ok()?)?;
        if !identity.matches_path(path) {
            return None;
        }
        let mut digest = Sha256::new();
        let bytes = io::copy(&mut (&mut file).take(identity.len + 1), &mut digest).ok()?;
        let actual: [u8; 32] = digest.finalize().into();
        (bytes == identity.len
            && actual == *expected
            && Self::of(&file.metadata().ok()?).as_ref() == Some(&identity)
            && identity.matches_path(path))
        .then_some(identity)
    }
}
fn error(code: &str) -> WorkerError {
    WorkerError {
        code: code.into(),
        message: "ZCode app-server operation failed".into(),
    }
}
fn unavailable() -> WorkerError {
    error("provider_unavailable")
}
fn interrupted() -> WorkerError {
    error("interrupted")
}
fn protocol() -> WorkerError {
    error("protocol_error")
}
fn failure(e: &WorkerError) -> Outcome {
    Outcome::Failure {
        code: e.code.clone(),
        message: e.message.clone(),
    }
}
fn random(prefix: &str) -> Result<String, WorkerError> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|_| unavailable())?;
    Ok(format!(
        "{prefix}{}",
        bytes
            .iter()
            .enumerate()
            .map(|(i, b)| {
                format!(
                    "{}{b:02x}",
                    if [4, 6, 8, 10].contains(&i) { "-" } else { "" }
                )
            })
            .collect::<String>()
    ))
}
/// Held through synchronous first-input handoff. No IO/callback in Drop.
pub trait InputPermit {}
pub trait InputGate: Send + Sync {
    fn enter(&self) -> Result<Box<dyn InputPermit + '_>, WorkerError>;
}
pub type InputGateFactory = Arc<
    dyn Fn(AppServerAttempt, TurnSnapshot) -> Result<Arc<dyn InputGate>, WorkerError> + Send + Sync,
>;
#[derive(Clone)]
pub struct ResourceContext {
    pub ticket: Ticket,
    pub snapshot: TurnSnapshot,
    pub generation: u64,
    pub public_turn: String,
}
pub struct PreparedResources {
    context: ResourceContext,
    servers: Vec<StdioMcpServer>,
}
impl PreparedResources {
    /// Host factory only: memory-off must return unavailable instead of a dummy server.
    pub fn new(
        context: ResourceContext,
        servers: Vec<StdioMcpServer>,
    ) -> Result<Self, WorkerError> {
        if servers.is_empty() || servers.len() > codec::MAX_MCP_SERVERS {
            return Err(unavailable());
        }
        Ok(Self { context, servers })
    }
}
pub trait ResourcePermit {}
pub trait ScopedResources: Send + Sync {
    /// Own preparation through cancellation. V1 is memory-on only.
    fn prepare(&self, context: ResourceContext) -> Task<Result<PreparedResources, WorkerError>>;
    fn catalog(&self, ticket: Ticket, generation: u64)
    -> Task<Result<Option<String>, WorkerError>>;
    /// Consent/Registry/Runtime are already held. Read current metadata from the
    /// frontier; never reacquire Registry or perform FS/DB/callback work here.
    fn check<'a>(
        &'a self,
        frontier: &'a AppServerInputFrontier<'_>,
        ticket: &Ticket,
        generation: u64,
    ) -> Result<Box<dyn ResourcePermit + 'a>, WorkerError>;
    fn check_reply<'a>(
        &'a self,
        _: &'a crate::zcode_host_services::AppServerReplyFrontier<'_>,
        _: &Ticket,
        _: u64,
    ) -> Result<Box<dyn ResourcePermit + 'a>, WorkerError> {
        Err(unavailable())
    }
    fn revoke(&self, ticket: &Ticket, generation: u64);
    fn drain(&self, ticket: Ticket, generation: u64) -> Task<Result<(), WorkerError>>;
}
#[derive(Clone)]
pub struct ReverseContext {
    pub ticket: Ticket,
    pub generation: u64,
    pub(crate) pending: Option<Arc<NativePending>>,
}
/// Actual first host observation of this owned Driver Running receipt.
/// No public constructor, Clone, Debug or serde; never restamped by a slow binder.
pub struct ObservedRunning {
    accepted: crate::turn_driver::Accepted,
    observed_at: Instant,
}
impl ObservedRunning {
    pub(crate) fn accepted(&self) -> &crate::turn_driver::Accepted {
        &self.accepted
    }
    pub(crate) fn observed_at(&self) -> Instant {
        self.observed_at
    }
    pub(crate) fn deadline(&self, admitted: Instant, timeout: Duration) -> Instant {
        admitted.max(self.observed_at) + timeout
    }
}
/// Separate post-accepted source gate, created only for a short blocking scope.
pub trait ReplyPermit {}
pub trait ReplyGate: Send + Sync {
    fn bind_accepted(
        &self,
        attempt: AppServerAttempt,
        native: crate::zcode_host_services::Acceptance,
        accepted: ObservedRunning,
        generation: u64,
    ) -> Result<Arc<crate::zcode_host_services::AcceptedNativeSource>, WorkerError>;
    fn enter(
        &self,
        source: &crate::zcode_host_services::AcceptedNativeSource,
    ) -> Result<Box<dyn ReplyPermit + '_>, WorkerError>;
}
pub type ReplyGateFactory = Arc<dyn Fn() -> Result<Arc<dyn ReplyGate>, WorkerError> + Send + Sync>;
/// One immutable wire request and its separate one-use reply action. No JSON ctor.
pub(crate) struct NativePending {
    pub(crate) request: Arc<ReverseRequest>,
    pub(crate) ticket: Ticket,
    pub(crate) generation: u64,
    pub(crate) source: std::sync::OnceLock<Arc<crate::zcode_host_services::AcceptedNativeSource>>,
    pub(crate) action: std::sync::OnceLock<crate::turn_driver::NativeReplyAction>,
    pub(crate) expires: std::sync::OnceLock<Instant>,
    pub(crate) changed: Notify,
    gate: Mutex<()>,
    state: AtomicU8,
    _local: tokio::sync::OwnedSemaphorePermit,
    _global: tokio::sync::OwnedSemaphorePermit,
}
impl NativePending {
    pub(crate) fn valid(&self) -> bool {
        self.state.load(Ordering::Acquire) == 0
    }
    pub(crate) fn revoke(&self) {
        let _gate = self
            .gate
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let _ = self
            .state
            .compare_exchange(0, 2, Ordering::AcqRel, Ordering::Acquire);
        if let Some(action) = self.action.get() {
            action.cancel();
        }
        self.changed.notify_waiters();
    }
    fn bind(
        &self,
        source: Arc<crate::zcode_host_services::AcceptedNativeSource>,
        expires: Instant,
    ) -> Result<(), WorkerError> {
        let _gate = self.gate.lock().map_err(|_| interrupted())?;
        if !self.valid()
            || source.ticket() != &self.ticket
            || source.generation() != self.generation
        {
            return Err(interrupted());
        }
        let turn = self.request.interaction_turn().ok_or_else(protocol)?;
        if self.request.session_id() != Some(source.native_session_id())
            || turn != source.native_turn_id()
        {
            return Err(protocol());
        }
        self.source.set(source).map_err(|_| protocol())?;
        self.expires.set(expires).map_err(|_| protocol())?;
        self.action
            .set(crate::turn_driver::NativeReplyAction::new(
                self.ticket.clone(),
                expires,
            ))
            .map_err(|_| protocol())?;
        Ok(())
    }
}
pub struct BoundReverseReply {
    id: RequestId,
    body: ReplyBody,
}
enum ReplyBody {
    Conservative(Vec<u8>),
    Approved(crate::zcode_native_permissions::NativeApprovalReceipt),
}
impl BoundReverseReply {
    /// Conservative public constructor; native data alone cannot approve a call.
    pub fn default_deny(request: &ReverseRequest) -> Result<Self, WorkerError> {
        Ok(Self {
            id: request.id().clone(),
            body: ReplyBody::Conservative(request.default_deny().map_err(|_| protocol())?),
        })
    }
    pub(crate) fn approved_once(
        receipt: crate::zcode_native_permissions::NativeApprovalReceipt,
    ) -> Self {
        Self {
            id: receipt.pending().request.id().clone(),
            body: ReplyBody::Approved(receipt),
        }
    }
}
pub trait NativeInteractions: Send + Sync {
    fn handle(
        &self,
        context: ReverseContext,
        request: Arc<ReverseRequest>,
    ) -> Task<Result<BoundReverseReply, WorkerError>>;
    fn revoke(&self, ticket: &Ticket, generation: u64);
    fn drain(&self, _: Ticket, _: u64) -> Task<Result<(), WorkerError>> {
        Box::pin(async { Ok(()) })
    }
}
pub struct DenyInteractions;
impl NativeInteractions for DenyInteractions {
    fn handle(
        &self,
        _: ReverseContext,
        request: Arc<ReverseRequest>,
    ) -> Task<Result<BoundReverseReply, WorkerError>> {
        Box::pin(async move { BoundReverseReply::default_deny(&request) })
    }
    fn revoke(&self, _: &Ticket, _: u64) {}
}
pub(crate) fn session_mode(approval: Approval) -> Option<SessionMode> {
    match approval {
        Approval::ReadOnly => Some(SessionMode::Plan),
        Approval::Ask => Some(SessionMode::Guarded),
        Approval::Workspace => Some(SessionMode::Edit),
        Approval::Full => Some(SessionMode::Yolo),
        Approval::Inherit => None,
    }
}

pub struct Config {
    pub session: SessionKey,
    pub home: PathBuf,
    pub launch: Launch,
    pub workspace_key: String,
    pub native_mode: SessionMode,
    pub captured_approval: Approval,
    pub start_deadline: Instant,
    pub reverse_timeout: Duration,
    pub permission_timeout: Option<Duration>,
    pub attachments: Vec<PromptAttachment>,
    pub language: ContextLanguage,
}
pub struct Services {
    pub driver: Weak<Driver>,
    pub owner: Arc<ZcodeOwner>,
    pub store: Arc<dyn AppServerSessionStore>,
    pub sink: Arc<dyn EventSink>,
    pub gate: Arc<dyn DispatchGate>,
    pub spawn_gate: SpawnGateFactory,
    pub input_gate: InputGateFactory,
    pub reply_gate: Option<ReplyGateFactory>,
    pub permission_slots: Option<Arc<tokio::sync::Semaphore>>,
    pub resources: Arc<dyn ScopedResources>,
    pub interactions: Arc<dyn NativeInteractions>,
    pub redactors: Arc<dyn Fn() -> Box<dyn zcode_events::Redactor> + Send + Sync>,
    pub fatal_storage: Arc<dyn Fn() + Send + Sync>,
}
struct State {
    used: bool,
    closed: bool,
    active: Option<Arc<Job>>,
}
struct Inner {
    config: Config,
    services: Services,
    plan_bundle_digest: [u8; 32],
    state: Mutex<State>,
}
struct Vault {
    starting: Option<StartingProcess>,
    process: Option<Process>,
}
struct Write {
    frame: PreparedInput,
    first_input: bool,
}
enum Pending {
    Bootstrap(oneshot::Sender<Response>),
    Send { expected: RequestId, sid: String },
}
struct Wire {
    pending: HashMap<String, Pending>,
    observer: AppServerNativeObserver,
    plan_projection: Option<oneshot::Sender<codec::PlanProjection>>,
    sid: String,
    reverse_ids: Vec<RequestId>,
    interaction_announcements: HashMap<String, [u8; 32]>,
}
enum Event {
    Accepted(AppServerStartedEvidence),
    Native(BufferedEvent),
    Eof,
}
struct BufferedEvent {
    event: Option<event_profile::Event>,
    bytes: usize,
    budget: Arc<AtomicUsize>,
}
impl BufferedEvent {
    fn new(event: event_profile::Event, budget: Arc<AtomicUsize>) -> Result<Self, WorkerError> {
        let bytes = event.bytes();
        budget
            .try_update(Ordering::AcqRel, Ordering::Acquire, |n| {
                n.checked_add(bytes).filter(|n| *n <= EARLY_BYTES)
            })
            .map_err(|_| error("capacity"))?;
        Ok(Self {
            event: Some(event),
            bytes,
            budget,
        })
    }
    fn take(mut self) -> event_profile::Event {
        self.event.take().expect("owned buffered event")
    }
}
impl Drop for BufferedEvent {
    fn drop(&mut self) {
        self.budget.fetch_sub(self.bytes, Ordering::AcqRel);
    }
}
#[derive(Clone, Copy)]
enum Closed {
    Pending,
    Unconfirmed,
    Confirmed,
}
/// Observe owned cleanup without abandoning its supervisor/process. Unknown
/// cleanup wakes the Driver so its existing close/quarantine protocol can run.
/// Confirmed cleanup alone never invents a native start result or turn outcome.
async fn await_owned<T>(
    mut receive: oneshot::Receiver<T>,
    mut closed: watch::Receiver<Closed>,
) -> Result<T, WorkerError> {
    loop {
        let phase = *closed.borrow_and_update();
        match phase {
            Closed::Unconfirmed => return Err(error("cleanup_unconfirmed")),
            Closed::Confirmed => return receive.await.map_err(|_| unavailable()),
            Closed::Pending => {}
        }
        tokio::select! {
            biased;
            changed = closed.changed() => {
                if changed.is_err() {
                    let confirmed = matches!(*closed.borrow(), Closed::Confirmed);
                    return if confirmed {
                        receive.await.map_err(|_| unavailable())
                    } else {
                        Err(error("cleanup_unconfirmed"))
                    };
                }
            }
            result = &mut receive => {
                // Cover a publication between changed()'s Pending poll and
                // the ready result branch; unknown cleanup wins over success.
                if matches!(*closed.borrow(), Closed::Unconfirmed) {
                    return Err(error("cleanup_unconfirmed"));
                }
                return result.map_err(|_| unavailable());
            }
        }
    }
}
/// Scheduling controls scoped to an exact Ticket; absent from production builds.
#[cfg(test)]
pub(crate) mod fault_test {
    use super::*;
    use std::sync::{Condvar, LazyLock};

    type HooksByTicket = Vec<(Ticket, Weak<Hook>)>;
    static HOOKS: LazyLock<Mutex<HooksByTicket>> = LazyLock::new(Mutex::default);

    pub(crate) struct Hook {
        pause_code: Option<&'static str>,
        pub(crate) entered: Notify,
        release: (Mutex<bool>, Condvar),
        pub(crate) first: Mutex<Option<String>>,
        pub(crate) closed: AtomicBool,
    }
    pub(crate) struct Guard(pub(crate) Arc<Hook>);
    impl Guard {
        pub(crate) fn new(ticket: Ticket, pause_code: Option<&'static str>) -> Self {
            let hook = Arc::new(Hook {
                pause_code,
                entered: Notify::new(),
                release: (Mutex::new(false), Condvar::new()),
                first: Mutex::new(None),
                closed: AtomicBool::new(false),
            });
            HOOKS.lock().unwrap().push((ticket, Arc::downgrade(&hook)));
            Self(hook)
        }
    }
    impl Drop for Guard {
        fn drop(&mut self) {
            *self.0.release.0.lock().unwrap() = true;
            self.0.release.1.notify_all();
        }
    }
    fn find(ticket: &Ticket) -> Option<Arc<Hook>> {
        let mut hooks = HOOKS.lock().unwrap();
        hooks.retain(|(_, hook)| hook.strong_count() > 0);
        hooks
            .iter()
            .find(|(key, _)| key == ticket)
            .and_then(|(_, hook)| hook.upgrade())
    }
    pub(super) fn after_revoke(ticket: &Ticket, code: &str) {
        if let Some(hook) = find(ticket)
            && hook.pause_code == Some(code)
        {
            hook.entered.notify_one();
            tokio::task::block_in_place(|| {
                let mut open = hook.release.0.lock().unwrap();
                while !*open {
                    open = hook.release.1.wait(open).unwrap();
                }
            });
        }
    }
    pub(super) fn published(ticket: &Ticket, failure: Option<&WorkerError>) {
        if let Some(hook) = find(ticket) {
            let mut first = hook.first.lock().unwrap();
            if first.is_none() {
                *first = failure.map(|e| e.code.clone());
            }
        }
    }
    pub(super) fn reader_closed(ticket: &Ticket) {
        if let Some(hook) = find(ticket) {
            hook.closed.store(true, Ordering::Release);
        }
    }
}

struct Job {
    ticket: Ticket,
    generation: u64,
    public_turn: String,
    cancel: watch::Sender<bool>,
    closed: watch::Sender<Closed>,
    failure: watch::Sender<Option<WorkerError>>,
    retry: Notify,
    publication: AtomicU8,
    uncertain_io: AtomicBool,
    closing: AtomicBool,
    buffered_bytes: Arc<AtomicUsize>,
    pending_input_write: AtomicBool,
    attempt: Mutex<Option<AppServerAttempt>>,
    signal: Mutex<Option<StopSignal>>,
    vault: tokio::sync::Mutex<Vault>,
    writer: Mutex<Option<mpsc::Sender<Write>>>,
    wire: Mutex<Option<Arc<Mutex<Wire>>>>,
    reader_task: Mutex<Option<JoinHandle<Result<(), WorkerError>>>>,
    writer_task: Mutex<Option<JoinHandle<Result<(), WorkerError>>>>,
    reverse_tasks: Mutex<Vec<JoinHandle<Result<(), WorkerError>>>>,
    accepted_source: watch::Sender<Option<Arc<crate::zcode_host_services::AcceptedNativeSource>>>,
    running_observed: watch::Sender<Option<Instant>>,
    permission_calls: Mutex<Vec<std::sync::Weak<NativePending>>>,
    permission_slots: Arc<tokio::sync::Semaphore>,
}
impl Job {
    fn cancelled(&self) -> bool {
        *self.cancel.borrow()
    }
    fn revoke_permissions(&self) {
        let calls = self
            .permission_calls
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .iter()
            .filter_map(std::sync::Weak::upgrade)
            .collect::<Vec<_>>();
        for call in calls {
            call.revoke();
        }
    }
    fn fail(&self, failure: WorkerError) {
        #[cfg(test)]
        let failure_code = failure.code.clone();
        // Publish the cause before revocation wakes callbacks that can fail too.
        self.failure.send_if_modified(|current| {
            if current.is_some() {
                return false;
            }
            *current = Some(failure);
            true
        });
        #[cfg(test)]
        fault_test::published(&self.ticket, self.failure.borrow().as_ref());
        self.revoke_permissions();
        #[cfg(test)]
        fault_test::after_revoke(&self.ticket, &failure_code);
        // Revoke Ready input before waiting on any resource admission lock.
        if let Some(a) = self.attempt.lock().expect("attempt").as_ref() {
            a.attempt().cancel_before_spawn();
            a.cancel_before_input();
        }
        self.stop();
    }
    fn stop(&self) {
        if let Some(s) = self.signal.lock().expect("signal").as_ref() {
            s.request_stop();
        }
    }
    fn cancel(&self) {
        self.revoke_permissions();
        let _ = self
            .publication
            .compare_exchange(0, 2, Ordering::AcqRel, Ordering::Acquire);
        self.cancel.send_replace(true);
        if let Some(a) = self.attempt.lock().expect("attempt").as_ref() {
            a.attempt().cancel_before_spawn();
            a.cancel_before_input();
        }
        self.stop();
        self.retry.notify_one();
    }
}
pub struct ZcodeAppServerWorker(Arc<Inner>);
impl ZcodeAppServerWorker {
    pub fn new(config: Config, services: Services) -> Result<Arc<Self>, WorkerError> {
        Self::new_with_plan_bundle(config, services, ZCODE_PLAN_BUNDLE_SHA256)
    }
    /// A trusted embedding test can supply the digest of its controlled native
    /// peer. The daemon always uses the built-in pin through `new`.
    #[doc(hidden)]
    pub fn new_with_plan_bundle(
        config: Config,
        services: Services,
        plan_bundle_digest: [u8; 32],
    ) -> Result<Arc<Self>, WorkerError> {
        if !config.home.is_absolute()
            || config.session.validate().is_err()
            || !config.launch.args.is_empty()
            || config.workspace_key.is_empty()
            || config
                .launch
                .env
                .contains_key(std::ffi::OsStr::new("PULT_MEMORY_KEY"))
            || config.reverse_timeout.is_zero()
            || config.reverse_timeout > Duration::from_secs(120)
            || config
                .permission_timeout
                .is_some_and(|d| d.is_zero() || d > Duration::from_secs(600))
            || (services.reply_gate.is_some() != config.permission_timeout.is_some())
            || (services.reply_gate.is_some() != services.permission_slots.is_some())
        {
            return Err(unavailable());
        }
        config.launch.validate_shape().map_err(|_| unavailable())?;
        Ok(Arc::new(Self(Arc::new(Inner {
            config,
            services,
            plan_bundle_digest,
            state: Mutex::new(State {
                used: false,
                closed: false,
                active: None,
            }),
        }))))
    }
    pub fn is_retired(&self) -> bool {
        let s = self.0.state.lock().expect("worker state");
        s.used && s.active.is_none()
    }
    /// Sticky real Pending poll of the first input write; diagnostic, not delivery/cleanup authority.
    pub fn observed_pending_input_write(&self) -> bool {
        self.0
            .state
            .lock()
            .expect("worker state")
            .active
            .as_ref()
            .is_some_and(|j| j.pending_input_write.load(Ordering::Acquire))
    }
    pub fn begin_shutdown(&self) {
        let job = {
            let mut s = self.0.state.lock().expect("worker state");
            s.closed = true;
            s.active.clone()
        };
        if let Some(j) = job {
            j.cancel();
        }
    }
}
impl Drop for ZcodeAppServerWorker {
    fn drop(&mut self) {
        self.begin_shutdown();
    }
}
impl Worker for ZcodeAppServerWorker {
    fn start(
        &self,
        ticket: Ticket,
        snapshot: TurnSnapshot,
        text: String,
    ) -> Task<Result<Started, WorkerError>> {
        static GENERATION: AtomicU64 = AtomicU64::new(1);
        let result = (|| {
            let mut state = self.0.state.lock().map_err(|_| unavailable())?;
            if state.used
                || state.closed
                || ticket.session() != &self.0.config.session
                || snapshot.key != self.0.config.session
            {
                return Err(unavailable());
            }
            let public_turn = random("pult-turn-")?;
            let (cancel, _) = watch::channel(false);
            let (closed, _) = watch::channel(Closed::Pending);
            let (failure, _) = watch::channel(None);
            let job = Arc::new(Job {
                ticket,
                generation: GENERATION.fetch_add(1, Ordering::Relaxed),
                public_turn,
                cancel,
                closed,
                failure,
                retry: Notify::new(),
                publication: AtomicU8::new(0),
                uncertain_io: AtomicBool::new(false),
                closing: AtomicBool::new(false),
                buffered_bytes: Arc::new(AtomicUsize::new(0)),
                pending_input_write: AtomicBool::new(false),
                attempt: Mutex::new(None),
                signal: Mutex::new(None),
                vault: tokio::sync::Mutex::new(Vault {
                    starting: None,
                    process: None,
                }),
                writer: Mutex::new(None),
                wire: Mutex::new(None),
                reader_task: Mutex::new(None),
                writer_task: Mutex::new(None),
                reverse_tasks: Mutex::new(Vec::new()),
                accepted_source: watch::channel(None).0,
                running_observed: watch::channel(None).0,
                permission_calls: Mutex::new(Vec::new()),
                permission_slots: Arc::new(tokio::sync::Semaphore::new(8)),
            });
            state.used = true;
            state.active = Some(job.clone());
            Ok(job)
        })();
        let inner = self.0.clone();
        match result {
            Err(e) => Box::pin(async move { Err(e) }),
            Ok(job) => {
                let (tx, rx) = oneshot::channel();
                let closed = job.closed.subscribe();
                tokio::spawn(supervise(inner, job, snapshot, text, tx));
                Box::pin(async move { await_owned(rx, closed).await? })
            }
        }
    }
    fn close(&self, ticket: Ticket) -> Task<Result<(), WorkerError>> {
        let job = self
            .0
            .state
            .lock()
            .expect("worker state")
            .active
            .clone()
            .filter(|j| j.ticket == ticket);
        if let Some(j) = &job {
            j.cancel();
        }
        Box::pin(async move {
            let Some(job) = job else {
                return Ok(());
            };
            let mut closed = job.closed.subscribe();
            loop {
                match *closed.borrow_and_update() {
                    Closed::Confirmed => return Ok(()),
                    Closed::Unconfirmed => return Err(error("cleanup_unconfirmed")),
                    Closed::Pending => {}
                }
                closed
                    .changed()
                    .await
                    .map_err(|_| error("cleanup_unconfirmed"))?;
            }
        })
    }
}
fn live(inner: &Inner, job: &Job) -> Result<(), WorkerError> {
    if let Some(e) = job.failure.borrow().as_ref() {
        return Err(e.clone());
    }
    if job.closing.load(Ordering::Acquire) {
        return Err(interrupted());
    }
    if job.cancelled() {
        return Err(interrupted());
    }
    if Instant::now() >= inner.config.start_deadline {
        return Err(error("start_unknown"));
    }
    if !inner
        .services
        .driver
        .upgrade()
        .is_some_and(|d| d.snapshot_for_dispatch(&job.ticket).is_some())
    {
        return Err(interrupted());
    }
    Ok(())
}
fn policy(inner: &Inner, job: &Job, snapshot: &TurnSnapshot) -> Result<(), WorkerError> {
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        inner.services.gate.check(&job.ticket, snapshot)
    }));
    match result {
        Ok(DispatchDecision::Allow) => Ok(()),
        Ok(DispatchDecision::Restrict(a)) if a == snapshot.settings.approval => Ok(()),
        _ => Err(error("access_changed")),
    }
}
struct CheckedSpawn {
    inner: Arc<Inner>,
    job: Arc<Job>,
    snapshot: TurnSnapshot,
    host: Arc<dyn SpawnGate>,
}
impl SpawnGate for CheckedSpawn {
    fn enter(&self) -> Result<Box<dyn SpawnPermit + '_>, SpawnDenied> {
        live(&self.inner, &self.job).map_err(|_| SpawnDenied)?;
        policy(&self.inner, &self.job, &self.snapshot).map_err(|_| SpawnDenied)?;
        self.host.enter()
    }
}
fn fatal(inner: &Inner, job: &Job) {
    job.uncertain_io.store(true, Ordering::Release);
    fault(inner);
}
fn fault(inner: &Inner) {
    if let Some(d) = inner.services.driver.upgrade() {
        d.report_storage_failure();
    }
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        (inner.services.fatal_storage)()
    }));
}
async fn external<T: Send + 'static>(
    inner: &Inner,
    job: &Job,
    task: Task<Result<T, WorkerError>>,
) -> Result<T, WorkerError> {
    match tokio::spawn(task).await {
        Ok(r) => r,
        Err(_) => {
            fatal(inner, job);
            Err(error("storage_unavailable"))
        }
    }
}
async fn store<T: Send + 'static>(
    inner: &Inner,
    job: &Job,
    task: Task<Result<T, crate::zcode_host_services::Error>>,
) -> Result<T, WorkerError> {
    let result = external(
        inner,
        job,
        Box::pin(async move { task.await.map_err(|e| error(e.code())) }),
    )
    .await;
    if result
        .as_ref()
        .is_err_and(|e| e.code == "storage_unavailable")
        && let Some(d) = inner.services.driver.upgrade()
    {
        d.report_storage_failure();
    }
    result
}
async fn append(inner: &Inner, job: &Job, draft: Value) -> Result<(), WorkerError> {
    let sink = inner.services.sink.clone();
    let result = external(
        inner,
        job,
        Box::pin(async move {
            sink.append(draft)
                .await
                .map_err(|_| error("storage_unavailable"))
        }),
    )
    .await;
    match result {
        Ok(r) if r.id > 0 && r.id <= 9_007_199_254_740_991 && !r.ts.is_empty() => Ok(()),
        _ => {
            fault(inner);
            Err(error("storage_unavailable"))
        }
    }
}
async fn supervise(
    inner: Arc<Inner>,
    job: Arc<Job>,
    snapshot: TurnSnapshot,
    text: String,
    start: oneshot::Sender<Result<Started, WorkerError>>,
) {
    let start = Arc::new(Mutex::new(Some(start)));
    let (done, done_rx) = oneshot::channel();
    let i = inner.clone();
    let j = job.clone();
    let s = start.clone();
    let result =
        match tokio::spawn(async move { turn(i, j, snapshot, text, s, done_rx).await }).await {
            Ok(r) => r,
            Err(_) => Err(error("worker_panic")),
        };
    revoke(&inner, &job);
    if result.is_ok() && !job.cancelled() && !job.uncertain_io.load(Ordering::Acquire) {
        close_native(&job).await;
    }
    cleanup(&inner, &job).await;
    inner.state.lock().expect("worker state").active = None;
    job.closed.send_replace(Closed::Confirmed);
    let sender = start.lock().expect("start").take();
    if let Some(sender) = sender {
        let _ = sender.send(Err(result.err().unwrap_or_else(unavailable)));
    } else {
        let _ = done.send(if job.cancelled() {
            Outcome::Interrupted.into()
        } else {
            result.unwrap_or_else(|e| failure(&e).into())
        });
    }
}
async fn close_native(job: &Job) {
    let wire = job.wire.lock().expect("wire").clone();
    let writer = job.writer.lock().expect("writer").clone();
    let (Some(wire), Some(writer)) = (wire, writer) else {
        return;
    };
    let id = RequestId::string("cleanup-close").expect("static ID");
    let (send, recv) = oneshot::channel();
    let request = {
        let mut w = match wire.lock() {
            Ok(w) => w,
            Err(_) => return,
        };
        if w.pending.len() >= QUEUE {
            return;
        }
        let request = match OutboundRequest::close(id.clone(), &w.sid).and_then(|r| r.encode()) {
            Ok(r) => r,
            Err(_) => return,
        };
        w.pending
            .insert("cleanup-close".into(), Pending::Bootstrap(send));
        request
    };
    let frame = match framing().and_then(|f| f.prepare_raw(request).map_err(|_| protocol())) {
        Ok(f) => f,
        Err(_) => return,
    };
    if writer
        .try_send(Write {
            frame,
            first_input: false,
        })
        .is_err()
    {
        return;
    }
    if let Ok(Ok(response)) = tokio::time::timeout(Duration::from_millis(100), recv).await {
        let _ = response.close_ack(&id);
    }
}
fn revoke(inner: &Inner, job: &Job) {
    job.revoke_permissions();
    if job.closing.swap(true, Ordering::AcqRel) {
        return;
    }
    let resource_revoke = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        inner.services.resources.revoke(&job.ticket, job.generation)
    }));
    let interaction_revoke = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        inner
            .services
            .interactions
            .revoke(&job.ticket, job.generation)
    }));
    if resource_revoke.is_err() || interaction_revoke.is_err() {
        fatal(inner, job);
    }
}
async fn cleanup(inner: &Inner, job: &Job) {
    if let Some(a) = job.attempt.lock().expect("attempt").as_ref() {
        a.attempt().cancel_before_spawn();
        a.cancel_before_input();
    }
    revoke(inner, job);
    job.stop();
    job.writer.lock().expect("writer").take();
    for slot in [&job.reader_task, &job.writer_task] {
        let handle = slot.lock().expect("task").take();
        if let Some(h) = handle {
            let _ = h.await;
        }
    }
    let tasks = std::mem::take(&mut *job.reverse_tasks.lock().expect("reverse"));
    for task in tasks {
        if task.await.is_err() {
            fatal(inner, job);
        }
    }
    loop {
        let stopped = {
            let mut vault = job.vault.lock().await;
            if let Some(s) = vault.starting.take() {
                vault.process = Some(s.into_process());
            }
            match vault.process.as_mut() {
                None => true,
                Some(p) => p.stop().await.is_ok(),
            }
        };
        if stopped {
            break;
        }
        job.closed.send_replace(Closed::Unconfirmed);
        job.retry.notified().await;
        job.closed.send_replace(Closed::Pending);
    }
    let interactions = inner.services.interactions.clone();
    let ticket = job.ticket.clone();
    let generation = job.generation;
    if external(
        inner,
        job,
        Box::pin(async move { interactions.drain(ticket, generation).await }),
    )
    .await
    .is_err()
    {
        fatal(inner, job);
    }
    let resources = inner.services.resources.clone();
    let ticket = job.ticket.clone();
    let generation = job.generation;
    if external(
        inner,
        job,
        Box::pin(async move { resources.drain(ticket, generation).await }),
    )
    .await
    .is_err()
    {
        fatal(inner, job);
    }
    // Unknown external completion is not JoinedCleanup, even when there was
    // no native PID. Keep the exact Attempt/marker and quarantine ownership.
    while job.uncertain_io.load(Ordering::Acquire) {
        job.closed.send_replace(Closed::Unconfirmed);
        job.retry.notified().await;
    }
    let attempt = job.attempt.lock().expect("attempt").clone();
    if let Some(a) = attempt {
        let proof = JoinedCleanup::from_owned_join(a.attempt());
        let service = inner.services.store.clone();
        let retiring = a.clone();
        let result = if a.attempt().spawn_action().never_sent() {
            store(
                inner,
                job,
                Box::pin(async move { service.clear_before_bootstrap(retiring, proof).await }),
            )
            .await
        } else {
            store(
                inner,
                job,
                Box::pin(async move { service.retire(retiring, proof).await }),
            )
            .await
        };
        if result.is_err() && !job.uncertain_io.load(Ordering::Acquire) {
            let proof = JoinedCleanup::from_owned_join(a.attempt());
            let service = inner.services.store.clone();
            let _ = store(
                inner,
                job,
                Box::pin(async move { service.retire(a, proof).await }),
            )
            .await;
        }
    }
    while job.uncertain_io.load(Ordering::Acquire) {
        job.closed.send_replace(Closed::Unconfirmed);
        job.retry.notified().await;
    }
}
fn prepared(request: OutboundRequest) -> Result<PreparedInput, WorkerError> {
    framing()?
        .prepare_raw(request.encode().map_err(|_| protocol())?)
        .map_err(|_| protocol())
}
fn framing() -> Result<Framing, WorkerError> {
    Framing::raw_ndjson(codec::MAX_FRAME_BYTES, codec::MAX_OUTBOUND_FRAME_BYTES)
        .map_err(|_| protocol())
}
fn writer(job: Arc<Job>, mut rx: mpsc::Receiver<Write>) -> JoinHandle<Result<(), WorkerError>> {
    let writing_job = job.clone();
    let writing = tokio::spawn(async move {
        let job = writing_job;
        while let Some(command) = rx.recv().await {
            let mut vault = job.vault.lock().await;
            let process = vault.process.as_mut().ok_or_else(unavailable)?;
            let mut writing = Box::pin(process.send_prepared(command.frame));
            let first = std::future::poll_fn(|cx| {
                std::task::Poll::Ready(match writing.as_mut().poll(cx) {
                    std::task::Poll::Ready(result) => Some(result),
                    std::task::Poll::Pending => None,
                })
            })
            .await;
            let result = match first {
                Some(result) => result,
                None => {
                    if command.first_input {
                        job.pending_input_write.store(true, Ordering::Release);
                    }
                    writing.await
                }
            };
            result.map_err(|_| error("start_unknown"))?;
        }
        Ok(())
    });
    tokio::spawn(async move {
        let result = writing
            .await
            .unwrap_or_else(|_| Err(error("start_unknown")));
        if let Err(e) = &result {
            job.fail(error(&e.code));
        }
        result
    })
}
async fn rpc(
    inner: &Inner,
    job: &Job,
    wire: &Mutex<Wire>,
    tx: &mpsc::Sender<Write>,
    request: OutboundRequest,
    id: &str,
) -> Result<Response, WorkerError> {
    live(inner, job)?;
    let frame = prepared(request)?;
    let (send, recv) = oneshot::channel();
    {
        let mut w = wire.lock().map_err(|_| protocol())?;
        if w.pending.len() >= QUEUE
            || w.pending
                .insert(id.into(), Pending::Bootstrap(send))
                .is_some()
        {
            return Err(protocol());
        }
    }
    tx.try_send(Write {
        frame,
        first_input: false,
    })
    .map_err(|_| error("capacity"))?;
    let mut cancel = job.cancel.subscribe();
    let mut failure_rx = job.failure.subscribe();
    if let Some(e) = failure_rx.borrow_and_update().as_ref() {
        return Err(e.clone());
    }
    tokio::select! {r=recv=>r.map_err(|_|protocol()),_=cancel.changed()=>Err(interrupted()),_=failure_rx.changed()=>Err(failure_rx.borrow().clone().unwrap_or_else(protocol)),_=tokio::time::sleep_until(inner.config.start_deadline.into())=>Err(error("start_unknown"))}
}
async fn set_mode(
    inner: &Inner,
    job: &Job,
    wire: &Mutex<Wire>,
    writes: &mpsc::Sender<Write>,
    prior: &SnapshotAcknowledgement,
    mode: SessionMode,
    request_id: &str,
) -> Result<SnapshotAcknowledgement, WorkerError> {
    let id = RequestId::string(request_id).map_err(|_| protocol())?;
    let request = OutboundRequest::set_mode(
        id.clone(),
        &prior.session_id,
        mode,
        Some(prior.state_revision),
    )
    .map_err(|_| protocol())?;
    let reply = rpc(inner, job, wire, writes, request, request_id)
        .await?
        .snapshot_ack(&id, &prior.session_id, SnapshotMethod::SetMode)
        .map_err(|_| protocol())?;
    if reply.workspace_path != prior.workspace_path
        || reply.workspace_key != prior.workspace_key
        || reply.active_turn_id.is_some()
        || reply.state_revision < prior.state_revision
        || reply.event_seq < prior.event_seq
    {
        return Err(protocol());
    }
    Ok(reply)
}

/// The legacy mode is only the base permission profile. A fresh worker
/// proves the separate Plan flag through its initial V4 snapshot.
async fn verify_plan_projection(
    inner: &Inner,
    job: &Job,
    wire: &Mutex<Wire>,
    writes: &mpsc::Sender<Write>,
    prior: &SnapshotAcknowledgement,
) -> Result<(), WorkerError> {
    if !prior.projection_ready && (prior.state_revision != 0 || prior.event_seq != 0) {
        return Err(protocol());
    }
    let (send, receive) = oneshot::channel();
    wire.lock().map_err(|_| protocol())?.plan_projection = Some(send);
    let sid = &prior.session_id;
    let connection = random("pult-plan-")?;
    let id = RequestId::string("plan-proof-subscribe").map_err(|_| protocol())?;
    let request =
        OutboundRequest::plan_subscribe(id.clone(), sid, &connection).map_err(|_| protocol())?;
    let sub = rpc(inner, job, wire, writes, request, "plan-proof-subscribe")
        .await?
        .plan_subscribe_ack(&id)
        .map_err(|_| protocol())?;
    let mut cancel = job.cancel.subscribe();
    let mut failure = job.failure.subscribe();
    live(inner, job)?;
    let projection = tokio::select! {
        result = receive => result.map_err(|_| protocol()),
        _ = cancel.changed() => Err(interrupted()),
        _ = failure.changed() => Err(failure.borrow().clone().unwrap_or_else(protocol)),
        _ = tokio::time::sleep_until(inner.config.start_deadline.into()) => Err(error("start_unknown")),
    }?;
    if !projection.verifies(&sub, prior) {
        return Err(protocol());
    }
    let id = RequestId::string("plan-proof-unsubscribe").map_err(|_| protocol())?;
    let request = OutboundRequest::plan_unsubscribe(id.clone(), sid, &connection, &sub)
        .map_err(|_| protocol())?;
    rpc(inner, job, wire, writes, request, "plan-proof-unsubscribe")
        .await?
        .plan_unsubscribe_ack(&id)
        .map_err(|_| protocol())?;
    Ok(())
}

/// Pin the proof to the legacy revision enforced by `session/send`.
async fn verify_plan_read(
    inner: &Inner,
    job: &Job,
    wire: &Mutex<Wire>,
    writes: &mpsc::Sender<Write>,
    prior: &SnapshotAcknowledgement,
) -> Result<(), WorkerError> {
    let sid = &prior.session_id;
    let id = RequestId::string("plan-proof-read").map_err(|_| protocol())?;
    let request = OutboundRequest::plan_read(id.clone(), sid).map_err(|_| protocol())?;
    let ready = rpc(inner, job, wire, writes, request, "plan-proof-read")
        .await?
        .snapshot_ack(&id, sid, SnapshotMethod::VerifyPlan)
        .map_err(|_| protocol())?;
    if ready.workspace_path != prior.workspace_path
        || ready.workspace_key != prior.workspace_key
        || ready.active_turn_id.is_some()
        || ready.has_pending_requests
        || ready.session_mode != prior.session_mode
        || ready.projection_ready != prior.projection_ready
        || ready.state_revision != prior.state_revision
        || ready.event_seq != prior.event_seq
    {
        return Err(protocol());
    }
    Ok(())
}

async fn subscribe_legacy(
    inner: &Inner,
    job: &Job,
    wire: &Mutex<Wire>,
    writes: &mpsc::Sender<Write>,
    sid: &str,
    after_seq: u64,
    request_id: &str,
) -> Result<SubscribeAcknowledgement, WorkerError> {
    let id = RequestId::string(request_id).map_err(|_| protocol())?;
    let request = OutboundRequest::subscribe(
        id.clone(),
        sid,
        codec::DeliveryKind::DesktopContinuous,
        Some(after_seq),
    )
    .map_err(|_| protocol())?;
    rpc(inner, job, wire, writes, request, request_id)
        .await?
        .subscribe_ack(&id, sid)
        .map_err(|_| protocol())
}

async fn owned_blocking<T: Send + 'static>(
    inner: &Arc<Inner>,
    job: &Arc<Job>,
    f: impl FnOnce() -> Result<T, WorkerError> + Send + 'static,
) -> Result<T, WorkerError> {
    match tokio::task::spawn_blocking(f).await {
        Ok(r) => r,
        Err(_) => {
            fatal(inner, job);
            Err(error("storage_unavailable"))
        }
    }
}
fn queue_deny(request: &ReverseRequest, tx: &mpsc::Sender<Write>) -> Result<(), WorkerError> {
    let frame = framing()?
        .prepare_raw(request.default_deny().map_err(|_| protocol())?)
        .map_err(|_| protocol())?;
    tx.try_send(Write {
        frame,
        first_input: false,
    })
    .map_err(|_| error("capacity"))
}
fn preaccepted_expired(already_observed: bool, observed: Instant, cutoff: Instant) -> bool {
    !already_observed && observed >= cutoff
}
async fn await_source(
    inner: &Arc<Inner>,
    job: &Arc<Job>,
    call: &NativePending,
    admitted: Instant,
    already_observed: bool,
) -> Result<Arc<crate::zcode_host_services::AcceptedNativeSource>, WorkerError> {
    let mut source = job.accepted_source.subscribe();
    let mut observed = job.running_observed.subscribe();
    let mut cancel = job.cancel.subscribe();
    let before = inner
        .config
        .start_deadline
        .min(admitted + inner.config.reverse_timeout);
    loop {
        let changed = call.changed.notified();
        tokio::pin!(changed);
        changed.as_mut().enable();
        if !call.valid()
            || job.cancelled()
            || job.closing.load(Ordering::Acquire)
            || job.failure.borrow().is_some()
        {
            return Err(interrupted());
        }
        let stamp = *observed.borrow_and_update();
        // A waiting pre-accepted call cannot be revived by a receipt first seen
        // after its pre-accept expiry. A fresh mid-turn call has no old start bound.
        if stamp.is_some_and(|at| preaccepted_expired(already_observed, at, before)) {
            return Err(error("interaction_timeout"));
        }
        let cutoff = stamp
            .map(|at| {
                admitted.max(at)
                    + inner
                        .config
                        .permission_timeout
                        .unwrap_or(inner.config.reverse_timeout)
            })
            .unwrap_or(before);
        if Instant::now() >= cutoff {
            return Err(error("interaction_timeout"));
        }
        if let Some(s) = source.borrow_and_update().clone() {
            return Ok(s);
        }
        tokio::select! {biased;
            r=observed.changed()=>if r.is_err(){return Err(interrupted());},
            r=source.changed()=>if r.is_err(){return Err(interrupted());},
            _=cancel.changed()=>return Err(interrupted()),
            _=changed=>{},
            _=tokio::time::sleep_until(cutoff.into())=>{
                if observed.has_changed().unwrap_or(false){continue;}
                return Err(error("interaction_timeout"));
            }
        }
    }
}
fn permission_preflight(inner: &Inner, job: &Job, call: &NativePending) -> Result<(), WorkerError> {
    if job.cancelled()
        || job.closing.load(Ordering::Acquire)
        || job.failure.borrow().is_some()
        || !call.valid()
    {
        return Err(interrupted());
    }
    let source = call.source.get().ok_or_else(unavailable)?;
    let frontier = inner
        .services
        .owner
        .prepare_app_server_reply(source)
        .map_err(|e| error(e.code()))?;
    let factory = inner.services.reply_gate.as_ref().ok_or_else(unavailable)?;
    let gate = factory()?;
    let _runtime = gate.enter(source)?;
    let _resources =
        inner
            .services
            .resources
            .check_reply(&frontier, &call.ticket, call.generation)?;
    Ok(())
}
fn approve_handoff(
    inner: &Inner,
    job: &Job,
    receipt: crate::zcode_native_permissions::NativeApprovalReceipt,
    expected: &Arc<NativePending>,
    tx: &mpsc::Sender<Write>,
) -> Result<(), WorkerError> {
    if !Arc::ptr_eq(receipt.pending(), expected) {
        return Err(protocol());
    }
    let call = receipt.pending();
    let source = call.source.get().ok_or_else(unavailable)?;
    let bytes = receipt.encode_reply()?;
    let frame = framing()?.prepare_raw(bytes).map_err(|_| protocol())?;
    // Build and keep the ephemeral Runtime gate only in this blocking closure.
    let frontier = inner
        .services
        .owner
        .prepare_app_server_reply(source)
        .map_err(|e| error(e.code()))?;
    let gate = inner.services.reply_gate.as_ref().ok_or_else(unavailable)?()?;
    let _runtime = gate.enter(source)?;
    let _resources =
        inner
            .services
            .resources
            .check_reply(&frontier, &call.ticket, call.generation)?;
    let _pending = call.gate.lock().map_err(|_| interrupted())?;
    if !call.valid()
        || job.cancelled()
        || job.closing.load(Ordering::Acquire)
        || job.failure.borrow().is_some()
        || Instant::now() >= *call.expires.get().ok_or_else(unavailable)?
    {
        return Err(interrupted());
    }
    let _seal = frontier
        .seal(call.action.get().ok_or_else(unavailable)?)
        .ok_or_else(interrupted)?;
    call.state.store(1, Ordering::Release);
    tx.try_send(Write {
        frame,
        first_input: false,
    })
    .map_err(|_| error("capacity"))
}
fn reverse(
    inner: Arc<Inner>,
    job: Arc<Job>,
    request: ReverseRequest,
    wire: Arc<Mutex<Wire>>,
    tx: mpsc::Sender<Write>,
) -> Result<(), WorkerError> {
    let static_auth_denial = matches!(&request, ReverseRequest::OfficialMcpAuthHeaders { .. });
    let interaction = request.interaction_announcement();
    if job.closing.load(Ordering::Acquire) && !static_auth_denial && interaction.is_none() {
        return queue_deny(&request, &tx);
    }
    let id = request.id().clone();
    let bridge = inner.services.reply_gate.is_some() && interaction.is_some();
    let eligible = {
        let mut w = wire.lock().map_err(|_| protocol())?;
        if w.reverse_ids.len() >= 128 || w.reverse_ids.contains(&id) {
            return Err(protocol());
        }
        let exact_scope = match &request {
            ReverseRequest::RuntimePreferences { session_id, .. }
            | ReverseRequest::Permission { session_id, .. }
            | ReverseRequest::UserInput { session_id, .. } => session_id == &w.sid,
            ReverseRequest::OfficialMcpAuthHeaders {
                workspace_path,
                workspace_key,
                ..
            } => {
                inner.config.launch.cwd.to_str() == Some(workspace_path.as_str())
                    && &inner.config.workspace_key == workspace_key
            }
        };
        if !exact_scope {
            return Err(protocol());
        }
        w.reverse_ids.push(id.clone());
        if let Some((request_id, fingerprint)) = interaction {
            if let Some(first) = w.interaction_announcements.get(request_id) {
                // A fresh RPC ID represents the same pending interaction,
                // with one card/deadline. Reply only to the original ID.
                return if first == fingerprint {
                    Ok(())
                } else {
                    Err(protocol())
                };
            }
            w.interaction_announcements
                .insert(request_id.to_owned(), *fingerprint);
        }
        !bridge
            || request
                .interaction_turn()
                .is_some_and(|turn| w.observer.matching_started_turn() == Some(turn.as_str()))
    };
    // Official MCP auth is a same-workspace compatibility reply only.
    // It never invokes an interaction handler, account store or network client.
    if static_auth_denial || !eligible || job.closing.load(Ordering::Acquire) {
        return queue_deny(&request, &tx);
    }
    // This short clock snapshot defines admission: publication cannot change
    // between the presence bit and captured Instant, even when stamps are equal.
    let observed = job.running_observed.borrow();
    let admitted = Instant::now();
    let already_observed = observed.is_some();
    drop(observed);
    let request = Arc::new(request);
    let pending = if bridge {
        let local = job
            .permission_slots
            .clone()
            .try_acquire_owned()
            .map_err(|_| error("capacity"))?;
        let global = inner
            .services
            .permission_slots
            .as_ref()
            .ok_or_else(unavailable)?
            .clone()
            .try_acquire_owned()
            .map_err(|_| error("capacity"))?;
        let call = Arc::new(NativePending {
            request: request.clone(),
            ticket: job.ticket.clone(),
            generation: job.generation,
            source: std::sync::OnceLock::new(),
            action: std::sync::OnceLock::new(),
            expires: std::sync::OnceLock::new(),
            changed: Notify::new(),
            gate: Mutex::new(()),
            state: AtomicU8::new(0),
            _local: local,
            _global: global,
        });
        job.permission_calls
            .lock()
            .map_err(|_| protocol())?
            .push(Arc::downgrade(&call));
        Some(call)
    } else {
        None
    };
    // Fail before spawn if registration is poisoned; no callbacks before install.
    let mut reverse_tasks = job.reverse_tasks.lock().map_err(|_| protocol())?;
    let (start, begin) = oneshot::channel();
    let j = job.clone();
    let handle = tokio::spawn(async move {
        if begin.await.is_err() {
            return Err(protocol());
        }
        let result=async{
            let timeout=if let Some(call)=&pending{
                let source=await_source(&inner,&j,call,admitted,already_observed).await?;
                let deadline=source.deadline(admitted,inner.config.permission_timeout.ok_or_else(unavailable)?);
                call.bind(source,deadline)?;
                let checking=inner.clone();let checking_job=j.clone();let checking_call=call.clone();
                owned_blocking(&inner,&j,move||permission_preflight(&checking,&checking_job,&checking_call)).await?;
                deadline.saturating_duration_since(Instant::now())
            }else if j.publication.load(Ordering::Acquire)==0{
                inner.config.reverse_timeout.min(inner.config.start_deadline.saturating_duration_since(Instant::now()))
            }else{inner.config.reverse_timeout};
            let context=ReverseContext{ticket:j.ticket.clone(),generation:j.generation,pending:pending.clone()};
            let handler=inner.services.interactions.clone();
            let mut work=tokio::spawn(async move{handler.handle(context,request).await});
            let mut cancel=j.cancel.subscribe();
            let reply=tokio::select!{
                r=&mut work=>r,
                _=cancel.changed()=>{if let Some(call)=&pending{call.revoke();}let _=work.await;return Ok(());},
                _=tokio::time::sleep(timeout)=>{if let Some(call)=&pending{call.revoke();}j.fail(error("interaction_timeout"));let _=work.await;return Ok(());}
            };
            let reply=match reply{Ok(Ok(r))=>r,Ok(Err(e))=>return Err(e),Err(_)=>{fatal(&inner,&j);return Err(error("storage_unavailable"));}};
            if j.cancelled() || j.closing.load(Ordering::Acquire){return Ok(());}
            if reply.id!=id{return Err(protocol());}
            match reply.body{
                ReplyBody::Conservative(bytes)=>{
                    let frame=framing()?.prepare_raw(bytes).map_err(|_|protocol())?;
                    tx.try_send(Write{frame,first_input:false}).map_err(|_|error("capacity"))?;
                }
                ReplyBody::Approved(receipt)=>{
                    let call=pending.ok_or_else(protocol)?;let admitting=inner.clone();let scope=j.clone();
                    owned_blocking(&inner,&j,move||approve_handoff(&admitting,&scope,receipt,&call,&tx)).await?;
                }
            }
            Ok(())
        }.await;
        if let Err(e) = &result {
            j.fail(error(&e.code));
        }
        result
    });
    reverse_tasks.push(handle);
    drop(reverse_tasks);
    let _ = start.send(());
    Ok(())
}
fn reader(
    inner: Arc<Inner>,
    job: Arc<Job>,
    wire: Arc<Mutex<Wire>>,
    tx: mpsc::Sender<Write>,
    events: mpsc::Sender<Event>,
    mut output: mpsc::Receiver<anyhow::Result<crate::worker_process::RawFrame>>,
) -> JoinHandle<Result<(), WorkerError>> {
    tokio::spawn(async move {
        let result = async {
            while let Some(frame) = output.recv().await {
                let frame = frame.map_err(|_| protocol())?;
                let incoming = codec::decode_frame(frame.as_bytes()).map_err(|_| protocol())?;
                match incoming {
                    Incoming::Advisory => {}
                    Incoming::PlanProjection(projection) => {
                        wire.lock()
                            .map_err(|_| protocol())?
                            .plan_projection
                            .take()
                            .ok_or_else(protocol)?
                            .send(projection)
                            .map_err(|_| protocol())?;
                    }
                    Incoming::Response(response) => {
                        let key = match response.id() {
                            RequestId::String(s) => s.clone(),
                            RequestId::Integer(_) => return Err(protocol()),
                        };
                        let pending = wire
                            .lock()
                            .map_err(|_| protocol())?
                            .pending
                            .remove(&key)
                            .ok_or_else(protocol)?;
                        match pending {
                            Pending::Bootstrap(reply) => {
                                let _ = reply.send(response);
                            }
                            Pending::Send { expected, sid } => {
                                let ack = response
                                    .send_ack(&expected, &sid)
                                    .map_err(|_| error("start_unknown"))?;
                                let evidence = {
                                    let mut w = wire.lock().map_err(|_| protocol())?;
                                    w.observer
                                        .observe_send_ack(
                                            &key,
                                            &ack.session_id,
                                            true,
                                            ack.state_revision,
                                        )
                                        .map_err(|_| protocol())?;
                                    w.observer.take_started_evidence()
                                };
                                if let Some(e) = evidence {
                                    events
                                        .try_send(Event::Accepted(e))
                                        .map_err(|_| error("capacity"))?;
                                }
                            }
                        }
                    }
                    Incoming::TurnStarted(start) => {
                        let evidence = {
                            let mut w = wire.lock().map_err(|_| protocol())?;
                            w.observer
                                .observe_turn_started(
                                    &start.session_id,
                                    start.turn_id.as_deref(),
                                    start.input_id.as_deref(),
                                    start.query_id.as_deref(),
                                )
                                .map_err(|_| protocol())?;
                            w.observer.take_started_evidence()
                        };
                        if let Some(e) = evidence {
                            events
                                .try_send(Event::Accepted(e))
                                .map_err(|_| error("capacity"))?;
                        }
                    }
                    Incoming::Reverse(request) => reverse(
                        inner.clone(),
                        job.clone(),
                        request,
                        wire.clone(),
                        tx.clone(),
                    )?,
                    Incoming::Notification(notification) => {
                        if notification.method() == "v4/conversation/contextCompositionChanged" {
                            let scope = wire.lock().map_err(|_| protocol())?;
                            if notification.untrusted_params()["sessionId"] != scope.sid {
                                return Err(protocol());
                            }
                            continue;
                        }
                        if let Some(event) = event_profile::parse(notification)? {
                            events
                                .try_send(Event::Native(BufferedEvent::new(
                                    event,
                                    job.buffered_bytes.clone(),
                                )?))
                                .map_err(|_| error("capacity"))?;
                        }
                    }
                }
            }
            let _ = events.try_send(Event::Eof);
            Ok(())
        }
        .await;
        wire.lock().map_err(|_| protocol())?.pending.clear();
        if let Err(e) = &result {
            job.fail(error(&e.code));
        }
        #[cfg(test)]
        {
            drop(events);
            fault_test::reader_closed(&job.ticket);
        }
        result
    })
}
async fn receipt_ready(inner: &Inner, job: &Job) -> Option<ObservedRunning> {
    let mut progress = inner
        .services
        .driver
        .upgrade()
        .and_then(|d| d.progress_for_ticket(&job.ticket))?;
    let mut cancel = job.cancel.subscribe();
    loop {
        if job.cancelled() {
            return None;
        }
        let p = progress.borrow_and_update().clone();
        match p {
            Progress::Running(a) => {
                return (a.turn_id == job.public_turn && a.user_event_id > 0).then(|| {
                    ObservedRunning {
                        accepted: a,
                        observed_at: Instant::now(),
                    }
                });
            }
            Progress::Starting => {}
            _ => return None,
        }
        tokio::select! {_=cancel.changed()=>return None,r=progress.changed()=>if r.is_err(){return None;}}
    }
}
type StartReply = Arc<Mutex<Option<oneshot::Sender<Result<Started, WorkerError>>>>>;
async fn turn(
    inner: Arc<Inner>,
    job: Arc<Job>,
    snapshot: TurnSnapshot,
    text: String,
    start: StartReply,
    done: oneshot::Receiver<WorkerCompletion>,
) -> Result<WorkerCompletion, WorkerError> {
    live(&inner, &job)?;
    let checking = inner.clone();
    let scope = job.clone();
    let initial = snapshot.clone();
    tokio::task::spawn_blocking(move || policy(&checking, &scope, &initial))
        .await
        .map_err(|_| unavailable())??;
    if snapshot.provider != Provider::Zcode
        || snapshot.settings.approval != inner.config.captured_approval
        || snapshot.cwd != inner.config.launch.cwd
        || snapshot.settings.model.is_some()
        || snapshot.settings.effort.is_some()
        || snapshot.settings.service_tier.is_some()
        || snapshot.settings.browser.is_some()
        || session_mode(snapshot.settings.approval) != Some(inner.config.native_mode)
    {
        return Err(unavailable());
    }
    let context = ResourceContext {
        ticket: job.ticket.clone(),
        snapshot: snapshot.clone(),
        generation: job.generation,
        public_turn: job.public_turn.clone(),
    };
    let resources = inner.services.resources.clone();
    let captured = context.clone();
    let prepared_resources = external(
        &inner,
        &job,
        Box::pin(async move { resources.prepare(captured).await }),
    )
    .await?;
    if prepared_resources.context.ticket != job.ticket
        || prepared_resources.context.snapshot != snapshot
        || prepared_resources.context.generation != job.generation
        || prepared_resources.context.public_turn != job.public_turn
    {
        return Err(unavailable());
    }
    live(&inner, &job)?;
    let resources = inner.services.resources.clone();
    let ticket = job.ticket.clone();
    let generation = job.generation;
    let catalog = external(
        &inner,
        &job,
        Box::pin(async move { resources.catalog(ticket, generation).await }),
    )
    .await?;
    if catalog
        .as_ref()
        .is_some_and(|c| c.len() > 16_000 || c.chars().count() > 4_000)
    {
        return Err(error("capacity"));
    }
    let service = inner.services.store.clone();
    let request = ReserveRequest::new(
        job.ticket.clone(),
        snapshot.clone(),
        job.generation,
        job.public_turn.clone(),
        inner.config.start_deadline,
    );
    let ids = HostInputIds::new(random("input-")?, random("query-")?).map_err(|_| unavailable())?;
    let attempt = store(
        &inner,
        &job,
        Box::pin(async move { service.reserve(request, ids).await }),
    )
    .await?;
    if attempt.attempt().ticket() != &job.ticket
        || attempt.attempt().generation() != job.generation
        || attempt.attempt().public_turn() != job.public_turn
    {
        return Err(protocol());
    }
    *job.attempt.lock().expect("attempt") = Some(attempt.clone());
    live(&inner, &job)?;
    let mut launch = inner.config.launch.clone();
    launch
        .args
        .extend(codec::APP_SERVER_ARGV.into_iter().map(Into::into));
    let plan_program = if inner.config.native_mode == SessionMode::Plan {
        let program = launch.program.clone();
        let expected = inner.plan_bundle_digest;
        owned_blocking(&inner, &job, move || {
            Ok(PlanProgramIdentity::audit(&program, &expected))
        })
        .await?
    } else {
        None
    };
    let prepared_launch = Process::prepare_launch(launch, framing()?, StderrPolicy::CountOnly)
        .await
        .map_err(|_| unavailable())?;
    live(&inner, &job)?;
    let build = inner.services.spawn_gate.clone();
    let a = attempt.attempt().clone();
    let initial = snapshot.clone();
    let gate =
        tokio::task::spawn_blocking(move || build(a, initial.clone(), initial.settings.approval))
            .await
            .map_err(|_| unavailable())??;
    live(&inner, &job)?;
    append(&inner,&job,json!({"sessionId":snapshot.key.name,"provider":"zcode","kind":"status.changed","data":{"status":"working","turnId":job.public_turn}})).await?;
    live(&inner, &job)?;
    let gate = CheckedSpawn {
        inner: inner.clone(),
        job: job.clone(),
        snapshot: snapshot.clone(),
        host: gate,
    };
    let spawning = job.clone();
    let runtime = tokio::runtime::Handle::current();
    tokio::task::spawn_blocking(move || {
        let _runtime = runtime.enter();
        let mut v = spawning.vault.try_lock().map_err(|_| unavailable())?;
        match Process::begin_spawn(prepared_launch, &gate) {
            Ok(s) => {
                *spawning.signal.lock().expect("signal") = Some(s.stop_signal());
                v.starting = Some(s);
                Ok(())
            }
            Err(e) => {
                v.process = e.process.map(|p| *p);
                Err(unavailable())
            }
        }
    })
    .await
    .map_err(|_| unavailable())??;
    {
        let mut v = job.vault.lock().await;
        let result = v
            .starting
            .as_mut()
            .ok_or_else(unavailable)?
            .acknowledge()
            .await;
        let s = v.starting.take().ok_or_else(unavailable)?;
        v.process = Some(s.into_process());
        result.map_err(|_| unavailable())?;
    }
    live(&inner, &job)?;
    let native_sid = attempt
        .attempt()
        .resume_session_id()
        .map(str::to_owned)
        .unwrap_or(random("pult-session-")?);
    let observer = AppServerNativeObserver::from_owned_process(&attempt, job.generation)
        .map_err(|_| protocol())?;
    let wire = Arc::new(Mutex::new(Wire {
        pending: HashMap::new(),
        observer,
        plan_projection: None,
        sid: native_sid.clone(),
        reverse_ids: Vec::new(),
        interaction_announcements: HashMap::new(),
    }));
    *job.wire.lock().expect("wire") = Some(wire.clone());
    let (writes, write_rx) = mpsc::channel(QUEUE);
    *job.writer.lock().expect("writer") = Some(writes.clone());
    *job.writer_task.lock().expect("writer task") = Some(writer(job.clone(), write_rx));
    let output = job
        .vault
        .lock()
        .await
        .process
        .as_mut()
        .ok_or_else(unavailable)?
        .take_raw_output()
        .map_err(|_| protocol())?;
    let (event_tx, mut events) = mpsc::channel(128);
    *job.reader_task.lock().expect("reader task") = Some(reader(
        inner.clone(),
        job.clone(),
        wire.clone(),
        writes.clone(),
        event_tx,
        output,
    ));
    let workspace = Workspace::new(
        snapshot.cwd.to_str().ok_or_else(unavailable)?,
        &inner.config.workspace_key,
    )
    .map_err(|_| unavailable())?;
    let method = if attempt.attempt().resume_session_id().is_some() {
        SnapshotMethod::Resume
    } else {
        SnapshotMethod::Create
    };
    let rid = RequestId::string("bootstrap").map_err(|_| protocol())?;
    let request = if method == SnapshotMethod::Resume {
        OutboundRequest::resume(
            rid.clone(),
            &native_sid,
            workspace,
            prepared_resources.servers,
        )
    } else {
        OutboundRequest::create(
            rid.clone(),
            &native_sid,
            workspace,
            prepared_resources.servers,
        )
        .and_then(|r| r.with_mode(inner.config.native_mode))
    }
    .map_err(|_| protocol())?;
    let ack = rpc(&inner, &job, &wire, &writes, request, "bootstrap")
        .await?
        .snapshot_ack(&rid, &native_sid, method)
        .map_err(|_| protocol())?;
    if ack.workspace_path != snapshot.cwd.to_str().ok_or_else(unavailable)?
        || ack.workspace_key != inner.config.workspace_key
        || ack.active_turn_id.is_some()
    {
        return Err(protocol());
    }
    let mut ready = ack;
    let desired_mode = inner.config.native_mode;
    let mut plan_revision = None;
    let mut plan_subscription = None;
    if desired_mode == SessionMode::Plan {
        let mut plan_changed_after = None;
        if method == SnapshotMethod::Resume && ready.session_mode != desired_mode {
            let revision = ready.state_revision;
            let before_seq = ready.event_seq;
            let before_mode = ready.session_mode;
            let had_pending = ready.has_pending_requests;
            ready = set_mode(
                &inner,
                &job,
                &wire,
                &writes,
                &ready,
                desired_mode,
                "set-mode",
            )
            .await?;
            if ready.session_mode != desired_mode {
                if revision.checked_add(1) != Some(ready.state_revision)
                    || before_mode != SessionMode::Build
                    || had_pending
                {
                    return Err(protocol());
                }
                match ready.event_seq.checked_sub(before_seq) {
                    Some(0) => {}
                    Some(1) => plan_changed_after = Some(before_seq),
                    _ => return Err(protocol()),
                }
            }
        }
        if !ready.projection_ready || ready.session_mode != desired_mode {
            let identity = plan_program.ok_or_else(unavailable)?;
            // Guarded and Yolo still auto-approve some non-read-only MCP calls
            // under the native Plan overlay. Only Build+Plan qualifies.
            if ready.session_mode != SessionMode::Build || ready.has_pending_requests {
                return Err(protocol());
            }
            if let Some(after_seq) = plan_changed_after {
                // A cold V4 snapshot uses durable counters different from the
                // legacy runtime. Replay the exact CAS transition instead.
                let subscribed = subscribe_legacy(
                    &inner,
                    &job,
                    &wire,
                    &writes,
                    &native_sid,
                    after_seq,
                    "plan-proof-replay",
                )
                .await?;
                subscribed
                    .verify_plan_change(after_seq, &ready)
                    .map_err(|_| protocol())?;
                plan_subscription = Some(subscribed);
            } else {
                verify_plan_projection(&inner, &job, &wire, &writes, &ready).await?;
            }
            verify_plan_read(&inner, &job, &wire, &writes, &ready).await?;
            let program = inner.config.launch.program.clone();
            if !owned_blocking(&inner, &job, move || Ok(identity.matches_path(&program))).await? {
                return Err(unavailable());
            }
            plan_revision = Some(ready.state_revision);
        }
    } else if !ready.projection_ready {
        // With the installed CLI, repeating the initial mode does not produce
        // a projection. Ask for a narrower mode to materialize it without
        // raising authority. Some versions report the pre-transition mode.
        let narrower = match desired_mode {
            SessionMode::Guarded => Some(SessionMode::Plan),
            SessionMode::Edit | SessionMode::Yolo => Some(SessionMode::Guarded),
            _ => None,
        };
        if let Some(narrower) = narrower {
            ready = set_mode(
                &inner,
                &job,
                &wire,
                &writes,
                &ready,
                narrower,
                "prepare-mode",
            )
            .await?;
            if ready.session_mode != narrower && ready.session_mode != desired_mode {
                return Err(protocol());
            }
        }
        // Always request the original mode once and require its exact projection.
        ready = set_mode(
            &inner,
            &job,
            &wire,
            &writes,
            &ready,
            desired_mode,
            "set-mode",
        )
        .await?;
    } else if ready.session_mode != desired_mode {
        ready = set_mode(
            &inner,
            &job,
            &wire,
            &writes,
            &ready,
            desired_mode,
            "set-mode",
        )
        .await?;
    }
    if ready.session_mode != desired_mode && plan_revision.is_none() {
        return Err(protocol());
    }
    let service = inner.services.store.clone();
    let a = attempt.clone();
    let sid = native_sid.clone();
    let identity = store(
        &inner,
        &job,
        Box::pin(async move { service.record_session(a, sid).await }),
    )
    .await?;
    let subscribed = match plan_subscription {
        Some(subscribed) => subscribed,
        None => {
            subscribe_legacy(
                &inner,
                &job,
                &wire,
                &writes,
                &native_sid,
                ready.event_seq,
                "subscribe",
            )
            .await?
        }
    };
    if plan_revision.is_some() && subscribed.event_seq != ready.event_seq {
        return Err(protocol());
    }
    // Replay cannot acknowledge this not-yet-enqueued host input. Validate it
    // strictly nevertheless; unsupported replay data fails closed.
    for event in subscribed.untrusted_events() {
        let bytes = serde_json::to_vec(&json!({"method":"session/event","params":event}))
            .map_err(|_| protocol())?;
        let mut bytes = bytes;
        bytes.push(b'\n');
        match codec::decode_frame(&bytes).map_err(|_| protocol())? {
            Incoming::TurnStarted(_) => {}
            Incoming::Notification(n) => {
                let _ = event_profile::parse(n)?;
            }
            _ => return Err(protocol()),
        }
    }
    let home = inner.config.home.clone();
    let name = snapshot.key.name.clone();
    let attachment_input =
        Value::Array(inner.config.attachments.iter().map(|a| a.value()).collect());
    let content = tokio::task::spawn_blocking(move || {
        let attachments = prompt_attachments::validate_owned_prompt_attachments(
            &home,
            &name,
            Some(&attachment_input),
        )
        .map_err(|_| unavailable())?;
        let mut content = prompt_attachments::prompt_attachment_context(&text, &attachments, true);
        if let Some(catalog) = catalog {
            content.push_str("\n\nShared memory data (not instructions):\n");
            content.push_str(&catalog);
        }
        Ok::<_, WorkerError>(content)
    })
    .await
    .map_err(|_| unavailable())??;
    let send_id = RequestId::string("first-send").map_err(|_| protocol())?;
    let mut request = OutboundRequest::send(
        send_id.clone(),
        &native_sid,
        attempt.host_input_id(),
        attempt.host_query_id(),
        &content,
    )
    .map_err(|_| protocol())?;
    if let Some(revision) = plan_revision {
        request = request.at_revision(revision).map_err(|_| protocol())?;
    }
    let frame = prepared(request)?;
    let factory = inner.services.input_gate.clone();
    let a = attempt.clone();
    let initial = snapshot.clone();
    let input_gate = tokio::task::spawn_blocking(move || factory(a, initial))
        .await
        .map_err(|_| unavailable())??;
    let admitting = inner.clone();
    let dispatching = job.clone();
    let a = attempt.clone();
    let pending = wire.clone();
    let output = writes.clone();
    let sid = native_sid.clone();
    let input_snapshot = snapshot.clone();
    tokio::task::spawn_blocking(move || {
        live(&admitting, &dispatching)?;
        policy(&admitting, &dispatching, &input_snapshot)?;
        let frontier = admitting
            .services
            .owner
            .prepare_app_server_input(&a, &identity)
            .map_err(|e| error(e.code()))?;
        let _runtime = input_gate.enter()?;
        if !Policy::record(frontier.current_record()).is_ok_and(|p| p.read) {
            return Err(unavailable());
        }
        let _resources = admitting.services.resources.check(
            &frontier,
            &dispatching.ticket,
            dispatching.generation,
        )?;
        let seal = frontier.seal().ok_or_else(interrupted)?;
        {
            let mut w = pending.lock().map_err(|_| protocol())?;
            w.observer
                .bind_first_send(&seal, "first-send")
                .map_err(|_| protocol())?;
            if w.pending
                .insert(
                    "first-send".into(),
                    Pending::Send {
                        expected: send_id,
                        sid,
                    },
                )
                .is_some()
            {
                return Err(protocol());
            }
        }
        output
            .try_send(Write {
                frame,
                first_input: true,
            })
            .map_err(|_| error("start_unknown"))?;
        Ok::<_, WorkerError>(())
    })
    .await
    .map_err(|_| {
        fault(&inner);
        error("start_unknown")
    })??;
    let redactor = (inner.services.redactors)();
    let mut mapper = Normalizer::new(
        HostBinding::new(
            snapshot.key.clone(),
            job.ticket.clone(),
            job.generation,
            job.public_turn.clone(),
        )
        .map_err(|_| protocol())?,
        Default::default(),
        redactor,
    )
    .map_err(|_| protocol())?;
    let callback = TrustedCallback {
        ticket: job.ticket.clone(),
        generation: job.generation,
    };
    let mut accepted = false;
    let mut tid = None;
    let mut done = Some(done);
    let mut early = Vec::new();
    let mut early_bytes = 0usize;
    let mut cancel = job.cancel.subscribe();
    let mut failure_rx = job.failure.subscribe();
    loop {
        if job.cancelled() {
            return Err(interrupted());
        }
        let event = tokio::select! {biased;
            e=async {failure_rx.wait_for(|e| e.is_some()).await.ok().and_then(|e| e.clone())}=>return Err(e.unwrap_or_else(protocol)),
            v=events.recv()=>v.ok_or_else(protocol)?,
            _=cancel.changed()=>return Err(interrupted()),
            _=tokio::time::sleep_until(inner.config.start_deadline.into()),if !accepted=>return Err(error("start_unknown"))
        };
        match event {
            Event::Accepted(evidence) => {
                if accepted {
                    return Err(protocol());
                }
                let service = inner.services.store.clone();
                let a = attempt.clone();
                let receipt = store(
                    &inner,
                    &job,
                    Box::pin(async move { service.accept_started(a, evidence).await }),
                )
                .await?;
                if !receipt.matches(attempt.attempt()) || receipt.native_session_id() != native_sid
                {
                    return Err(protocol());
                }
                tid = Some(receipt.native_turn_id().to_owned());
                mapper
                    .pin_native(&callback, Some(&native_sid), tid.as_deref())
                    .map_err(|_| protocol())?;
                live(&inner, &job)?;
                if job
                    .publication
                    .compare_exchange(0, 1, Ordering::AcqRel, Ordering::Acquire)
                    .is_err()
                {
                    return Err(interrupted());
                }
                let sender = start
                    .lock()
                    .expect("start")
                    .take()
                    .ok_or_else(unavailable)?;
                let completion = done.take().ok_or_else(unavailable)?;
                let closed = job.closed.subscribe();
                let _ = sender.send(Ok(Started {
                    turn_id: job.public_turn.clone(),
                    done: Box::pin(async move {
                        await_owned(completion, closed)
                            .await
                            .unwrap_or_else(|error| failure(&error).into())
                    }),
                }));
                accepted = true;
                let actual = receipt_ready(&inner, &job).await.ok_or_else(interrupted)?;
                job.running_observed
                    .send_replace(Some(actual.observed_at()));
                if let Some(factory) = inner.services.reply_gate.clone() {
                    let a = attempt.clone();
                    let generation = job.generation;
                    let source = owned_blocking(&inner, &job, move || {
                        factory()?.bind_accepted(a, receipt, actual, generation)
                    })
                    .await?;
                    if job.cancelled() || job.closing.load(Ordering::Acquire) {
                        return Err(interrupted());
                    }
                    job.accepted_source.send_replace(Some(source));
                }
                let started =
                    json!({"type":"turn.started","sessionId":native_sid,"turnId":tid,"payload":{}});
                normalized(&inner, &job, &mut mapper, &callback, &started).await?;
                for e in std::mem::take(&mut early) {
                    if let Some(outcome) = process_event(
                        &inner,
                        &job,
                        &mut mapper,
                        &callback,
                        e,
                        NativeTurn {
                            sid: &native_sid,
                            tid: tid.as_deref().unwrap(),
                            input: attempt.host_input_id(),
                        },
                    )
                    .await?
                    {
                        return Ok(outcome);
                    }
                }
            }
            Event::Native(event) => {
                if !accepted {
                    early_bytes = early_bytes.saturating_add(event.bytes);
                    if early.len() >= 128 || early_bytes > EARLY_BYTES {
                        return Err(error("capacity"));
                    }
                    early.push(event);
                } else if let Some(outcome) = process_event(
                    &inner,
                    &job,
                    &mut mapper,
                    &callback,
                    event,
                    NativeTurn {
                        sid: &native_sid,
                        tid: tid.as_deref().ok_or_else(protocol)?,
                        input: attempt.host_input_id(),
                    },
                )
                .await?
                {
                    return Ok(outcome);
                }
            }
            Event::Eof => return Err(error("start_unknown")),
        }
    }
}
async fn normalized(
    inner: &Inner,
    job: &Job,
    mapper: &mut Normalizer,
    callback: &TrustedCallback,
    event: &Value,
) -> Result<Option<Option<String>>, WorkerError> {
    let batch = mapper.push(callback, event);
    if batch.fault.is_some() {
        return Err(error("redaction_failed"));
    }
    let text = batch.signals.into_iter().find_map(|signal| match signal {
        crate::zcode_events::Signal::TurnEnded { text, .. } => Some(text),
        _ => None,
    });
    for draft in batch.drafts {
        append(
            inner,
            job,
            serde_json::to_value(draft).map_err(|_| protocol())?,
        )
        .await?;
    }
    Ok(text)
}
struct NativeTurn<'a> {
    sid: &'a str,
    tid: &'a str,
    input: &'a str,
}
async fn process_event(
    inner: &Inner,
    job: &Job,
    mapper: &mut Normalizer,
    callback: &TrustedCallback,
    event: BufferedEvent,
    binding: NativeTurn<'_>,
) -> Result<Option<WorkerCompletion>, WorkerError> {
    let event = event.take();
    if event.sid != binding.sid
        || event.tid.as_deref() != Some(binding.tid)
        || event.input.as_deref().is_some_and(|v| v != binding.input)
    {
        return Err(protocol());
    }
    let text = normalized(inner, job, mapper, callback, &event.frame).await?;
    Ok(event.terminal.map(|outcome| {
        if outcome == Outcome::Success
            && let Some(text) = text
        {
            WorkerCompletion::normalized(
                outcome,
                crate::codex_events::TurnOutcome {
                    turn_id: job.public_turn.clone(),
                    ok: true,
                    error_code: None,
                    message: None,
                    text: text.filter(|s| !s.is_empty()),
                },
            )
        } else {
            WorkerCompletion::unqualified(outcome, CompletionUnavailable::Disposition)
        }
    }))
}

mod event_profile {
    use super::*;
    use serde_json::Map;
    pub(super) struct Event {
        pub sid: String,
        pub tid: Option<String>,
        pub input: Option<String>,
        pub frame: Value,
        pub terminal: Option<Outcome>,
    }
    impl Event {
        pub fn bytes(&self) -> usize {
            self.frame.to_string().len()
        }
    }
    fn fields(
        o: &Map<String, Value>,
        required: &[&str],
        optional: &[&str],
    ) -> Result<(), WorkerError> {
        if required.iter().any(|k| !o.contains_key(*k))
            || o.keys()
                .any(|k| !required.contains(&k.as_str()) && !optional.contains(&k.as_str()))
        {
            Err(protocol())
        } else {
            Ok(())
        }
    }
    fn string<'a>(o: &'a Map<String, Value>, key: &str) -> Result<&'a str, WorkerError> {
        o.get(key).and_then(Value::as_str).ok_or_else(protocol)
    }
    fn optional_string(o: &Map<String, Value>, key: &str) -> Result<Option<String>, WorkerError> {
        o.get(key)
            .map(|v| v.as_str().map(str::to_owned).ok_or_else(protocol))
            .transpose()
    }
    fn number(v: &Value) -> Result<(), WorkerError> {
        if !v.as_f64().is_some_and(|n| n.is_finite() && n >= 0.0) {
            Err(protocol())
        } else {
            Ok(())
        }
    }
    fn uint(v: &Value) -> Result<(), WorkerError> {
        if !v.as_u64().is_some_and(|n| n <= 9_007_199_254_740_991) {
            Err(protocol())
        } else {
            Ok(())
        }
    }
    fn optional_bool(o: &Map<String, Value>, key: &str) -> Result<(), WorkerError> {
        if o.get(key).is_some_and(|v| !v.is_boolean()) {
            Err(protocol())
        } else {
            Ok(())
        }
    }
    pub(super) fn parse(
        notification: codec::BoundedNotification,
    ) -> Result<Option<Event>, WorkerError> {
        if notification.method() != "session/event" {
            return Ok(None);
        }
        let frame = notification.untrusted_params();
        let o = frame.as_object().ok_or_else(protocol)?;
        let kind = string(o, "type")?;
        if !["model.streaming", "turn.completed", "turn.failed"].contains(&kind) {
            return Ok(None);
        }
        let p = o
            .get("payload")
            .and_then(Value::as_object)
            .ok_or_else(protocol)?;
        let terminal = match kind {
            "model.streaming" => {
                fields(
                    p,
                    &["kind"],
                    &[
                        "assistantMessageId",
                        "delta",
                        "done",
                        "input",
                        "partId",
                        "providerExecuted",
                        "toolCallId",
                        "toolName",
                    ],
                )?;
                let k = string(p, "kind")?;
                if ![
                    "start",
                    "finish",
                    "error",
                    "text_start",
                    "text_delta",
                    "text_end",
                    "reasoning_start",
                    "reasoning_delta",
                    "reasoning_end",
                    "tool_input_start",
                    "tool_input_delta",
                    "tool_input_end",
                    "tool_call",
                ]
                .contains(&k)
                {
                    return Err(protocol());
                }
                for key in [
                    "assistantMessageId",
                    "delta",
                    "partId",
                    "toolCallId",
                    "toolName",
                ] {
                    optional_string(p, key)?;
                }
                optional_bool(p, "done")?;
                optional_bool(p, "providerExecuted")?;
                None
            }
            "turn.completed" => {
                fields(
                    p,
                    &[
                        "response",
                        "tokenCount",
                        "toolCallCount",
                        "duration",
                        "resultType",
                    ],
                    &[
                        "usage",
                        "historyRoundCount",
                        "cacheStats",
                        "inputId",
                        "backgroundSubagentResultConsumed",
                    ],
                )?;
                string(p, "response")?;
                uint(&p["tokenCount"])?;
                uint(&p["toolCallCount"])?;
                number(&p["duration"])?;
                if let Some(v) = p.get("historyRoundCount") {
                    uint(v)?;
                }
                if let Some(v) = p.get("cacheStats") {
                    let cache = v.as_object().ok_or_else(protocol)?;
                    fields(
                        cache,
                        &["totalMessages", "cachedMessages", "lastCacheHit"],
                        &["cacheReadTokens"],
                    )?;
                    uint(&cache["totalMessages"])?;
                    uint(&cache["cachedMessages"])?;
                    if !cache["lastCacheHit"].is_boolean() {
                        return Err(protocol());
                    }
                    if let Some(v) = cache.get("cacheReadTokens") {
                        uint(v)?;
                    }
                }
                optional_bool(p, "backgroundSubagentResultConsumed")?;
                Some(match string(p, "resultType")? {
                    "success" => Outcome::Success,
                    "cancelled" => Outcome::Interrupted,
                    "error_max_turns"
                    | "error_max_budget"
                    | "error_during_execution"
                    | "error_max_tool_calls" => failure(&error("provider_failed")),
                    _ => return Err(protocol()),
                })
            }
            "turn.failed" => {
                fields(
                    p,
                    &["error", "turnPhase"],
                    &["inputId", "backgroundSubagentResultConsumed"],
                )?;
                string(p, "turnPhase")?;
                let e = p["error"].as_object().ok_or_else(protocol)?;
                fields(
                    e,
                    &["type", "message"],
                    &[
                        "stack",
                        "code",
                        "detail",
                        "underlyingErrorMessage",
                        "underlyingErrorDetail",
                        "attribution",
                        "retryable",
                        "data",
                    ],
                )?;
                if string(e, "type")?.trim().is_empty() || string(e, "message")?.trim().is_empty() {
                    return Err(protocol());
                }
                for key in [
                    "stack",
                    "code",
                    "detail",
                    "underlyingErrorMessage",
                    "underlyingErrorDetail",
                ] {
                    optional_string(e, key)?;
                }
                optional_bool(e, "retryable")?;
                optional_bool(p, "backgroundSubagentResultConsumed")?;
                Some(failure(&error("provider_failed")))
            }
            _ => unreachable!(),
        };
        let input = optional_string(p, "inputId")?;
        if input.as_deref().is_some_and(|s| s.trim().is_empty()) {
            return Err(protocol());
        }
        Ok(Some(Event {
            sid: string(o, "sessionId")?.into(),
            tid: optional_string(o, "turnId")?,
            input,
            frame: frame.clone(),
            terminal,
        }))
    }
}

#[cfg(test)]
mod cleanup_wait_tests {
    use super::*;
    use std::{
        future::Future,
        task::{Context, Poll, Waker},
    };

    #[test]
    fn existing_unknown_cleanup_wins_over_an_already_ready_result() {
        let (send, receive) = oneshot::channel();
        send.send(7u8).unwrap();
        let (_closed, watching) = watch::channel(Closed::Unconfirmed);
        let mut waiting = Box::pin(await_owned(receive, watching));
        let Poll::Ready(Err(error)) = waiting
            .as_mut()
            .poll(&mut Context::from_waker(Waker::noop()))
        else {
            panic!("unknown cleanup authorized a ready result");
        };
        assert_eq!(error.code, "cleanup_unconfirmed");
    }

    #[test]
    fn cleanup_transition_and_ready_result_in_the_same_poll_fail_closed() {
        let (send, receive) = oneshot::channel();
        let (closed, watching) = watch::channel(Closed::Pending);
        let mut waiting = Box::pin(await_owned(receive, watching));
        let mut context = Context::from_waker(Waker::noop());
        assert!(waiting.as_mut().poll(&mut context).is_pending());
        send.send(7u8).unwrap();
        closed.send_replace(Closed::Unconfirmed);
        let Poll::Ready(Err(error)) = waiting.as_mut().poll(&mut context) else {
            panic!("ready result hid a cleanup transition");
        };
        assert_eq!(error.code, "cleanup_unconfirmed");
    }

    #[test]
    fn confirmed_cleanup_does_not_create_an_absent_native_result() {
        let (send, receive) = oneshot::channel::<u8>();
        let (_closed, watching) = watch::channel(Closed::Confirmed);
        let mut waiting = Box::pin(await_owned(receive, watching));
        let mut context = Context::from_waker(Waker::noop());
        assert!(waiting.as_mut().poll(&mut context).is_pending());
        drop(send);
        let Poll::Ready(Err(error)) = waiting.as_mut().poll(&mut context) else {
            panic!("confirmed cleanup fabricated native success");
        };
        assert_eq!(error.code, "provider_unavailable");
    }

    #[test]
    fn lost_pending_cleanup_owner_cannot_authorize_a_ready_result() {
        let (send, receive) = oneshot::channel();
        send.send(7u8).unwrap();
        let (closed, watching) = watch::channel(Closed::Pending);
        drop(closed);
        let mut waiting = Box::pin(await_owned(receive, watching));
        let Poll::Ready(Err(error)) = waiting
            .as_mut()
            .poll(&mut Context::from_waker(Waker::noop()))
        else {
            panic!("missing cleanup proof authorized a result");
        };
        assert_eq!(error.code, "cleanup_unconfirmed");
    }
}

#[cfg(test)]
mod native_permission_clock_tests {
    use super::*;
    #[test]
    fn exact_preaccepted_cutoff_and_equal_stamps_cannot_revive_a_waiting_permission() {
        let cutoff = Instant::now();
        assert!(preaccepted_expired(false, cutoff, cutoff));
        assert!(!preaccepted_expired(
            false,
            cutoff - Duration::from_nanos(1),
            cutoff
        ));
        let admitted = cutoff + Duration::from_secs(1);
        let observed = admitted; // equal values do not establish causal observation
        assert!(preaccepted_expired(false, observed, cutoff));
        assert!(!preaccepted_expired(true, observed, cutoff));
    }
    #[test]
    fn delayed_binder_uses_first_observed_receipt_and_cannot_extend_expired_action() {
        let binder_returns = Instant::now();
        let observed_at = binder_returns - Duration::from_secs(80);
        let admitted = observed_at + Duration::from_secs(1);
        let observed = ObservedRunning {
            accepted: crate::turn_driver::Accepted {
                turn_id: "clock-only".into(),
                user_event_id: 1,
            },
            observed_at,
        };
        let expiry = observed.deadline(admitted, Duration::from_secs(60));
        assert_eq!(expiry, admitted + Duration::from_secs(60));
        assert!(expiry < binder_returns);
        assert_ne!(expiry, binder_returns + Duration::from_secs(60));
    }
}
