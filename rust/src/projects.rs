//! Pinned folders in the shared Node/Rust projects.json format.
use crate::{State, host_paths::lexical_absolute, session_api::ApiError, session_live::Status};
use anyhow::{Context, Result, ensure};
use chrono::{SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    fs::{self, File},
    io::Write,
    path::Path,
    sync::Arc,
};

use crate::registry::owner_private_file;

const FILE: &str = "projects.json";
const LIMIT: usize = 200;
// Larger than the RPC budget because the disk representation includes formatting.
const FILE_LIMIT: u64 = 2 * 1024 * 1024;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Project {
    path: String,
    added_at: String,
}

#[derive(Serialize)]
struct Document {
    version: u32,
    projects: Vec<Project>,
}

#[derive(Deserialize)]
struct Stored {
    projects: Vec<Value>,
}

fn read(home: &Path) -> Result<Option<Vec<u8>>> {
    Ok(owner_private_file::read(
        home,
        Path::new(FILE),
        FILE_LIMIT,
        owner_private_file::Policy {
            private_config: true,
        },
    )?)
}

fn projects(bytes: Option<&[u8]>) -> Result<Vec<Project>> {
    let Some(bytes) = bytes else {
        return Ok(Vec::new());
    };
    // Leave an unreadable file in place so a later write cannot discard it.
    let stored: Stored = serde_json::from_slice(bytes).context("invalid projects.json")?;
    let mut seen = HashSet::new();
    Ok(stored
        .projects
        .iter()
        .filter_map(|item| {
            let path = item["path"].as_str()?;
            if !Path::new(path).is_absolute() || path.contains('\0') || !seen.insert(path) {
                return None;
            }
            Some(Project {
                path: path.to_owned(),
                added_at: item["addedAt"]
                    .as_str()
                    .unwrap_or("1970-01-01T00:00:00.000Z")
                    .to_owned(),
            })
        })
        .take(LIMIT)
        .collect())
}

fn save(home: &Path, before: Option<&[u8]>, projects: Vec<Project>) -> Result<()> {
    let data = serde_json::to_vec(&Document {
        version: 1,
        projects,
    })?;
    ensure!(
        data.len() < crate::MAX_LINE - 1024,
        "project list exceeds the response budget"
    );
    let mut temp = tempfile::NamedTempFile::new_in(home)?;
    temp.write_all(&data)?;
    temp.write_all(b"\n")?;
    temp.as_file().sync_all()?;
    ensure!(
        read(home)?.as_deref() == before,
        "projects.json changed during update"
    );
    temp.persist(home.join(FILE))?;
    File::open(home)?.sync_all()?;
    Ok(())
}

fn error(code: &'static str, message: impl Into<String>) -> ApiError {
    ApiError {
        code,
        message: message.into(),
    }
}

fn invalid(message: impl Into<String>) -> ApiError {
    error("invalid_params", message)
}

fn storage(_: impl std::fmt::Display) -> ApiError {
    error(
        "internal",
        "project storage is unavailable; inspect the current state before retrying",
    )
}

fn archive(state: &State, path: &Path, names: &[String]) -> Result<Vec<String>, ApiError> {
    if names.is_empty() {
        return Ok(Vec::new());
    }
    let canonical = fs::canonicalize(path).ok();
    let store = state.store.lock().map_err(storage)?;
    let mut registry = state.registry.lock().map_err(storage)?;
    let mut guards = Vec::new();
    let mut seen = HashSet::new();
    for name in names {
        if !seen.insert(name) {
            continue;
        }
        let record = registry
            .find(name)
            .ok_or_else(|| error("not_found", format!("session {name} not found")))?;
        let worktree = record
            .get("worktree")
            .and_then(|raw| serde_json::from_str::<Value>(raw.get()).ok());
        let cwd = worktree
            .as_ref()
            .and_then(|tree| tree["repo"].as_str().map(str::to_owned))
            .or_else(|| record.scalar("cwd"))
            .ok_or_else(|| storage("invalid session folder"))?;
        let cwd = lexical_absolute(Path::new(&cwd));
        let under_canonical_root = canonical.as_ref().is_some_and(|root| cwd.starts_with(root));
        if !cwd.starts_with(path) && !under_canonical_root {
            return Err(invalid(format!(
                "session {name} is outside the project folder"
            )));
        }

        let key =
            crate::session_runtime_api::key(record).map_err(|_| storage("invalid session key"))?;
        let busy_status = state
            .live_sessions
            .lock()
            .map_err(storage)?
            .view(&key)
            .is_some_and(|view| view.status == Status::Working || view.status.needs_human());
        let queued = record
            .get("queue")
            .and_then(|queue| {
                serde_json::from_str::<Vec<Box<serde_json::value::RawValue>>>(queue.get()).ok()
            })
            .is_some_and(|queue| !queue.is_empty());
        let active = state
            .driver
            .get()
            .is_some_and(|driver| driver.active_ticket(&key).is_some());
        if busy_status
            || queued
            || active
            || crate::runtime_state::busy(state, &key)
            || !crate::permission_state::list(state, Some(name)).is_empty()
        {
            return Err(invalid(format!(
                "stop session {name} and clear its queue first"
            )));
        }
        guards.push(
            state
                .session_commands
                .reserve(name, false)
                .map_err(|_| invalid(format!("session {name} has a pending command")))?,
        );
    }
    let result = registry.archive_many(names);
    let poisoned = registry.write_poisoned();
    drop(registry);
    drop(store);
    if poisoned {
        state.execution_storage_failed();
    }
    let archived = result.map_err(storage)?;
    if let Ok(mut contexts) = state.session_memory.lock() {
        for name in &archived {
            contexts.revoke(name);
        }
    }
    Ok(archived)
}

pub(crate) async fn execute(
    state: Arc<State>,
    method: &str,
    params: Value,
) -> Result<Value, ApiError> {
    let job = state.host_jobs.track();
    let method = method.to_owned();
    tokio::task::spawn_blocking(move || {
        let _job = job;
        let _guard = state.projects.lock().map_err(storage)?;
        let before = read(&state.home).map_err(storage)?;
        let mut items = projects(before.as_deref()).map_err(storage)?;
        if method == "project.list" {
            let projects: Vec<_> = items
                .into_iter()
                .map(|project| {
                    let canonical = fs::canonicalize(&project.path).ok();
                    let mut public = json!(project);
                    if let Some(canonical) = canonical.as_deref().and_then(Path::to_str)
                        && canonical != project.path
                    {
                        public["canonicalPath"] = json!(canonical);
                    }
                    public
                })
                .collect();
            return Ok(json!({ "projects": projects }));
        }

        let path = params["path"].as_str().unwrap_or_default();
        let absolute = Path::new(path).is_absolute() && !path.contains('\0');
        if method == "project.remove" && params.get("sessions").is_none() && !absolute {
            return Ok(json!({ "removed": false }));
        }
        if !absolute {
            return Err(invalid("an absolute project folder is required"));
        }
        let path = lexical_absolute(Path::new(path));
        if method == "project.add" {
            let info = fs::metadata(&path)
                .map_err(|_| error("not_found", "project folder does not exist"))?;
            if !info.is_dir() {
                return Err(invalid("project path is not a folder"));
            }
            if let Some(project) = items
                .iter()
                .find(|item| std::ffi::OsStr::new(&item.path) == path.as_os_str())
            {
                return Ok(json!(project));
            }
            if items.len() >= LIMIT {
                return Err(invalid("project limit reached (200)"));
            }
            let project = Project {
                path: path
                    .to_str()
                    .context("invalid project path")
                    .map_err(storage)?
                    .to_owned(),
                added_at: Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
            };
            let result = json!(project);
            items.push(project);
            save(&state.home, before.as_deref(), items).map_err(storage)?;
            return Ok(result);
        }

        let archived = params
            .get("sessions")
            .map(|sessions| {
                let names: Vec<String> =
                    serde_json::from_value(sessions.clone()).map_err(|_| {
                        invalid("project.remove sessions must be a list of session names")
                    })?;
                archive(&state, &path, &names)
            })
            .transpose()?;
        let count = items.len();
        items.retain(|item| std::ffi::OsStr::new(&item.path) != path.as_os_str());
        let removed = items.len() != count;
        // Session archival is idempotent when a retry is needed between the two files.
        if removed {
            save(&state.home, before.as_deref(), items).map_err(storage)?;
        }
        Ok(match archived {
            Some(names) => json!({ "removed": removed, "archived": names }),
            None => json!({ "removed": removed }),
        })
    })
    .await
    .map_err(storage)?
}
