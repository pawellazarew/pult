//! Draft folder inspection. Returned identities are evidence of what the
//! client saw, never permission to dispatch or proof of recorded consent.
use crate::State;
use crate::claude_settings::Settings;
use crate::registry::owner_private_file::{Policy, read};
use crate::session_runtime_api::{Result, error, invalid, raw};
use serde::Serialize;
use serde_json::{Map, Value, json, value::RawValue};
use std::collections::BTreeMap;
use std::ffi::OsStr;
use std::fs::{self, File};
use std::io::Write;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;

// Node writes at most 500 ordinary entries. Allow sizable paths and preserve
// the read-only fallback for legacy, malformed or oversized preference files.
const MAX_FOLDERS_BYTES: u64 = 8 * 1024 * 1024;
const MAX_FOLDER_HISTORY: usize = 500;

pub(crate) const METHODS: &[&str] = &[
    "folders.list",
    "folders.recent",
    "folders.forget",
    "folders.clearHistory",
];

fn folder_bytes(
    home: &Path,
) -> std::result::Result<Option<Vec<u8>>, crate::registry::owner_private_file::ReadError> {
    read(
        home,
        Path::new("folders.json"),
        MAX_FOLDERS_BYTES,
        Policy {
            private_config: true,
        },
    )
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Folder {
    pub(crate) cwd: PathBuf,
    device: u64,
    inode: u64,
    stamp: Stamp,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
pub(crate) struct Stamp {
    key: String,
    dev: String,
    ino: String,
}

impl Stamp {
    pub(crate) fn parse(value: &Value) -> Option<Self> {
        Some(Self {
            key: value["key"].as_str()?.into(),
            dev: value["dev"].as_str()?.into(),
            ino: value["ino"].as_str()?.into(),
        })
    }

    fn from_metadata(path: &Path, data: &fs::Metadata) -> Option<Self> {
        Some(Self {
            key: path.to_str()?.into(),
            dev: data.dev().to_string(),
            ino: data.ino().to_string(),
        })
    }
}

fn main_repo(path: &Path) -> Option<PathBuf> {
    let marker = path.join(".git");
    let pointer = crate::memory_project::small_file(&marker).ok()?;
    let gitdir = pointer.lines().find_map(|line| {
        let path = line.strip_prefix("gitdir:")?.trim_matches([' ', '\t']);
        (!path.is_empty()).then_some(path)
    })?;
    let gitdir = crate::host_paths::lexical_absolute(&path.join(gitdir))
        .canonicalize()
        .ok()?;
    let common = crate::memory_project::linked_worktree_common(&gitdir, &marker).ok()?;
    if common.file_name() == Some(OsStr::new(".git")) {
        common.parent().map(Path::to_owned)
    } else {
        Some(common)
    }
}

impl Folder {
    pub(crate) fn inspect(path: &Path, map_worktree: bool) -> Option<Self> {
        let cwd = path.canonicalize().ok()?;
        let data = fs::metadata(&cwd).ok()?;
        if !data.is_dir() {
            return None;
        }
        let stamp = if map_worktree && let Some(repo) = main_repo(&cwd) {
            let metadata = fs::metadata(&repo).ok()?;
            if !metadata.is_dir() {
                return None;
            }
            Stamp::from_metadata(&repo, &metadata)?
        } else {
            Stamp::from_metadata(&cwd, &data)?
        };
        Some(Self {
            cwd,
            device: data.dev(),
            inode: data.ino(),
            stamp,
        })
    }

    pub(crate) fn matches(&self, stamp: &Stamp) -> bool {
        &self.stamp == stamp
    }

    fn recall(&self, home: &Path, display: &Path) -> Value {
        let mut view = json!(self.stamp);
        view["display"] = json!(crate::host_paths::lexical_absolute(display));
        let mapped = self.cwd != Path::new(&self.stamp.key);
        if mapped {
            view["mapped"] = json!(true);
        }
        let stored = folder_bytes(home)
            .ok()
            .flatten()
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok());
        let Some(stored) = stored else {
            return view;
        };
        let row = &stored["folders"][&self.stamp.key];
        let (Some(dev), Some(ino)) = (row["dev"].as_str(), row["ino"].as_str()) else {
            return view;
        };
        let access = known_access(row);
        if dev != self.stamp.dev || ino != self.stamp.ino {
            if access.is_some() {
                view["changed"] = json!(true);
            }
            return view;
        }
        if let Some(access) =
            access.filter(|access| !mapped || !matches!(*access, "full" | "inherit"))
        {
            view["access"] = json!(access);
            copy_date(&mut view, row, "accessSetAt");
        }
        copy_date(&mut view, row, "lastUsedAt");
        view
    }
}

fn copy_date(view: &mut Value, row: &Value, key: &str) {
    if let Some(date) = row[key]
        .as_str()
        .filter(|text| crate::session_model::date_millis(text).is_some())
    {
        view[key] = json!(date);
    }
}

/// A start may remember only the exact folder incarnation it originally saw.
pub(crate) struct RememberAccess {
    path: PathBuf,
    folder: Folder,
    approval: String,
    provider: crate::turn_snapshot::Provider,
    consent_rev: Option<u64>,
}

impl RememberAccess {
    pub(crate) fn capture(params: &Value) -> Option<Self> {
        use crate::turn_snapshot::Provider;
        if params["scope"] == "general" || params["approvalOrigin"] != "explicit" {
            return None;
        }
        let approval = params["approval"].as_str()?;
        if !matches!(
            approval,
            "read-only" | "ask" | "workspace" | "full" | "inherit"
        ) {
            return None;
        }
        let is_wide = matches!(approval, "full" | "inherit");
        if params["origin"] == "link" && is_wide {
            return None;
        }
        let path = PathBuf::from(params["cwd"].as_str()?);
        if !path.is_absolute() {
            return None;
        }
        let folder = Folder::inspect(&path, true)?;
        if is_wide && Path::new(&folder.stamp.key) != folder.cwd {
            return None;
        }
        if let Some(stamp) = params.get("folder")
            && !Stamp::parse(stamp).is_some_and(|stamp| folder.matches(&stamp))
        {
            return None;
        }
        let provider = match params["kind"].as_str() {
            Some("codex") => Provider::Codex,
            Some("zcode") => Provider::Zcode,
            _ => Provider::Claude,
        };
        Some(Self {
            path,
            folder,
            approval: approval.into(),
            provider,
            consent_rev: params["consentRev"].as_u64(),
        })
    }

    pub(crate) fn save(self, state: &State) -> anyhow::Result<()> {
        let home = &state.home;
        let _owner = state
            .session_commands
            .folder_access
            .lock()
            .map_err(|_| anyhow::anyhow!("folder store lock"))?;
        if Folder::inspect(&self.path, true).as_ref() != Some(&self.folder) {
            return Ok(());
        }
        let full = self.approval == "full"
            || self.approval == "inherit"
                && settings(home, state.test_mode)
                    .map_err(|_| anyhow::anyhow!("Claude settings are unavailable"))?
                    .effective_mode(&self.folder.cwd, None)
                    .map_err(|_| anyhow::anyhow!("Claude settings are unavailable"))?
                    == "bypassPermissions";
        if full {
            let consent = crate::runtime_state::consent(state)
                .map_err(|_| anyhow::anyhow!("consent is unavailable"))?;
            let facts = consent
                .lock()
                .map_err(|_| anyhow::anyhow!("consent lock"))?
                .read()?
                .facts();
            if !facts.covers(self.provider) || self.consent_rev.is_some_and(|rev| rev != facts.rev)
            {
                return Ok(());
            }
        }
        let mut document = FolderDocument::load(home)?;
        let records = document.rows_mut();
        let key = self.folder.stamp.key;
        let mut record = records
            .remove(&key)
            .filter(|row| {
                row["dev"] == self.folder.stamp.dev && row["ino"] == self.folder.stamp.ino
            })
            .unwrap_or_else(|| json!({}));
        let time = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        record["display"] = json!(crate::host_paths::lexical_absolute(&self.path));
        record["dev"] = json!(self.folder.stamp.dev);
        record["ino"] = json!(self.folder.stamp.ino);
        record["access"] = json!(self.approval);
        record["accessSetAt"] = json!(time);
        record["lastUsedAt"] = json!(time);
        records.insert(key, record);
        let excess = records.len().saturating_sub(MAX_FOLDER_HISTORY);
        if excess != 0 {
            let mut plain: Vec<_> = records
                .iter()
                .filter(|(_, row)| row["access"].as_str().is_none())
                .map(|(key, row)| (row["lastUsedAt"].as_str().unwrap_or_default(), key))
                .collect();
            plain.sort_unstable();
            let remove: Vec<_> = plain
                .into_iter()
                .take(excess)
                .map(|(_, key)| key.clone())
                .collect();
            for key in remove {
                records.remove(&key);
            }
        }
        document.commit(home)
    }
}

struct FolderDocument {
    previous: Option<Vec<u8>>,
    value: Value,
}

impl FolderDocument {
    fn load(home: &Path) -> anyhow::Result<Self> {
        let previous = folder_bytes(home)?;
        let value = if let Some(bytes) = &previous {
            serde_json::from_slice::<Value>(bytes)?
        } else {
            json!({"version":1,"rev":0,"folders":{}})
        };
        anyhow::ensure!(
            value["version"] == 1 && value["folders"].is_object(),
            "folder store profile changed"
        );
        Ok(Self { previous, value })
    }

    fn rows(&self) -> &Map<String, Value> {
        self.value["folders"]
            .as_object()
            .expect("validated folder store")
    }

    fn rows_mut(&mut self) -> &mut Map<String, Value> {
        self.value["folders"]
            .as_object_mut()
            .expect("validated folder store")
    }

    fn commit(mut self, home: &Path) -> anyhow::Result<()> {
        let rev = self.value["rev"].as_u64().unwrap_or(0);
        anyhow::ensure!(
            rev < crate::journal::MAX_EVENT_ID,
            "folder store revision exhausted"
        );
        self.value["rev"] = json!(rev + 1);
        let bytes = serde_json::to_vec(&self.value)?;
        anyhow::ensure!(
            (bytes.len() as u64) < MAX_FOLDERS_BYTES,
            "folder store capacity"
        );
        let mut temporary = tempfile::NamedTempFile::new_in(home)?;
        temporary.write_all(&bytes)?;
        temporary.write_all(b"\n")?;
        temporary.as_file().sync_all()?;
        anyhow::ensure!(
            folder_bytes(home)? == self.previous,
            "folder store changed before commit"
        );
        temporary.persist(home.join("folders.json"))?;
        File::open(home)?.sync_all()?;
        Ok(())
    }
}

fn absolute_text(value: &Value) -> Option<&str> {
    value
        .as_str()
        .filter(|s| Path::new(s).is_absolute() && !s.contains('\0'))
}

fn known_access(row: &Value) -> Option<&str> {
    row["access"].as_str().filter(|access| {
        matches!(
            *access,
            "read-only" | "ask" | "workspace" | "full" | "inherit"
        )
    })
}

fn entry(key: &str, row: &Value) -> Option<Value> {
    if !Path::new(key).is_absolute() || key.contains('\0') {
        return None;
    }
    let display = absolute_text(&row["display"]).unwrap_or(key);
    let mut result = json!({"key": key, "display": display, "dev": row["dev"].as_str()?, "ino": row["ino"].as_str()?});
    copy_date(&mut result, row, "lastUsedAt");
    if let Some(access) = known_access(row) {
        result["access"] = json!(access);
        copy_date(&mut result, row, "accessSetAt");
    }
    Some(result)
}

fn forget(document: &mut FolderDocument, path: &Path) -> bool {
    let identity = Folder::inspect(path, true).map(|folder| folder.stamp.key);
    let fallback = crate::host_paths::lexical_absolute(path);
    let key = identity.or_else(|| {
        let path = fallback.to_str()?;
        let rows = document.rows();
        if rows.contains_key(path) {
            Some(path.to_owned())
        } else {
            rows.iter()
                .find(|(key, row)| entry(key, row).is_some_and(|p| p["display"] == path))
                .map(|(key, _)| key.to_owned())
        }
    });
    let Some(key) = key else {
        return false;
    };
    if document
        .rows()
        .get(&key)
        .and_then(|row| entry(&key, row))
        .is_none()
    {
        return false;
    }
    document.rows_mut().remove(&key).is_some()
}

fn clear_history(document: &mut FolderDocument) -> usize {
    let mut cleared = 0;
    document.rows_mut().retain(|key, row| {
        if entry(key, row).is_none() {
            return true;
        }
        // Keep unknown future access values even though we cannot offer them.
        if row.get("access").is_some() && !row["access"].is_null() {
            if row
                .as_object_mut()
                .is_some_and(|row| row.remove("lastUsedAt").is_some())
            {
                cleared += 1;
            }
            true
        } else {
            cleared += 1;
            false
        }
    });
    cleared
}

fn valid_recent(state: &State, folder: &Folder) -> bool {
    let key = Path::new(&folder.stamp.key);
    !key.starts_with(state.home.join("conversations"))
        && crate::host_paths::covers_pult_home(key, &state.home).is_ok_and(|covers| !covers)
}

fn recent(state: &State, doc: &FolderDocument, limit: usize) -> Result<Value> {
    let records = {
        let registry = state
            .registry
            .lock()
            .map_err(|_| error("storage_unavailable", "session registry is unavailable"))?;
        registry
            .records()
            .iter()
            .filter(|record| {
                !crate::owner_trust::yes(record, "archived")
                    && record.scalar("scope").as_deref() != Some("general")
            })
            .filter_map(|record| {
                let worktree = record
                    .get("worktree")
                    .and_then(|value| crate::history::Fields::parse(value).ok());
                let path = worktree
                    .as_ref()
                    .and_then(|fields| fields.get("repo"))
                    .and_then(|value| serde_json::from_str::<String>(value.get()).ok())
                    .or_else(|| record.scalar("cwd"))?;
                Some((
                    path,
                    record
                        .scalar("lastTurnAt")
                        .or_else(|| record.scalar("createdAt"))?,
                ))
            })
            .collect::<Vec<_>>()
    };
    let mut candidates: BTreeMap<String, Value> = BTreeMap::new();
    let mut add = |folder: Folder, display: &Path, at: &str, source: &str, access: Option<&str>| {
        if !valid_recent(state, &folder) {
            return;
        }
        let key = folder.stamp.key;
        let existing = candidates.get(&key);
        let previous_access = existing.and_then(known_access);
        if existing
            .and_then(|row| row["at"].as_str())
            .is_some_and(|old| old >= at)
        {
            if previous_access.is_none()
                && let Some(access) = access
            {
                candidates.get_mut(&key).expect("existing candidate")["access"] = json!(access);
            }
            return;
        }
        let mut row =
            json!({"path":crate::host_paths::lexical_absolute(display), "at":at, "source":source});
        if let Some(access) = access.or(previous_access) {
            row["access"] = json!(access);
        }
        candidates.insert(key, row);
    };
    let mut history: Vec<_> = doc
        .rows()
        .iter()
        .filter_map(|(key, row)| entry(key, row))
        .filter(|row| row["lastUsedAt"].is_string())
        .collect();
    history.sort_by(|a, b| b["lastUsedAt"].as_str().cmp(&a["lastUsedAt"].as_str()));
    let mut found = 0;
    for row in history {
        if found >= limit * 2 {
            break;
        }
        let key = Path::new(row["key"].as_str().expect("folder key"));
        let Some(folder) = Folder::inspect(key, false) else {
            continue;
        };
        if row["dev"] != folder.stamp.dev || row["ino"] != folder.stamp.ino {
            continue;
        }
        let display = Path::new(row["display"].as_str().expect("folder display"));
        let display =
            if Folder::inspect(display, true).is_some_and(|target| target.stamp == folder.stamp) {
                display
            } else {
                key
            };
        add(
            folder,
            display,
            row["lastUsedAt"].as_str().expect("folder date"),
            "pult",
            known_access(&row),
        );
        found += 1;
    }
    for (cwd, at) in records {
        let path = Path::new(&cwd);
        if path.is_absolute()
            && let Some(folder) = Folder::inspect(path, true)
        {
            add(folder, path, &at, "pult", None);
        }
    }
    for recent in crate::folder_provider_history::read(&state.home, state.test_mode) {
        let path = Path::new(&recent.cwd);
        if let Some(folder) = Folder::inspect(path, true) {
            add(folder, path, &recent.at, recent.source, None);
        }
    }
    let mut folders: Vec<_> = candidates.into_values().collect();
    folders.sort_by(|a, b| b["at"].as_str().cmp(&a["at"].as_str()));
    folders.truncate(limit);
    Ok(json!({"folders":folders}))
}

pub(crate) fn manage(
    state: Arc<State>,
    method: &str,
    params: Value,
) -> crate::turn_driver::Task<Result<Box<RawValue>>> {
    let method = method.to_owned();
    Box::pin(async move {
        crate::session_runtime_api::diagnostic_available(&state)?;
        let job = state.host_jobs.track();
        tokio::task::spawn_blocking(move || {
            let _job = job;
            let file_error = || error("storage_unavailable", "folder store is unavailable");
            match method.as_str() {
                "folders.list" | "folders.recent" => {
                    let doc = FolderDocument::load(&state.home).map_err(|_| file_error())?;
                    if method == "folders.list" {
                        let folders = doc
                            .rows()
                            .iter()
                            .filter_map(|(key, row)| entry(key, row))
                            .collect::<Vec<_>>();
                        return raw(json!({"folders":folders}));
                    }
                    let limit = params["limit"]
                        .as_f64()
                        .unwrap_or(8.0)
                        .floor()
                        .clamp(1.0, 20.0) as usize;
                    raw(recent(&state, &doc, limit)?)
                }
                "folders.forget" | "folders.clearHistory" => {
                    let _owner = state
                        .session_commands
                        .folder_access
                        .lock()
                        .map_err(|_| file_error())?;
                    let mut doc = FolderDocument::load(&state.home).map_err(|_| file_error())?;
                    let (changed, response) = if method == "folders.forget" {
                        let path = absolute_text(&params["path"]).ok_or_else(invalid)?;
                        let forgotten = forget(&mut doc, Path::new(path));
                        (forgotten, json!({"forgotten":forgotten}))
                    } else {
                        let cleared = clear_history(&mut doc);
                        (cleared != 0, json!({"cleared":cleared}))
                    };
                    if changed {
                        doc.commit(&state.home).map_err(|_| file_error())?;
                    }
                    raw(response)
                }
                _ => Err(invalid()),
            }
        })
        .await
        .map_err(|_| error("internal", "folder command failed"))?
    })
}

pub(crate) fn settings(home: &Path, test: bool) -> Result<Settings> {
    if test {
        return Ok(Settings::test_fixture(home));
    }
    let child_home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .ok_or_else(|| error("provider_unavailable", "Claude settings are unavailable"))?;
    Settings::new(&child_home, Settings::managed_directory())
        .map_err(|_| error("provider_unavailable", "Claude settings are unavailable"))
}

pub(crate) async fn execute(state: Arc<State>, params: Value) -> Result<Box<RawValue>> {
    let cwd = params["cwd"]
        .as_str()
        .filter(|cwd| Path::new(cwd).is_absolute() && !cwd.contains('\0'))
        .ok_or_else(invalid)?
        .to_owned();
    let worktree = params["worktree"] == true;
    let job = state.host_jobs.track();
    tokio::task::spawn_blocking(move || {
        let _job = job;
        let path = Path::new(&cwd);
        if !fs::metadata(path).is_ok_and(|data| data.is_dir()) {
            return raw(json!({"cwd": cwd, "ok": false, "refusal": "missing"}));
        }
        let mode = settings(&state.home, state.test_mode)?
            .effective_mode(&crate::host_paths::lexical_absolute(path), None)
            .map_err(|_| error("provider_unavailable", "Claude settings are unavailable"))?;
        let folder = Folder::inspect(path, true).map(|folder| folder.recall(&state.home, path));
        let covers = !worktree
            && crate::host_paths::covers_pult_home(path, &state.home).map_err(|_| invalid())?;
        if covers {
            raw(json!({
                "cwd": cwd, "ok": false, "refusal": "covers_pult_home",
                "home": state.home, "folder": folder, "inheritMode": mode
            }))
        } else {
            raw(json!({"cwd": cwd, "ok": true, "folder": folder, "inheritMode": mode}))
        }
    })
    .await
    .map_err(|_| error("internal", "folder inspection failed"))?
}
