//! Trusted synchronous metadata creation. Run via an owned blocking job. Registry
//! and ConsentStore must be the shared sole-writer stores for this same home.
//! Consent -> Registry is the lock order; no provider or callbacks run here.
//! The compose path owns prompt and draft admission before invoking this parser.
//! Existing general roots must already be private (no implicit chmod). A failed general
//! creation/commit may leave a private orphan: never remove an uncertain commit's
//! folder or recursively clean a path which another process could replace.
//! This creates metadata only; fresh dispatch policy and folder identity checks
//! remain mandatory before execution. Value decoding must reject lone surrogates.
use crate::consent_store::ConsentStore;
pub use crate::host_policy::ClientKind;
use crate::host_policy::{self, AccessFacts, SelectionConfirmation, SessionGrant};
use crate::registry::{Record, Registry};
use crate::session_folder::{Folder, Stamp};
use crate::turn_snapshot::{
    Approval, Provider, ServiceTier, SessionKey, TurnSettings, TurnSnapshot,
};
use chrono::{SecondsFormat, TimeZone, Utc};
use serde_json::Value;
use std::fs;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicU64, Ordering},
};
const SAFE: u64 = 9_007_199_254_740_991;
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CreateError {
    Invalid,
    Unsupported,
    Duplicate,
    StartChanged,
    FolderChanged,
    LinkFullRefused,
    AccessChanged,
    NotFound,
    Storage,
    Forbidden,
    ConsentRequired,
    ConsentChanged,
    Unavailable,
}
impl CreateError {
    pub fn code(self) -> &'static str {
        match self {
            Self::Invalid => "invalid_params",
            Self::Unsupported => "not_implemented",
            Self::Duplicate => "already_exists",
            Self::StartChanged => "start_changed",
            Self::FolderChanged => "folder_changed",
            Self::LinkFullRefused => "link_full_refused",
            Self::AccessChanged => "access_changed",
            Self::NotFound => "not_found",
            Self::Storage => "storage_unavailable",
            Self::Forbidden => "forbidden",
            Self::ConsentRequired => "consent_required",
            Self::ConsentChanged => "consent_changed",
            Self::Unavailable => "unavailable",
        }
    }
}
impl std::fmt::Display for CreateError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.code())
    }
}
impl std::error::Error for CreateError {}
impl From<host_policy::PolicyError> for CreateError {
    fn from(e: host_policy::PolicyError) -> Self {
        match e {
            host_policy::PolicyError::InvalidParams => Self::Invalid,
            host_policy::PolicyError::Forbidden => Self::Forbidden,
            host_policy::PolicyError::ConsentRequired => Self::ConsentRequired,
            host_policy::PolicyError::ConsentChanged => Self::ConsentChanged,
        }
    }
}
fn optional<'a>(p: &'a Value, key: &str) -> Result<Option<&'a str>, CreateError> {
    p.get(key)
        .map(|v| v.as_str().ok_or(CreateError::Invalid))
        .transpose()
}
fn random_suffix(length: usize) -> Result<String, CreateError> {
    const ABC: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    let mut out = String::with_capacity(length);
    while out.len() < length {
        let mut bytes = [0u8; 32];
        getrandom::fill(&mut bytes).map_err(|_| CreateError::Unavailable)?;
        for byte in bytes {
            if byte < 248 {
                out.push(ABC[(byte % 62) as usize] as char);
                if out.len() == length {
                    break;
                }
            }
        }
    }
    Ok(out)
}
fn created_at() -> Result<String, CreateError> {
    static LAST: AtomicU64 = AtomicU64::new(0);
    let now = Utc::now()
        .timestamp_nanos_opt()
        .filter(|v| *v > 0)
        .ok_or(CreateError::Unavailable)? as u64;
    let old = LAST
        .try_update(Ordering::SeqCst, Ordering::SeqCst, |old| {
            Some(now.max(old.checked_add(1)?))
        })
        .map_err(|_| CreateError::Unavailable)?;
    let next = now.max(old + 1);
    let next = i64::try_from(next).map_err(|_| CreateError::Unavailable)?;
    Ok(Utc
        .timestamp_nanos(next)
        .to_rfc3339_opts(SecondsFormat::Nanos, true))
}
fn private(path: &Path) -> Result<(), CreateError> {
    let m = fs::symlink_metadata(path).map_err(|_| CreateError::Invalid)?;
    if !m.is_dir()
        || m.file_type().is_symlink()
        || m.uid() != nix::unistd::geteuid().as_raw()
        || m.permissions().mode() & 0o777 != 0o700
    {
        return Err(CreateError::Invalid);
    }
    Ok(())
}
pub(crate) fn general_root(home: &Path) -> Result<PathBuf, CreateError> {
    let root = home.join("conversations");
    match fs::DirBuilder::new().mode(0o700).create(&root) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(_) => return Err(CreateError::Storage),
    }
    private(&root)?;
    if root.canonicalize().map_err(|_| CreateError::Invalid)? != root {
        return Err(CreateError::Invalid);
    }
    Ok(root)
}
fn general(home: &Path, name: &str) -> Result<PathBuf, CreateError> {
    let root = general_root(home)?;
    for _ in 0..32 {
        let child = root.join(format!("{name}-{}", random_suffix(6)?));
        match fs::DirBuilder::new().mode(0o700).create(&child) {
            Ok(()) => {
                crate::host_paths::validate_general(home, name, &child)
                    .map_err(|_| CreateError::Invalid)?;
                return Ok(child);
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(_) => return Err(CreateError::Storage),
        }
    }
    Err(CreateError::Unavailable)
}
pub fn create(
    home: &Path,
    registry: &Arc<Mutex<Registry>>,
    consent: &Arc<Mutex<ConsentStore>>,
    params: &Value,
    client: ClientKind,
    last_journal_id: u64,
) -> Result<Record, CreateError> {
    if params.get("worktree").is_some() {
        return Err(CreateError::Unsupported);
    }
    match prepare(
        home,
        registry,
        consent,
        params,
        StartContext {
            client,
            last_journal_id,
            claude_settings: None,
        },
        Operation::Create(None),
    )? {
        Prepared::Registered(record) => Ok(record),
        Prepared::Reserved(_) | Prepared::Worktree(_) => Err(CreateError::Unsupported),
    }
}

pub(crate) enum Operation<'a> {
    Reserve,
    Create(Option<&'a Value>),
    FinishWorktree(Option<&'a Value>, &'a crate::session_worktree::Prepared),
}

pub(crate) enum Prepared {
    Registered(Record),
    Reserved(Value),
    Worktree(crate::session_worktree::Request),
}

pub(crate) struct StartContext<'a> {
    pub client: ClientKind,
    pub last_journal_id: u64,
    pub claude_settings: Option<&'a crate::claude_settings::Settings>,
}

pub(crate) fn prepare(
    home: &Path,
    registry: &Arc<Mutex<Registry>>,
    consent: &Arc<Mutex<ConsentStore>>,
    params: &Value,
    context: StartContext<'_>,
    operation: Operation<'_>,
) -> Result<Prepared, CreateError> {
    let StartContext {
        client,
        last_journal_id,
        claude_settings,
    } = context;
    let (reserve, attachments, finished_worktree) = match operation {
        Operation::Reserve => (true, None, None),
        Operation::Create(attachments) => (false, attachments, None),
        Operation::FinishWorktree(attachments, worktree) => (false, attachments, Some(worktree)),
    };
    let fields = params.as_object().ok_or(CreateError::Invalid)?;
    if fields.keys().any(|k| {
        !matches!(
            k.as_str(),
            "kind"
                | "requestId"
                | "name"
                | "cwd"
                | "folder"
                | "scope"
                | "worktree"
                | "base"
                | "title"
                | "model"
                | "effort"
                | "serviceTier"
                | "mode"
                | "approval"
                | "origin"
                | "approvalOrigin"
                | "confirm"
                | "consentRev"
                | "grant"
                | "browser"
                | "memory"
        )
    }) {
        return Err(CreateError::Unsupported);
    }
    if params
        .get("browser")
        .is_some_and(|v| !v.is_null() && *v != false)
    {
        return Err(CreateError::Unsupported);
    }
    let request_id = optional(params, "requestId")?;
    if (reserve || attachments.is_some()) && request_id.is_none()
        || request_id.is_some_and(|id| !crate::start_status::valid_request(id))
    {
        return Err(CreateError::Invalid);
    }
    let worktree = match params.get("worktree") {
        None => None,
        Some(Value::Bool(true)) => Some(None),
        Some(Value::String(branch)) if !branch.is_empty() => Some(Some(branch.as_str())),
        _ => return Err(CreateError::Invalid),
    };
    let base = optional(params, "base")?;
    if base.is_some() && worktree.is_none() {
        return Err(CreateError::Invalid);
    }
    if worktree.is_some() && request_id.is_none() {
        return Err(CreateError::Unsupported);
    }
    let memory_policy = crate::memory_policy::Policy::parse(params.get("memory"))
        .map_err(|_| CreateError::Invalid)?;
    let provider = match optional(params, "kind")? {
        None | Some("claude") => Provider::Claude,
        Some("codex") => Provider::Codex,
        Some("zcode") => Provider::Zcode,
        _ => return Err(CreateError::Invalid),
    };
    let approval = match optional(params, "approval")? {
        None | Some("ask") => Approval::Ask,
        Some("read-only") => Approval::ReadOnly,
        Some("workspace") => Approval::Workspace,
        Some("full") => Approval::Full,
        Some("inherit") if provider != Provider::Claude => return Err(CreateError::Invalid),
        Some("inherit") if claude_settings.is_some() => Approval::Inherit,
        Some("inherit") => return Err(CreateError::Unsupported),
        _ => return Err(CreateError::Invalid),
    };
    if worktree.is_some() && approval == Approval::Inherit {
        return Err(CreateError::Unsupported);
    }
    let origin = optional(params, "origin")?;
    let approval_origin = optional(params, "approvalOrigin")?;
    if !matches!(origin, None | Some("user" | "link"))
        || !matches!(approval_origin, None | Some("explicit"))
    {
        return Err(CreateError::Invalid);
    }
    if approval == Approval::Full && origin == Some("link") && approval_origin != Some("explicit") {
        return Err(CreateError::LinkFullRefused);
    }
    let requested_grant = match optional(params, "grant")? {
        None => None,
        Some("cli-once") => Some(SessionGrant::CliOnce),
        _ => return Err(CreateError::Invalid),
    };
    let confirm = params
        .get("confirm")
        .map(|v| v.as_bool().ok_or(CreateError::Invalid))
        .transpose()?
        .unwrap_or(false);
    let rev = params
        .get("consentRev")
        .map(|v| {
            v.as_f64()
                .filter(|n| n.is_finite() && *n >= 0.0 && n.fract() == 0.0 && *n <= SAFE as f64)
                .map(|n| n as u64)
                .ok_or(CreateError::Invalid)
        })
        .transpose()?;
    let selection = SelectionConfirmation {
        confirm,
        consent_rev: rev,
        requested_grant,
        client,
    };
    host_policy::validate_selection_source(selection)?;
    if last_journal_id > SAFE {
        return Err(CreateError::Invalid);
    }
    let explicit_name = optional(params, "name")?;
    if explicit_name.is_some_and(|name| !crate::session_model::is_name(name)) {
        return Err(CreateError::Invalid);
    }
    let mode = match optional(params, "mode")? {
        None | Some("turn") => "turn",
        Some("warm") => "warm",
        _ => return Err(CreateError::Invalid),
    };
    let scope = match optional(params, "scope")? {
        None | Some("project") => "project",
        Some("general") => "general",
        _ => return Err(CreateError::Invalid),
    };
    let cwd = optional(params, "cwd")?;
    let stamp = params
        .get("folder")
        .map(|value| Stamp::parse(value).ok_or(CreateError::Invalid))
        .transpose()?;
    if scope == "general" && (cwd.is_some() || stamp.is_some() || worktree.is_some()) {
        return Err(CreateError::Invalid);
    }
    let settings = TurnSettings {
        approval,
        model: optional(params, "model")?.map(str::to_owned),
        effort: optional(params, "effort")?.map(str::to_owned),
        service_tier: match optional(params, "serviceTier")? {
            None => None,
            Some("default") => Some(ServiceTier::Default),
            Some("fast") => Some(ServiceTier::Fast),
            _ => return Err(CreateError::Invalid),
        },
        browser: None,
    };
    settings
        .validate(provider)
        .map_err(|_| CreateError::Invalid)?;
    let title = optional(params, "title")?
        .and_then(|s| crate::session_model::normalize_title(&s.encode_utf16().collect::<Vec<_>>()));
    if title
        .as_deref()
        .is_some_and(|t| crate::session_model::title_length(t) > 200)
    {
        return Err(CreateError::Invalid);
    }
    if !home.is_absolute() {
        return Err(CreateError::Invalid);
    }
    let home = home.canonicalize().map_err(|_| CreateError::Invalid)?;
    private(&home)?;
    let project_path = if scope == "project" {
        Some(Path::new(cwd.ok_or(CreateError::Invalid)?))
    } else {
        None
    };
    let inspect = |path: &Path| -> Result<Folder, CreateError> {
        if !path.is_absolute() {
            return Err(CreateError::Invalid);
        }
        let folder = Folder::inspect(path, stamp.is_some()).ok_or(if stamp.is_some() {
            CreateError::FolderChanged
        } else {
            CreateError::Invalid
        })?;
        if stamp.as_ref().is_some_and(|stamp| !folder.matches(stamp)) {
            return Err(CreateError::FolderChanged);
        }
        if worktree.is_none()
            && approval != Approval::ReadOnly
            && crate::host_paths::covers_pult_home(&folder.cwd, &home)
                .map_err(|_| CreateError::Invalid)?
        {
            return Err(CreateError::Invalid);
        }
        Ok(folder)
    };
    let project = project_path.map(inspect).transpose()?;
    let inherited_mode = |folder: Option<&Folder>| -> Result<Option<String>, CreateError> {
        if approval != Approval::Inherit {
            return Ok(None);
        }
        let cwd = &folder.ok_or(CreateError::Unsupported)?.cwd;
        claude_settings
            .ok_or(CreateError::Unsupported)?
            .effective_mode(cwd, None)
            .map(Some)
            .map_err(|_| CreateError::Unavailable)
    };
    let inherited = inherited_mode(project.as_ref())?;
    if approval == Approval::Inherit
        && origin == Some("link")
        && approval_origin != Some("explicit")
    {
        return Err(if inherited.as_deref() == Some("bypassPermissions") {
            CreateError::LinkFullRefused
        } else {
            // An unconfirmed link cannot authorize the wider mode if the
            // provider's settings change during its first-turn preparation.
            CreateError::Unsupported
        });
    }
    let mut consent = consent.lock().map_err(|_| CreateError::Storage)?;
    let facts = consent.read().map_err(|_| CreateError::Storage)?.facts();
    let grant = host_policy::validate_full_selection(
        &AccessFacts {
            provider,
            desired: approval,
            effective_inherit_mode: inherited.clone(),
            inherit_seen: None,
            session_grant: None,
            consent: facts,
        },
        selection,
    )?;
    let mut registry = registry.lock().map_err(|_| CreateError::Storage)?;
    let receipt = request_id
        .map(|id| match crate::start_status::read(&home, id) {
            Ok(receipt) => Ok(Some(receipt)),
            Err(error) if error.code == "not_found" => Ok(None),
            Err(_) => Err(CreateError::Storage),
        })
        .transpose()?
        .flatten();
    let shape = request_id.map(|_| crate::start_status::shape(params));
    if let Some(id) = request_id {
        let ours = registry
            .records()
            .iter()
            .find(|row| row.scalar("startRequest").as_deref() == Some(id));
        if let Some(row) = ours {
            let receipt = receipt.as_ref().ok_or(CreateError::StartChanged)?;
            if receipt["shape"].as_str() != shape.as_deref()
                || worktree.is_some() && !crate::session_worktree::saved_base(receipt, base)
            {
                return Err(CreateError::StartChanged);
            }
            if matches!(
                receipt["phase"].as_str(),
                Some("accepted" | "name-reserved" | "worktree")
            ) {
                let mut promoted = receipt.clone();
                promoted["phase"] = serde_json::json!("registered");
                promoted["name"] = serde_json::json!(row.name());
                crate::start_status::write(&home, promoted).map_err(|_| CreateError::Storage)?;
            }
            if reserve {
                return Ok(Prepared::Reserved(
                    crate::start_status::read(&home, id).map_err(|_| CreateError::Storage)?,
                ));
            }
            if receipt["phase"] == "registered" {
                check_attachments(&home, row.name(), attachments)?;
            }
            return Ok(Prepared::Registered(row.clone()));
        }
        if receipt.as_ref().is_some_and(|receipt| {
            matches!(
                receipt["phase"].as_str(),
                Some("registered" | "prompt-accepted" | "running")
            )
        }) {
            return Err(CreateError::NotFound);
        }
    }
    if receipt.as_ref().is_some_and(|receipt| {
        receipt["phase"] == "worktree" && worktree.is_none()
            || !reserve
                && receipt["shape"]
                    .as_str()
                    .is_some_and(|current| Some(current) != shape.as_deref())
    }) {
        return Err(CreateError::StartChanged);
    }
    let existing = receipt.as_ref();
    let reserved_name = existing
        .and_then(|receipt| receipt["name"].as_str())
        .filter(|name| crate::session_model::is_name(name) && registry.find(name).is_none());
    if attachments.is_some()
        && (reserved_name.is_none()
            || existing.is_none_or(|receipt| {
                !matches!(
                    receipt["phase"].as_str(),
                    Some("name-reserved" | "worktree")
                )
            }))
    {
        return Err(CreateError::StartChanged);
    }
    // Reserve-only names encode the request ID, so another explicit start
    // can check a single receipt before claiming this attachment namespace.
    let generated = if reserve || worktree.is_some() {
        if explicit_name.is_some() && explicit_name != reserved_name {
            return Err(CreateError::Invalid);
        }
        request_id.map(crate::start_status::reserved_name)
    } else {
        None
    };
    let name = if let Some(name) = reserved_name.or(generated.as_deref()).or(explicit_name) {
        if registry.find(name).is_some()
            || crate::start_status::reserved_for_another(&home, name, request_id)
                .map_err(|_| CreateError::Storage)?
        {
            return Err(CreateError::Duplicate);
        }
        name.to_owned()
    } else {
        let mut found = None;
        for _ in 0..32 {
            let name = format!("chat-{}", random_suffix(12)?.to_ascii_lowercase());
            if registry.find(&name).is_none() {
                found = Some(name);
                break;
            }
        }
        found.ok_or(CreateError::Unavailable)?
    };
    let at = existing
        .and_then(|receipt| receipt["at"].as_str())
        .map(str::to_owned)
        .unwrap_or_else(|| Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true));
    // Validate the originally selected path again after the Registry wait,
    // before leaving any receipt for the operation.
    if let (Some(path), Some(previous), Some(_)) = (project_path, &project, &stamp)
        && inspect(path)? != *previous
    {
        return Err(CreateError::FolderChanged);
    }
    if inherited
        .as_deref()
        .is_some_and(|mode| mode != "bypassPermissions")
        && inherited_mode(project.as_ref())?.as_deref() == Some("bypassPermissions")
    {
        return Err(CreateError::AccessChanged);
    }
    check_attachments(&home, &name, attachments)?;
    if let (Some(id), Some(shape)) = (request_id, shape.as_deref()) {
        let started_worktree = existing.is_some_and(|receipt| receipt["phase"] == "worktree");
        if !started_worktree {
            crate::start_status::save(&home, id, "name-reserved", &name, &at, shape)
                .map_err(|_| CreateError::Storage)?;
        }
        if reserve {
            return Ok(Prepared::Reserved(
                crate::start_status::read(&home, id).map_err(|_| CreateError::Storage)?,
            ));
        }
    }
    let cwd = match (project, worktree) {
        (Some(folder), Some(branch)) => {
            let request = request_id.ok_or(CreateError::Invalid)?;
            let branch = branch
                .map(str::to_owned)
                .unwrap_or_else(|| format!("pult/{name}"));
            let Some(prepared) = finished_worktree else {
                let receipt =
                    crate::start_status::read(&home, request).map_err(|_| CreateError::Storage)?;
                return Ok(Prepared::Worktree(crate::session_worktree::Request {
                    id: request.to_owned(),
                    name,
                    source_identity: crate::session_worktree::identity(&folder.cwd)
                        .map_err(|_| CreateError::FolderChanged)?,
                    source: folder.cwd,
                    branch,
                    base: base.map(str::to_owned),
                    receipt,
                }));
            };
            let existing = existing.ok_or(CreateError::StartChanged)?;
            if prepared.request != request
                || prepared.name != name
                || existing["phase"] != "worktree"
                || !prepared.matches(&folder.cwd, &branch, base)
                || !crate::session_worktree::saved_base(existing, base)
            {
                return Err(CreateError::StartChanged);
            }
            let info = prepared.info();
            let root = Path::new(info["path"].as_str().ok_or(CreateError::Invalid)?);
            if registry.records().iter().any(|row| {
                row.scalar("cwd")
                    .is_some_and(|cwd| Path::new(&cwd).starts_with(root))
            }) {
                return Err(CreateError::Duplicate);
            }
            if prepared
                .cwd
                .canonicalize()
                .map_err(|_| CreateError::FolderChanged)?
                != prepared.cwd
                || !prepared.cwd.starts_with(root)
                || crate::host_paths::covers_pult_home(&prepared.cwd, &home)
                    .map_err(|_| CreateError::Invalid)?
            {
                return Err(CreateError::FolderChanged);
            }
            prepared.cwd.clone()
        }
        (Some(folder), None) => folder.cwd,
        (None, None) => general(&home, &name)?,
        (None, Some(_)) => return Err(CreateError::Invalid),
    };
    let created = created_at()?;
    let snapshot = TurnSnapshot {
        key: SessionKey {
            name: name.clone(),
            created_at: created.clone(),
        },
        provider,
        cwd: cwd.clone(),
        settings,
    };
    snapshot.validate().map_err(|_| CreateError::Invalid)?;
    let mut record = Record::default();
    for (key, value) in [
        ("name", name.as_str()),
        ("provider", provider.as_str()),
        ("cwd", cwd.to_str().ok_or(CreateError::Invalid)?),
        ("mode", mode),
        ("createdAt", created.as_str()),
        ("lastStatus", "cold"),
    ] {
        record.set_string(key, value);
    }
    if params.get("memory").is_some() {
        record.set_raw(
            "memory",
            serde_json::value::to_raw_value(&memory_policy.value())
                .map_err(|_| CreateError::Invalid)?,
        );
    }
    if scope == "general" {
        record.set_string("scope", "general");
    }
    if approval != Approval::Ask {
        record.set_string("approval", optional(params, "approval")?.unwrap());
    }
    for key in ["model", "effort", "serviceTier"] {
        if let Some(value) = optional(params, key)? {
            record.set_string(key, value);
        }
    }
    if let Some(title) = title {
        record.set_string(
            "title",
            &String::from_utf16(&title).map_err(|_| CreateError::Invalid)?,
        );
    }
    if grant == Some(SessionGrant::CliOnce) {
        record.set_string("grant", "cli-once");
    }
    record.set_number("lastEventId", 0.0);
    record.set_number("lastSeenEventId", last_journal_id as f64);
    if let Some(id) = request_id {
        record.set_string("startRequest", id);
    }
    if let Some(worktree) = finished_worktree {
        record.set_raw(
            "worktree",
            serde_json::value::to_raw_value(&worktree.info()).map_err(|_| CreateError::Invalid)?,
        );
    }
    let record = registry.insert(record).map_err(|_| CreateError::Storage)?;
    if let (Some(id), Some(shape)) = (request_id, shape.as_deref()) {
        if let Some(receipt) = existing.filter(|receipt| receipt["phase"] == "worktree") {
            let mut receipt = receipt.clone();
            receipt["phase"] = serde_json::json!("registered");
            crate::start_status::write(&home, receipt).map_err(|_| CreateError::Storage)?;
        } else {
            crate::start_status::save(&home, id, "registered", &name, &at, shape)
                .map_err(|_| CreateError::Storage)?;
        }
    }
    Ok(Prepared::Registered(record))
}

fn check_attachments(
    home: &Path,
    name: &str,
    attachments: Option<&Value>,
) -> Result<(), CreateError> {
    if attachments.is_some() {
        crate::prompt_attachments::validate_owned_prompt_attachments(home, name, attachments)
            .map_err(|_| CreateError::Invalid)?;
    }
    Ok(())
}
