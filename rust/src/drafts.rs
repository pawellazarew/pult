//! Shared Node/Rust draft files and per-daemon ownership.
use crate::State;
use crate::registry::owner_private_file::{Policy, read};
use crate::session_runtime_api::{self as api, Result, error, invalid, raw, storage};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json, value::RawValue};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::Write;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

pub(crate) const METHODS: &[&str] = &[
    "draft.claim",
    "draft.get",
    "draft.list",
    "draft.put",
    "draft.remove",
    "draft.touch",
];
const MAX_DRAFTS: usize = 200;
const MAX_DATA: usize = 256 * 1024;
const STALE: Duration = Duration::from_secs(30);

#[derive(Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct Draft {
    id: String,
    rev: u64,
    owner: Option<String>,
    updated_at: String,
    data: Value,
}

#[derive(Default)]
struct Frontiers {
    beats: HashMap<String, (String, Instant)>,
    starting: HashSet<String>,
}

#[derive(Default)]
pub(crate) struct Gate(Mutex<Frontiers>);

pub(crate) struct Lease {
    gate: Arc<Gate>,
    id: String,
    draft: Option<Draft>,
}
impl Drop for Lease {
    fn drop(&mut self) {
        if let Ok(mut frontier) = self.gate.0.lock() {
            frontier.starting.remove(&self.id);
        }
    }
}

fn id(value: &Value) -> Result<&str> {
    value
        .as_str()
        .filter(|id| crate::start_status::valid_request(id))
        .ok_or_else(invalid)
}

fn owner(value: &Value) -> Result<&str> {
    value
        .as_str()
        .filter(|owner| {
            !owner.is_empty()
                && owner.len() <= 64
                && owner
                    .bytes()
                    .all(|n| n.is_ascii_alphanumeric() || matches!(n, b'-' | b'_'))
        })
        .ok_or_else(invalid)
}

fn revision(value: &Value) -> Result<u64> {
    value
        .as_u64()
        .filter(|val| *val <= crate::journal::MAX_EVENT_ID)
        .ok_or_else(invalid)
}

fn conflict() -> api::Error {
    error("draft_conflict", "draft changed or disappeared")
}

fn owned() -> api::Error {
    error("draft_owned", "draft belongs to another window")
}

fn missing() -> api::Error {
    error("not_found", "draft does not exist")
}

fn now() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

fn file(home: &Path, id: &str) -> PathBuf {
    home.join("drafts").join(format!("{id}.json"))
}

fn get(home: &Path, id: &str) -> Result<Option<Draft>> {
    let path = PathBuf::from("drafts").join(format!("{id}.json"));
    let bytes = read(
        home,
        &path,
        (MAX_DATA + 4096) as u64,
        Policy {
            private_config: true,
        },
    )
    .map_err(|_| storage())?;
    bytes
        .map(|bytes| {
            let draft: Draft = serde_json::from_slice(&bytes).map_err(|_| storage())?;
            if draft.id != id || draft.rev > crate::journal::MAX_EVENT_ID || !draft.data.is_object()
            {
                return Err(storage());
            }
            Ok(draft)
        })
        .transpose()
}

fn receipt_in_flight_or_sent(home: &Path, id: &str) -> Result<bool> {
    match crate::start_status::read(home, id) {
        Ok(receipt) => Ok(matches!(
            receipt["phase"].as_str(),
            Some("running" | "prompt-accepted")
        )),
        Err(error) if error.code == "not_found" => Ok(false),
        Err(_) => Err(storage()),
    }
}

fn directory(home: &Path, create: bool) -> Result<Option<PathBuf>> {
    let dir = home.join("drafts");
    if create {
        match fs::DirBuilder::new().mode(0o700).create(&dir) {
            Ok(()) => File::open(home)
                .and_then(|f| f.sync_all())
                .map_err(|_| storage())?,
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(_) => return Err(storage()),
        }
    }
    let metadata = match fs::symlink_metadata(&dir) {
        Ok(meta) => meta,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(storage()),
    };
    if !metadata.is_dir()
        || metadata.permissions().mode() & 0o077 != 0
        || metadata.uid() != nix::unistd::geteuid().as_raw()
    {
        return Err(storage());
    }
    Ok(Some(dir))
}

fn ids(home: &Path) -> Result<Vec<String>> {
    let Some(dir) = directory(home, false)? else {
        return Ok(Vec::new());
    };
    let mut ids = Vec::new();
    for (count, entry) in fs::read_dir(dir).map_err(|_| storage())?.enumerate() {
        if count >= 4096 {
            return Err(error(
                "capacity",
                "draft directory exceeds the inventory budget",
            ));
        }
        let entry = entry.map_err(|_| storage())?;
        let name = entry.file_name();
        if let Some(id) = name
            .to_str()
            .and_then(|name| name.strip_suffix(".json"))
            .filter(|id| crate::start_status::valid_request(id))
        {
            ids.push(id.to_owned());
        }
    }
    Ok(ids)
}

fn put(home: &Path, draft: &Draft) -> Result<()> {
    let dir = directory(home, true)?.ok_or_else(storage)?;
    let mut temporary = tempfile::NamedTempFile::new_in(&dir).map_err(|_| storage())?;
    serde_json::to_writer(&mut temporary, draft).map_err(|_| storage())?;
    temporary.write_all(b"\n").map_err(|_| storage())?;
    temporary.as_file().sync_all().map_err(|_| storage())?;
    temporary
        .persist(file(home, &draft.id))
        .map_err(|_| storage())?;
    File::open(dir)
        .and_then(|file| file.sync_all())
        .map_err(|_| storage())
}

fn remove(home: &Path, id: &str) -> Result<()> {
    let dir = directory(home, false)?.ok_or_else(storage)?;
    fs::remove_file(file(home, id)).map_err(|_| storage())?;
    File::open(dir)
        .and_then(|file| file.sync_all())
        .map_err(|_| storage())
}

impl Frontiers {
    fn idle(&self, id: &str) -> Result<()> {
        if self.starting.contains(id) {
            return Err(error("draft_starting", "draft is being sent"));
        }
        Ok(())
    }

    fn alive(&self, draft: &Draft) -> bool {
        self.beats
            .get(&draft.id)
            .is_some_and(|(owner, at)| Some(owner) == draft.owner.as_ref() && at.elapsed() < STALE)
    }

    fn beat(&mut self, id: &str, owner: &str) {
        self.beats.retain(|_, (_, at)| at.elapsed() < STALE);
        self.beats.insert(id.into(), (owner.into(), Instant::now()));
    }

    fn view(&self, draft: &Draft) -> Result<Value> {
        let mut value = serde_json::to_value(draft).map_err(|_| storage())?;
        value["ownerAlive"] = json!(self.alive(draft));
        Ok(value)
    }

    fn meta(&self, draft: &Draft) -> Result<Value> {
        Ok(json!({
            "id": draft.id, "rev": draft.rev, "owner": draft.owner, "updatedAt": draft.updated_at,
            "ownerAlive": self.alive(draft),
            "bytes": serde_json::to_vec(&draft.data).map_err(|_| storage())?.len(),
        }))
    }

    fn authorize(&self, draft: &Draft, owner: &str) -> Result<()> {
        if draft
            .owner
            .as_deref()
            .is_some_and(|current| current != owner)
            && self.alive(draft)
        {
            return Err(owned());
        }
        Ok(())
    }
}

impl Gate {
    pub(crate) fn begin(
        self: &Arc<Self>,
        home: &Path,
        request: &str,
        claim: Option<&Value>,
    ) -> Result<Lease> {
        let stamp = claim
            .map(|claim| {
                let claimed = id(&claim["id"])?;
                if claimed != request {
                    return Err(invalid());
                }
                Ok((revision(&claim["rev"])?, owner(&claim["owner"])?))
            })
            .transpose()?;
        let mut frontier = self.0.lock().map_err(|_| storage())?;
        frontier.idle(request)?;
        let draft = get(home, request)?;
        let replay = receipt_in_flight_or_sent(home, request)?;
        match (&draft, stamp) {
            (Some(draft), Some((rev, owner))) => {
                if draft.rev != rev {
                    return Err(conflict());
                }
                if draft.owner.as_deref() != Some(owner) {
                    return Err(owned());
                }
            }
            (Some(_), None) => return Err(conflict()),
            (None, Some(_)) if !replay => return Err(conflict()),
            _ => {}
        }
        frontier.starting.insert(request.to_owned());
        Ok(Lease {
            gate: self.clone(),
            id: request.to_owned(),
            draft,
        })
    }
}

impl Lease {
    pub(crate) fn consume(&self, home: &Path) -> Result<()> {
        let mut frontier = self.gate.0.lock().map_err(|_| storage())?;
        let Some(expected) = &self.draft else {
            return Ok(());
        };
        if get(home, &self.id)?.as_ref() == Some(expected) {
            remove(home, &self.id)?;
            frontier.beats.remove(&self.id);
        }
        Ok(())
    }
}

pub(crate) async fn execute(
    state: Arc<State>,
    method: &str,
    params: Value,
) -> Result<Box<RawValue>> {
    let method = method.to_owned();
    let job = state.host_jobs.track();
    tokio::task::spawn_blocking(move || {
        let _job = job;
        let home = &state.home;
        let mut frontier = state
            .session_commands
            .drafts
            .0
            .lock()
            .map_err(|_| storage())?;
        if method == "draft.list" {
            let offset = params["offset"].as_u64().unwrap_or(0) as usize;
            let limit = params["limit"].as_u64().unwrap_or(50).clamp(1, 100) as usize;
            let mut rows = Vec::new();
            for id in ids(home)? {
                if let Ok(Some(row)) = get(home, &id) {
                    rows.push(frontier.meta(&row)?);
                }
            }
            rows.sort_by(|a, b| {
                b["updatedAt"]
                    .as_str()
                    .cmp(&a["updatedAt"].as_str())
                    .then_with(|| a["id"].as_str().cmp(&b["id"].as_str()))
            });
            let total = rows.len();
            let drafts = rows
                .into_iter()
                .skip(offset)
                .take(limit)
                .collect::<Vec<_>>();
            return raw(json!({"drafts": drafts, "total": total, "staleMs": STALE.as_millis()}));
        }
        if method == "draft.touch" {
            let owner = owner(&params["owner"])?;
            let mut touched = 0;
            let list = params["ids"]
                .as_array()
                .filter(|list| list.len() <= MAX_DRAFTS * 2)
                .ok_or_else(invalid)?;
            for item in list {
                if let Ok(id) = id(item)
                    && get(home, id)?.is_some_and(|draft| draft.owner.as_deref() == Some(owner))
                {
                    frontier.beat(id, owner);
                    touched += 1;
                }
            }
            return raw(json!({"touched": touched}));
        }
        let id = id(&params["id"])?;
        if method != "draft.get" {
            frontier.idle(id)?;
        }
        let existing = get(home, id)?;
        match method.as_str() {
            "draft.get" => {
                raw(json!({"draft":frontier.view(existing.as_ref().ok_or_else(missing)?)?}))
            }
            "draft.put" | "draft.claim" => {
                let owner = owner(&params["owner"])?;
                let rev = existing.as_ref().map_or(0, |row| row.rev);
                let data = if method == "draft.put" {
                    let data = &params["data"];
                    if !data.is_object()
                        || serde_json::to_vec(data).map_err(|_| invalid())?.len() > MAX_DATA
                    {
                        return Err(invalid());
                    }
                    if revision(&params["baseRev"])? != rev {
                        return Err(conflict());
                    }
                    if let Some(row) = &existing {
                        if params["force"] != true {
                            frontier.authorize(row, owner)?
                        }
                    } else {
                        // A delayed baseRev=0 save must not restore a draft
                        // after its prompt was sent or delivery became uncertain.
                        if receipt_in_flight_or_sent(home, id)? {
                            return Err(conflict());
                        }
                        if ids(home)?.len() >= MAX_DRAFTS {
                            return Err(error("capacity", "draft store is full"));
                        }
                    }
                    data.clone()
                } else {
                    existing.ok_or_else(missing)?.data
                };
                let draft = Draft {
                    id: id.into(),
                    rev: rev
                        .checked_add(1)
                        .filter(|rev| *rev <= crate::journal::MAX_EVENT_ID)
                        .ok_or_else(invalid)?,
                    owner: Some(owner.into()),
                    updated_at: now(),
                    data,
                };
                put(home, &draft)?;
                frontier.beat(id, owner);
                raw(json!({"draft":frontier.view(&draft)?}))
            }
            "draft.remove" => {
                let Some(row) = &existing else {
                    release_reservation(&state, id)?;
                    return raw(json!({"removed":false}));
                };
                if let Some(current) = params.get("owner") {
                    frontier.authorize(row, owner(current)?)?
                }
                remove(home, id)?;
                frontier.beats.remove(id);
                release_reservation(&state, id)?;
                raw(json!({"removed":true}))
            }
            _ => Err(invalid()),
        }
    })
    .await
    .map_err(|_| storage())?
}

fn release_reservation(state: &State, id: &str) -> Result<()> {
    // Metadata registration also acquires the store before advancing a receipt.
    let _guard = state.store.lock().map_err(|_| storage())?;
    crate::start_status::remove_reservation(&state.home, id).map_err(|_| storage())
}
