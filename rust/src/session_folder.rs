//! Draft folder inspection. Returned identities are evidence of what the
//! client saw, never permission to dispatch or proof of recorded consent.
use crate::State;
use crate::claude_settings::Settings;
use crate::registry::owner_private_file::{Policy, read};
use crate::session_runtime_api::{Result, error, invalid, raw};
use serde::Serialize;
use serde_json::{Value, json, value::RawValue};
use std::ffi::OsStr;
use std::fs;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;

// Node writes at most 500 ordinary entries. Allow sizable paths and preserve
// the read-only fallback for legacy, malformed or oversized preference files.
const MAX_FOLDERS_BYTES: u64 = 8 * 1024 * 1024;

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
        let stored = read(
            home,
            Path::new("folders.json"),
            MAX_FOLDERS_BYTES,
            Policy {
                private_config: true,
            },
        )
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
        let access = row["access"].as_str().filter(|access| {
            matches!(
                *access,
                "read-only" | "ask" | "workspace" | "full" | "inherit"
            )
        });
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
