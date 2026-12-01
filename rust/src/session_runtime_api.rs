//! Owner-only, explicitly partial session execution API. Existing metadata uses
//! RawValue replies; receipts and native IO stay owned when an RPC disappears.
use crate::turn_snapshot::SessionKey;
use crate::{State, host_policy::ClientKind, permission_broker, runtime_state, session_model};
use serde_json::{
    Value, json,
    value::{RawValue, to_raw_value},
};
use std::collections::HashMap;
use std::sync::{
    Arc, Mutex, Weak,
    atomic::{AtomicBool, Ordering},
};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

pub(crate) const METHODS: [&str; 18] = [
    "agent.commands",
    "agent.configure",
    "agent.preflight",
    "agent.export",
    "agent.start",
    "agent.list",
    "agent.prompt",
    "agent.question.answer",
    "agent.retry",
    "agent.stop",
    "agent.recovery.get",
    "agent.recovery.confirm",
    "agent.queue.send",
    "agent.queue.resume",
    "agent.queue.remove",
    "agent.queue.move",
    "perm.list",
    "perm.resolve",
];
// Root preflight covers lookup/bootstrap before Runtime's owned reservation.
// Stop replaces the slot and seals an earlier prompt before any async work.
pub(crate) struct Gate {
    entries: Mutex<HashMap<String, Arc<Token>>>,
    slots: Arc<Semaphore>,
    pub(crate) queue: Arc<crate::session_queue::Queue>,
    pub(crate) drafts: Arc<crate::drafts::Gate>,
    pub(crate) folder_access: Mutex<()>,
    pub(crate) catalog: crate::session_catalog::Catalog,
    advanced: Mutex<Vec<(String, Weak<tokio::sync::watch::Sender<bool>>)>>,
}
const MAX_COMMANDS: usize = 128;
impl Default for Gate {
    fn default() -> Self {
        Self {
            entries: Mutex::new(HashMap::new()),
            slots: Arc::new(Semaphore::new(MAX_COMMANDS)),
            queue: Arc::default(),
            drafts: Arc::default(),
            folder_access: Mutex::new(()),
            catalog: Default::default(),
            advanced: Mutex::new(Vec::new()),
        }
    }
}
struct Admission {
    _slot: OwnedSemaphorePermit,
    command: Option<CommandGuard>,
    revoked: Arc<tokio::sync::watch::Sender<bool>>,
}
struct Token {
    cancelled: AtomicBool,
    stopping: bool,
}
pub(crate) struct CommandGuard {
    name: String,
    token: Arc<Token>,
    gate: Weak<Gate>,
}
impl Gate {
    fn admit(self: &Arc<Self>, method: &str, params: &Value) -> Result<Admission> {
        let slot = self
            .slots
            .clone()
            .try_acquire_owned()
            .map_err(|_| error("capacity", "session command capacity reached"))?;
        let command = match method {
            "agent.prompt" => {
                fields(
                    params,
                    &["name", "text", "attachments", "queue", "interrupt", "steer"],
                )?;
                modes(params)?;
                params["text"].as_str().ok_or_else(invalid)?;
                if params["queue"] == true || params["steer"] == true {
                    None
                } else {
                    Some(self.reserve(&name(params)?, params["interrupt"] == true)?)
                }
            }
            "agent.recovery.confirm" => {
                crate::session_recovery_api::fields(
                    params,
                    &["name", "recoveryId", "acknowledgePossibleExecution"],
                )?;
                if params["acknowledgePossibleExecution"] != true
                    || !params["recoveryId"].is_string()
                {
                    return Err(invalid());
                }
                Some(self.reserve(&name(params)?, false)?)
            }
            "agent.retry" => {
                fields(params, &["name"])?;
                Some(self.reserve(&name(params)?, false)?)
            }
            "agent.question.answer" => Some(self.reserve(&name(params)?, false)?),
            "agent.stop" => {
                fields(params, &["name", "turnId"])?;
                let name = name(params)?;
                match params.get("turnId") {
                    Some(turn_id) => {
                        turn_id.as_str().ok_or_else(invalid)?;
                        None
                    }
                    None => Some(self.reserve(&name, true)?),
                }
            }
            _ => None,
        };
        let revoked = Arc::new(tokio::sync::watch::channel(false).0);
        if method == "agent.stop" && params.get("turnId").is_none()
            || method == "agent.prompt" && params["interrupt"] == true
        {
            let mut advanced = self.advanced.lock().map_err(|_| storage())?;
            advanced.retain(|(_, token)| token.strong_count() > 0);
            for (session, token) in advanced.iter() {
                if Some(session.as_str()) == params["name"].as_str()
                    && let Some(token) = token.upgrade()
                {
                    token.send_replace(true);
                }
            }
        }
        if matches!(
            method,
            "agent.prompt" | "agent.queue.send" | "agent.question.answer"
        ) {
            let mut advanced = self.advanced.lock().map_err(|_| storage())?;
            advanced.retain(|(_, token)| token.strong_count() > 0);
            advanced.push((name(params)?, Arc::downgrade(&revoked)));
        }
        Ok(Admission {
            _slot: slot,
            command,
            revoked,
        })
    }
    pub(crate) fn register_advanced(
        &self,
        name: &str,
        token: &Arc<tokio::sync::watch::Sender<bool>>,
    ) {
        let mut entries = self.advanced.lock().expect("command admission");
        entries.retain(|(_, v)| v.strong_count() > 0);
        entries.push((name.into(), Arc::downgrade(token)));
    }
    fn submit_advanced(
        &self,
        token: &tokio::sync::watch::Sender<bool>,
        runtime: &crate::provider_runtime::Runtime,
        key: SessionKey,
        input: crate::turn_driver::Input,
    ) -> Result<
        crate::turn_driver::Task<
            std::result::Result<crate::turn_driver::Handle, crate::provider_runtime::Error>,
        >,
    > {
        let _admission = self.advanced.lock().map_err(|_| storage())?;
        if *token.borrow()
            || self
                .entries
                .lock()
                .map_err(|_| storage())?
                .get(&key.name)
                .is_some_and(|v| v.stopping)
        {
            return Err(error("cancelled", "queued command was stopped"));
        }
        Ok(if input.metadata.queue_item_id.is_some() {
            runtime.execute_queued(key, input)
        } else {
            runtime.execute(key, input)
        })
    }
    pub(crate) fn pending(&self, name: &str) -> bool {
        self.entries
            .lock()
            .is_ok_and(|entries| entries.contains_key(name))
    }
    pub(crate) fn reserve(self: &Arc<Self>, name: &str, stopping: bool) -> Result<CommandGuard> {
        let mut entries = self.entries.lock().map_err(|_| storage())?;
        if let Some(previous) = entries.get(name) {
            if !stopping || previous.stopping {
                return Err(error("busy", "a session command is already pending"));
            }
            previous.cancelled.store(true, Ordering::Release);
        } else if entries.len() >= 128 {
            return Err(error("capacity", "session command capacity reached"));
        }
        let token = Arc::new(Token {
            cancelled: AtomicBool::new(false),
            stopping,
        });
        entries.insert(name.into(), token.clone());
        Ok(CommandGuard {
            name: name.into(),
            token,
            gate: Arc::downgrade(self),
        })
    }
}
impl CommandGuard {
    pub(crate) fn check(&self) -> Result<()> {
        if self.token.cancelled.load(Ordering::Acquire) {
            Err(error("cancelled", "session command was stopped"))
        } else {
            Ok(())
        }
    }
    fn submit(
        &self,
        runtime: &crate::provider_runtime::Runtime,
        key: SessionKey,
        input: crate::turn_driver::Input,
    ) -> Result<
        crate::turn_driver::Task<
            std::result::Result<crate::turn_driver::Handle, crate::provider_runtime::Error>,
        >,
    > {
        let gate = self.gate.upgrade().ok_or_else(storage)?;
        let entries = gate.entries.lock().map_err(|_| storage())?;
        if !entries
            .get(&self.name)
            .is_some_and(|token| Arc::ptr_eq(token, &self.token))
        {
            return Err(error("cancelled", "session command was stopped"));
        }
        self.check()?;
        // execute reserves synchronously; stop cannot miss the handoff.
        if input.metadata.question_id.is_some() {
            let crate::provider_runtime::Runtime::Codex(runtime) = runtime else {
                return Err(invalid());
            };
            let pending = runtime.execute_answer(key, input);
            return Ok(Box::pin(async {
                pending.await.map_err(crate::provider_runtime::Error::Codex)
            }));
        }
        Ok(runtime.execute(key, input))
    }
    /// The outer authenticated owner dispatcher and explicit acknowledgement
    /// are checked before this handoff. Token validation and Runtime's memory
    /// reservation share this short lock, so a later stop cannot miss it.
    pub(crate) fn submit_recovery(
        &self,
        runtime: &crate::zcode_runtime::ZcodeRuntime,
        key: SessionKey,
        id: String,
    ) -> Result<
        crate::turn_driver::Task<
            std::result::Result<
                crate::zcode_runtime::RecoveryResult,
                crate::zcode_runtime::RuntimeError,
            >,
        >,
    > {
        let gate = self.gate.upgrade().ok_or_else(storage)?;
        let entries = gate.entries.lock().map_err(|_| storage())?;
        if self.name != key.name
            || !entries
                .get(&self.name)
                .is_some_and(|token| Arc::ptr_eq(token, &self.token))
        {
            return Err(error("cancelled", "recovery command was stopped"));
        }
        self.check()?;
        let action = crate::zcode_runtime::OwnerRecoveryAction::from_authenticated_owner(key, id)
            .map_err(|e| error(e.code(), "invalid recovery selector"))?;
        Ok(runtime.confirm_missing_for_next_turn(action))
    }
}
impl Drop for CommandGuard {
    fn drop(&mut self) {
        if let Some(gate) = self.gate.upgrade()
            && let Ok(mut entries) = gate.entries.lock()
            && entries
                .get(&self.name)
                .is_some_and(|token| Arc::ptr_eq(token, &self.token))
        {
            entries.remove(&self.name);
        }
    }
}

#[derive(Debug)]
pub(crate) struct Error {
    pub code: &'static str,
    pub message: &'static str,
}
pub(crate) type Result<T> = std::result::Result<T, Error>;
pub(crate) fn error(code: &'static str, message: &'static str) -> Error {
    Error { code, message }
}
fn modes(params: &Value) -> Result<()> {
    if ["queue", "interrupt", "steer"]
        .iter()
        .filter(|key| params[**key] == true)
        .count()
        > 1
    {
        return Err(invalid());
    }
    for key in ["queue", "interrupt", "steer"] {
        if params.get(key).is_some_and(|v| !v.is_boolean()) {
            return Err(invalid());
        }
    }
    Ok(())
}
pub(crate) fn invalid() -> Error {
    error("invalid_params", "invalid session command parameters")
}
pub(crate) fn storage() -> Error {
    error("storage_unavailable", "session storage is unavailable")
}
pub(crate) fn raw(value: Value) -> Result<Box<RawValue>> {
    to_raw_value(&value).map_err(|_| storage())
}
pub(crate) fn fields(params: &Value, allowed: &[&str]) -> Result<()> {
    let object = params.as_object().ok_or_else(invalid)?;
    if object.keys().any(|key| !allowed.contains(&key.as_str())) {
        return Err(error(
            "unsupported",
            "this session command form is not ported yet",
        ));
    }
    Ok(())
}
pub(crate) fn name(params: &Value) -> Result<String> {
    let name = params["name"]
        .as_str()
        .filter(|name| session_model::is_name(name))
        .ok_or_else(invalid)?;
    Ok(name.into())
}
pub(crate) fn key(record: &crate::registry::Record) -> Result<SessionKey> {
    let key = SessionKey {
        name: record.name().into(),
        created_at: record.scalar("createdAt").ok_or_else(storage)?,
    };
    key.validate().map_err(|_| storage())?;
    Ok(key)
}
pub(crate) async fn lookup(state: Arc<State>, name: String) -> Result<(SessionKey, String)> {
    let job = state.host_jobs.track();
    tokio::task::spawn_blocking(move || {
        let _job = job;
        let registry = state.registry.lock().map_err(|_| storage())?;
        let record = registry
            .find(&name)
            .ok_or_else(|| error("not_found", "session does not exist"))?;
        Ok((key(record)?, record.scalar("provider").ok_or_else(storage)?))
    })
    .await
    .map_err(|_| storage())?
}
pub(crate) fn available(state: &State) -> Result<()> {
    diagnostic_available(state)?;
    if runtime_state::unavailable(state) {
        return Err(storage());
    }
    Ok(())
}
/// A read-only recovery snapshot must remain reachable when execution is
/// faulted, including an unconfirmed metadata write. Never admit it at shutdown.
pub(crate) fn diagnostic_available(state: &State) -> Result<()> {
    if *state.stop.borrow() {
        return Err(error("closed", "daemon is stopping"));
    }
    Ok(())
}
fn method_available(state: &State, method: &str) -> Result<()> {
    if matches!(
        method,
        "agent.recovery.get" | "agent.preflight" | "agent.export"
    ) || crate::drafts::METHODS.contains(&method)
    {
        diagnostic_available(state)
    } else {
        available(state)
    }
}

async fn create(state: Arc<State>, params: Value, client: ClientKind) -> Result<Box<RawValue>> {
    prepare_start(state, params, client, false, None).await
}

pub(crate) async fn prepare_start(
    state: Arc<State>,
    params: Value,
    client: ClientKind,
    reserve: bool,
    attachments: Option<Value>,
) -> Result<Box<RawValue>> {
    if params.get("worktree").is_some() && !reserve {
        let tracked = state.host_jobs.track();
        return tokio::spawn(async move {
            let _tracked = tracked;
            let _lane = crate::session_worktree::lock().await;
            let first = metadata(
                state.clone(),
                params.clone(),
                client,
                false,
                attachments.clone(),
                None,
            )
            .await?;
            match first {
                Metadata::Reply(reply) => Ok(reply),
                Metadata::Worktree(request) => {
                    available(&state)?;
                    let prepared = crate::session_worktree::apply(&state.home, request).await?;
                    match metadata(state, params, client, false, attachments, Some(prepared))
                        .await?
                    {
                        Metadata::Reply(reply) => Ok(reply),
                        Metadata::Worktree(_) => Err(storage()),
                    }
                }
            }
        })
        .await
        .map_err(|_| storage())?;
    }
    match metadata(state, params, client, reserve, attachments, None).await? {
        Metadata::Reply(reply) => Ok(reply),
        Metadata::Worktree(_) => Err(storage()),
    }
}

enum Metadata {
    Reply(Box<RawValue>),
    Worktree(crate::session_worktree::Request),
}
async fn metadata(
    state: Arc<State>,
    params: Value,
    client: ClientKind,
    reserve: bool,
    attachments: Option<Value>,
    worktree: Option<crate::session_worktree::Prepared>,
) -> Result<Metadata> {
    use crate::session_create::{Operation, Prepared, StartContext};
    let failed = state.clone();
    let job = state.host_jobs.track();
    let result = tokio::task::spawn_blocking(move || {
        let _job = job;
        available(&state)?;
        let consent = runtime_state::consent(&state).map_err(|_| storage())?;
        let claude_settings = if params["approval"] == "inherit"
            && matches!(params["kind"].as_str(), None | Some("claude"))
        {
            Some(crate::session_folder::settings(&state.home, state.test_mode)?)
        } else {
            None
        };
        // Serialize registration with all event projections. No native dispatch
        // is performed by metadata creation, including after a lost response.
        let store = state.store.lock().map_err(|_| storage())?;
        if !reserve && !state
            .live_sessions
            .lock()
            .map_err(|_| storage())?
            .can_register()
        {
            return Err(error("capacity", "session status cache is full"));
        }
        let record = crate::session_create::prepare(
            &state.home,
            &state.registry,
            &consent,
            &params,
            StartContext { client, last_journal_id: store.last_id(), claude_settings: claude_settings.as_ref() },
            if let Some(worktree) = worktree.as_ref() {
                Operation::FinishWorktree(attachments.as_ref(), worktree)
            } else if reserve {
                Operation::Reserve
            } else {
                Operation::Create(attachments.as_ref())
            },
        );
        let mut record = match record {
            Ok(Prepared::Registered(record)) => record,
            Ok(Prepared::Reserved(receipt)) => return raw(json!({
                "requestId": receipt["requestId"], "name": receipt["name"], "phase": receipt["phase"]
            })).map(Metadata::Reply),
            Ok(Prepared::Worktree(request)) => return Ok(Metadata::Worktree(request)),
            Err(e) => {
                drop(store);
                if e == crate::session_create::CreateError::Storage {
                    state.execution_storage_failed();
                }
                return Err(error(e.code(), "session could not be created"));
            }
        };
        let key = key(&record)?;
        let mut live = state.live_sessions.lock().map_err(|_| storage())?;
        let status = if let Some(view) = live.view(&key) {
            view.status
        } else {
            if live
                .seed(key, crate::session_live::Status::Cold, 0)
                .is_err()
            {
                drop(live);
                drop(store);
                state.execution_storage_failed();
                return Err(storage());
            }
            crate::session_live::Status::Cold
        };
        drop(live);
        record.set_string("status", status.as_str());
        if let Some(id) = params["requestId"].as_str() {
            let receipt = crate::start_status::read(&state.home, id).map_err(|_| storage())?;
            let phase = receipt["phase"].as_str().ok_or_else(storage)?;
            record.set_string("requestId", id);
            record.set_string("phase", phase);
            record.set_bool("promptSent", phase == "running");
        }
        if let Some(worktree) = worktree {
            record.set_string("worktreeAction", worktree.action());
            if worktree.base_ignored() {
                record.set_bool("baseIgnored", true);
            }
        }
        record.set_number("pendingPermissions", 0.0);
        record.set_raw(
            "liveApproval",
            to_raw_value(&Value::Null).map_err(|_| storage())?,
        );
        session_model::public_record(&record)
            .map(Metadata::Reply)
            .map_err(|_| storage())
    })
    .await;
    match result {
        Ok(result) => result,
        Err(_) => {
            failed.execution_storage_failed();
            Err(storage())
        }
    }
}

async fn list(state: Arc<State>, params: Value) -> Result<Box<RawValue>> {
    fields(&params, &[])?;
    let job = state.host_jobs.track();
    tokio::task::spawn_blocking(move || {
        let _job = job;
        // Use the same store -> registry order as metadata mutations. Release
        // cache guards before any Registry IO; this path only reads the cache.
        let mut store = state.store.lock().map_err(|_| storage())?;
        let registry = state.registry.lock().map_err(|_| storage())?;
        let driver = state.driver.get().ok_or_else(storage)?;
        let mut response = String::from("{\"sessions\":[");
        for (index, record) in registry.records().iter().enumerate() {
            let key = key(record)?;
            let view = state
                .live_sessions
                .lock()
                .map_err(|_| storage())?
                .view(&key);
            let snapshot = driver
                .active_ticket(&key)
                .and_then(|ticket| driver.execution_snapshot(&ticket));
            let mut public = record.clone();
            public.set_string("status", view.map_or("cold", |view| view.status.as_str()));
            if let Some(view) = view.filter(|view| {
                matches!(
                    view.status,
                    crate::session_live::Status::Failed | crate::session_live::Status::Limited
                )
            }) && let Some(attention) = store
                .read_ids(&[view.status_event_id])
                .map_err(|_| storage())?
                .first()
                .and_then(|row| crate::session_retry::failure_attention(row, &key))
            {
                public.set_raw(
                    "attention",
                    to_raw_value(&attention).map_err(|_| storage())?,
                );
            }
            let pending = crate::permission_state::list(&state, Some(record.name())).len();
            public.set_number("pendingPermissions", pending as f64);
            public.set_raw(
                "liveApproval",
                to_raw_value(&snapshot.map(|s| s.settings.approval.as_str()))
                    .map_err(|_| storage())?,
            );
            let public = session_model::public_record(&public).map_err(|_| storage())?;
            if response.len().saturating_add(public.get().len()) > crate::MAX_LINE - 512 {
                return Err(error("capacity", "session list exceeds response budget"));
            }
            if index > 0 {
                response.push(',');
            }
            response.push_str(public.get());
        }
        response.push_str("]}");
        RawValue::from_string(response).map_err(|_| storage())
    })
    .await
    .map_err(|_| storage())?
}

pub(crate) async fn ordinary(
    state: Arc<State>,
    params: Value,
    command: Option<&CommandGuard>,
    metadata: crate::turn_driver::InputMetadata,
    expected: SessionKey,
    revoked: Arc<tokio::sync::watch::Sender<bool>>,
) -> Result<Box<RawValue>> {
    fields(
        &params,
        &["name", "text", "attachments", "queue", "interrupt", "steer"],
    )?;
    let name = name(&params)?;
    let text = params["text"].as_str().ok_or_else(invalid)?.to_owned();
    let (session, provider) = lookup(state.clone(), name.clone()).await?;
    if session != expected {
        return Err(error(
            "not_found",
            "session incarnation changed before dispatch",
        ));
    }
    if !matches!(provider.as_str(), "codex" | "claude" | "zcode") {
        return Err(error("unsupported", "provider execution is unsupported"));
    }
    let checking = state.clone();
    let job = state.host_jobs.track();
    let attachments = tokio::task::spawn_blocking(move || {
        let _job = job;
        crate::prompt_attachments::validate_owned_prompt_attachments(
            &checking.home,
            &name,
            params.get("attachments"),
        )
    })
    .await
    .map_err(|_| storage())?
    .map_err(|_| invalid())?;
    available(&state)?;
    if let Some(command) = &command {
        command.check()?;
    }
    let runtime = runtime_state::for_key(&state, &session)
        .await
        .map_err(|_| error("runtime_unavailable", "native runtime is unavailable"))?;
    let input = crate::turn_driver::Input {
        text,
        metadata: crate::turn_driver::InputMetadata {
            attachments,
            ..metadata
        },
    };
    let pending = if let Some(command) = command {
        command.submit(&runtime, session.clone(), input)?
    } else {
        state
            .session_commands
            .submit_advanced(&revoked, &runtime, session.clone(), input)?
    };
    let mut handle = pending.await.map_err(|e| {
        let message = if e.code() == "start_unknown" {
            runtime.uncertainty_message()
        } else {
            "turn was not accepted"
        };
        error(e.code(), message)
    })?;
    let progress = handle.subscribe_progress();
    crate::session_queue::observe(state.clone(), session, progress);
    let accepted = handle.accepted().await.map_err(|e| {
        use crate::turn_driver::DriverError;
        let code = match e {
            DriverError::Invalid => "invalid_params",
            DriverError::Busy => "busy",
            DriverError::Cancelled => "cancelled",
            DriverError::Closed => "closed",
            DriverError::StorageUnavailable => "storage_unavailable",
            DriverError::AccessDenied => "forbidden",
            _ => "internal",
        };
        error(code, "turn was not accepted")
    })?;
    raw(json!({"turnId":accepted.turn_id}))
}

async fn stop(
    state: Arc<State>,
    params: Value,
    command: Option<CommandGuard>,
) -> Result<Box<RawValue>> {
    fields(&params, &["name", "turnId"])?;
    let name = name(&params)?;
    let turn_id = params
        .get("turnId")
        .map(|value| value.as_str().ok_or_else(invalid))
        .transpose()?;
    // Cancel a submitted/preparing turn before any Registry IO can block.
    let mut stopped = if command.is_some() {
        runtime_state::stop_name(&state, &name)
            .map_err(|e| error(e.code(), "stop request failed"))?
    } else {
        false
    };
    let (key, provider) = lookup(state.clone(), name).await?;
    stopped |= if turn_id.is_none() {
        runtime_state::stop_name(&state, &key.name)
    } else {
        runtime_state::stop(&state, &key, turn_id)
    }
    .map_err(|e| error(e.code(), "stop request failed"))?;
    if turn_id.is_none() || stopped {
        crate::session_queue::pause(state.clone(), key.clone()).await?;
        // Interrupted describes the user's stop intent. Native close proof and
        // its Full diagnostic snapshot remain owned until actual cleanup.
        let sink = state.execution_sink();
        sink.append(json!({"sessionId":key.name,"provider":provider,"kind":"status.changed","data":{"status":"interrupted"}})).await.map_err(|_|storage())?;
        return raw(json!({"stopped":true}));
    }
    raw(json!({"stopped":stopped}))
}

async fn resolve(state: Arc<State>, params: Value, by: &str) -> Result<Box<RawValue>> {
    if params.get("updatedInput").is_some() {
        return Err(invalid());
    }
    fields(&params, &["id", "decision", "scope", "answers", "message"])?;
    let id = params["id"]
        .as_str()
        .filter(|id| !id.is_empty() && id.len() <= 512)
        .ok_or_else(invalid)?;
    let scope = match params.get("scope").and_then(Value::as_str) {
        None if !params.as_object().unwrap().contains_key("scope") => {
            permission_broker::Scope::Once
        }
        Some("once") => permission_broker::Scope::Once,
        Some("session") => permission_broker::Scope::Session,
        Some("rule") => permission_broker::Scope::Rule,
        _ => return Err(invalid()),
    };
    let decision_name = params["decision"].as_str().ok_or_else(invalid)?;
    let decision = match decision_name {
        "allow" => permission_broker::Decision::Allow {
            scope,
            updated_input: None,
            answers: params.get("answers").cloned(),
        },
        "deny" if scope == permission_broker::Scope::Once => permission_broker::Decision::Deny {
            message: params
                .get("message")
                .map(|v| v.as_str().ok_or_else(invalid))
                .transpose()?
                .unwrap_or("pult: отказано")
                .into(),
        },
        _ => return Err(invalid()),
    };
    if crate::permission_state::current(&state).is_none() {
        return Err(error("not_found", "permission is not pending"));
    }
    let resolution =
        crate::permission_state::resolve(&state, id, decision, by).map_err(broker_error)?;
    if !resolution.wait().await.map_err(broker_error)? {
        return Err(error("not_found", "permission is not pending"));
    }
    let mut result = json!({"resolved":true,"id":id,"decision":decision_name});
    if decision_name == "allow" {
        result["scope"] = json!(match scope {
            permission_broker::Scope::Once => "once",
            permission_broker::Scope::Session => "session",
            permission_broker::Scope::Rule => "rule",
        });
    }
    raw(result)
}
fn broker_error(error_value: permission_broker::BrokerError) -> Error {
    use permission_broker::BrokerError;
    match error_value {
        BrokerError::Invalid | BrokerError::InvalidScope | BrokerError::InvalidAnswers => invalid(),
        BrokerError::StorageUnavailable => storage(),
        BrokerError::Capacity => error("capacity", "permission capacity reached"),
        BrokerError::Closed => error("closed", "permission broker is closed"),
    }
}

async fn execute_owned(
    state: Arc<State>,
    method: &str,
    params: Value,
    client: ClientKind,
    by: &str,
    command: Option<CommandGuard>,
    revoked: Arc<tokio::sync::watch::Sender<bool>>,
) -> Result<Box<RawValue>> {
    method_available(&state, method)?;
    match method {
        "agent.commands" => crate::session_catalog::execute(state, params).await,
        "agent.configure" => crate::session_configuration::execute(state, params, client).await,
        "agent.preflight" => crate::session_folder::execute(state, params).await,
        "agent.export" => crate::session_export::execute(state, params).await,
        "agent.start"
            if [
                "prompt",
                "draft",
                "reserveOnly",
                "attachments",
                "rememberAccess",
            ]
            .iter()
            .any(|key| params.get(*key).is_some()) =>
        {
            crate::session_compose::start(state, params, client, revoked).await
        }
        "agent.start" => create(state, params, client).await,
        method if crate::drafts::METHODS.contains(&method) => {
            crate::drafts::execute(state, method, params).await
        }
        "agent.list" => list(state, params).await,
        "agent.prompt" => crate::session_queue::prompt(state, params, command, revoked).await,
        "agent.question.answer" => {
            crate::session_question::execute(state, params, command.ok_or_else(invalid)?, revoked)
                .await
        }
        "agent.retry" => {
            crate::session_retry::execute(
                state,
                name(&params)?,
                command.ok_or_else(invalid)?,
                revoked,
            )
            .await
        }
        "agent.queue.send" | "agent.queue.resume" | "agent.queue.remove" | "agent.queue.move" => {
            crate::session_queue::request(state, method, params, by, revoked).await
        }
        "agent.stop" => stop(state, params, command).await,
        "agent.recovery.get" => crate::session_recovery_api::get(state, params).await,
        "agent.recovery.confirm" => {
            crate::session_recovery_api::confirm(state, params, command).await
        }
        "perm.list" => {
            fields(&params, &["name"])?;
            let name = params
                .get("name")
                .map(|v| v.as_str().ok_or_else(invalid))
                .transpose()?;
            let pending = crate::permission_state::list(&state, name);
            raw(json!({"pending":pending}))
        }
        "perm.resolve" => resolve(state, params, by).await,
        _ => Err(error("not_found", "unknown session command")),
    }
}

/// Receipt/stop ownership survives the socket's response future being dropped.
pub(crate) fn execute(
    state: Arc<State>,
    method: &str,
    params: Value,
    client: ClientKind,
    by: &str,
) -> crate::turn_driver::Task<Result<Box<RawValue>>> {
    // Reserve before spawning so frame admission order, not task scheduling,
    // determines which earlier prompt an unconditional stop revokes.
    let admission = match method_available(&state, method)
        .and_then(|_| state.session_commands.admit(method, &params))
    {
        Ok(admission) => admission,
        Err(error) => return Box::pin(async move { Err(error) }),
    };
    let job = state.host_jobs.track();
    let method = method.to_owned();
    let by = by.to_owned();
    let (send, receive) = tokio::sync::oneshot::channel();
    tokio::spawn(async move {
        let _job = job;
        let Admission {
            _slot,
            command,
            revoked,
        } = admission;
        let result = execute_owned(state, &method, params, client, &by, command, revoked).await;
        let _ = send.send(result);
    });
    Box::pin(async move { receive.await.unwrap_or_else(|_| Err(storage())) })
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use std::sync::{
        OnceLock,
        atomic::{AtomicU64, AtomicUsize},
    };
    use std::task::{Context, Poll, Waker};
    use std::time::{Duration, Instant};
    use tokio::sync::watch;

    pub(crate) fn fixture() -> (tempfile::TempDir, Arc<State>) {
        let home = tempfile::tempdir().unwrap();
        std::fs::set_permissions(home.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
        let mut store = crate::journal::EventStore::open(&home.path().join("events")).unwrap();
        let registry = crate::registry::Registry::open(home.path(), &mut store).unwrap();
        let (stop, _) = watch::channel(false);
        let (committed, _) = watch::channel(store.last_id());
        let state = Arc::new(State {
            home: home.path().into(),
            started_at: "fixture".into(),
            started: Instant::now(),
            token: "fixture".into(),
            clients: AtomicUsize::new(0),
            stop,
            store: Mutex::new(store),
            history: Mutex::new(Default::default()),
            registry: Arc::new(Mutex::new(registry)),
            memory: Mutex::new(Err("fixture disabled".into())),
            session_memory: Mutex::new(Default::default()),
            last_event_id: AtomicU64::new(0),
            test_mode: true,
            projection_degraded: AtomicBool::new(false),
            subscriptions: AtomicUsize::new(0),
            committed,
            live_id: AtomicU64::new(1),
            connection_id: AtomicU64::new(1),
            driver: OnceLock::new(),
            execution_storage_failed: AtomicBool::new(false),
            execution_admission: Mutex::new(()),
            host_jobs: Arc::default(),
            session_commands: Arc::default(),
            projects: Mutex::new(()),
            schedules: Mutex::new(None),
            session_waits: Default::default(),
            native_runtime: OnceLock::new(),
            native_installation: OnceLock::new(),
            memory_turns: OnceLock::new(),
            claude_asks: OnceLock::new(),
            permissions: OnceLock::new(),
            claude_runtime: OnceLock::new(),
            zcode_runtime: OnceLock::new(),
            runtime_init: Mutex::new(()),
            consent: Mutex::new(None),
            live_sessions: Mutex::new(crate::session_live::Cache::new(65536).unwrap()),
            usage: Mutex::new(crate::session_usage::Cache::default()),
            usage_reads: Arc::new(tokio::sync::Semaphore::new(4)),
        });
        crate::runtime_journal::initialize(&state).unwrap();
        (home, state)
    }

    #[tokio::test]
    async fn stop_revokes_earlier_prompt_before_either_owned_task_is_polled() {
        let (_home, state) = fixture();
        let prompt = execute(
            state.clone(),
            "agent.prompt",
            json!({"name":"chat","text":"hello"}),
            ClientKind::Other,
            "fixture",
        );
        let token = state
            .session_commands
            .entries
            .lock()
            .unwrap()
            .get("chat")
            .cloned();
        let stop = execute(
            state.clone(),
            "agent.stop",
            json!({"name":"chat"}),
            ClientKind::Other,
            "fixture",
        );
        let revoked = token
            .as_ref()
            .is_some_and(|token| token.cancelled.load(Ordering::Acquire));
        drop(prompt);
        drop(stop);
        tokio::time::timeout(Duration::from_secs(5), state.host_jobs.wait())
            .await
            .unwrap();
        assert!(
            revoked,
            "earlier admitted prompt was invisible to stop before task polling"
        );
        assert!(state.native_runtime.get().is_none());
        assert_eq!(state.last_event_id.load(Ordering::Acquire), 0);
    }

    #[tokio::test]
    async fn stop_revokes_unpolled_owner_recovery_before_lookup_or_runtime_init() {
        let (_home, state) = fixture();
        let confirm = execute(
            state.clone(),
            "agent.recovery.confirm",
            json!({"name":"chat", "recoveryId":"zr-fixture", "acknowledgePossibleExecution":true}),
            ClientKind::Other,
            "fixture",
        );
        let stop = execute(
            state.clone(),
            "agent.stop",
            json!({"name":"chat"}),
            ClientKind::Other,
            "fixture",
        );
        assert_eq!(confirm.await.unwrap_err().code, "cancelled");
        assert_eq!(stop.await.unwrap_err().code, "not_found");
        state.host_jobs.wait().await;
        assert!(state.zcode_runtime.get().is_none());
        assert!(state.native_runtime.get().is_none());
        assert_eq!(state.last_event_id.load(Ordering::Acquire), 0);
    }

    #[tokio::test]
    async fn dropped_response_waiters_do_not_release_owned_controller_capacity() {
        let (_home, state) = fixture();
        let (entered, entered_rx) = std::sync::mpsc::channel();
        let (release, release_rx) = std::sync::mpsc::channel();
        let blocked = state.clone();
        let holder = std::thread::spawn(move || {
            let _store = blocked.store.lock().unwrap();
            entered.send(()).unwrap();
            let _ = release_rx.recv();
        });
        entered_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        for _ in 0..MAX_COMMANDS {
            drop(execute(
                state.clone(),
                "agent.list",
                json!({}),
                ClientKind::Other,
                "fixture",
            ));
        }
        let mut overflow = execute(
            state.clone(),
            "agent.list",
            json!({}),
            ClientKind::Other,
            "fixture",
        );
        let mut context = Context::from_waker(Waker::noop());
        let capacity = matches!(
            overflow.as_mut().poll(&mut context),
            Poll::Ready(Err(Error {
                code: "capacity",
                ..
            }))
        );
        let reserved = state.host_jobs.active();
        release.send(()).unwrap();
        holder.join().unwrap();
        drop(overflow);
        tokio::time::timeout(Duration::from_secs(10), state.host_jobs.wait())
            .await
            .unwrap();
        assert!(
            capacity,
            "dropped waiters allowed unbounded detached controllers"
        );
        assert_eq!(reserved, MAX_COMMANDS);
        assert_eq!(
            state.session_commands.slots.available_permits(),
            MAX_COMMANDS
        );
    }
}
