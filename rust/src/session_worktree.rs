//! Owned Git worktrees for request-ID starts. A private intent pins the source,
//! exact commit and deterministic destination before Git writes anything.
use crate::{
    session_runtime_api::{self as api, Error},
    start_status,
    worker_process::{Framing, Launch, Process},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::ffi::OsString;
use std::fs;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::time::Duration;

const MAX_OUTPUT: usize = 1024 * 1024;
static LANE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
pub(crate) async fn lock() -> tokio::sync::MutexGuard<'static, ()> {
    LANE.lock().await
}
fn invalid() -> Error {
    api::error(
        "invalid_params",
        "invalid Git worktree project, branch, base or path",
    )
}
fn changed() -> Error {
    api::error(
        "start_changed",
        "worktree no longer matches the recorded start",
    )
}
fn failed() -> Error {
    api::error("git_failed", "Git worktree could not be prepared")
}

#[derive(Clone, Debug)]
pub(crate) struct Request {
    pub id: String,
    pub name: String,
    pub source: PathBuf,
    pub source_identity: [u64; 2],
    pub branch: String,
    pub base: Option<String>,
    pub receipt: Value,
}
#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
enum Action {
    Created,
    CheckedOut,
    Reused,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Intent {
    source: PathBuf,
    source_identity: [u64; 2],
    repo: PathBuf,
    repo_identity: [u64; 2],
    common: PathBuf,
    common_identity: [u64; 2],
    path: PathBuf,
    branch: String,
    base: Option<String>,
    commit: String,
    action: Action,
}
pub(crate) struct Prepared {
    pub request: String,
    pub name: String,
    pub cwd: PathBuf,
    cwd_identity: [u64; 2],
    worktree_identity: [u64; 2],
    intent: Intent,
}
impl Prepared {
    pub(crate) fn matches(&self, source: &Path, branch: &str, base: Option<&str>) -> bool {
        self.intent.source == source
            && identity(&self.cwd).is_ok_and(|stamp| stamp == self.cwd_identity)
            && identity(&self.intent.path).is_ok_and(|stamp| stamp == self.worktree_identity)
            && identity(source).is_ok_and(|stamp| stamp == self.intent.source_identity)
            && identity(&self.intent.repo).is_ok_and(|stamp| stamp == self.intent.repo_identity)
            && identity(&self.intent.common).is_ok_and(|stamp| stamp == self.intent.common_identity)
            && self.intent.branch == branch
            && self.intent.base.as_deref() == base
    }
    pub(crate) fn info(&self) -> Value {
        json!({"path":self.intent.path,"repo":self.intent.repo,"branch":self.intent.branch})
    }
    pub(crate) fn action(&self) -> &'static str {
        match self.intent.action {
            Action::Created => "created",
            Action::CheckedOut => "checked-out",
            Action::Reused => "reused",
        }
    }
    pub(crate) fn base_ignored(&self) -> bool {
        self.intent.action != Action::Created && self.intent.base.is_some()
    }
}

pub(crate) fn saved_base(receipt: &Value, requested: Option<&str>) -> bool {
    receipt
        .get("worktreePlan")
        .and_then(|v| serde_json::from_value::<Intent>(v.clone()).ok())
        .is_some_and(|intent| intent.base.as_deref() == requested)
}
fn normal(value: &str) -> bool {
    !value.is_empty() && value.len() <= 4096 && !value.chars().any(char::is_control)
}
fn oid(value: &str) -> bool {
    matches!(value.len(), 40 | 64)
        && value
            .bytes()
            .all(|v| v.is_ascii_digit() || (b'a'..=b'f').contains(&v))
}
fn sha8(value: &str) -> String {
    format!("{:x}", Sha256::digest(value.as_bytes()))[..8].to_owned()
}
fn candidates(home: &Path, repo: &Path, branch: &str) -> Result<[PathBuf; 2], Error> {
    let path = repo.to_str().filter(|v| normal(v)).ok_or_else(invalid)?;
    let leaf = repo
        .file_name()
        .and_then(|v| v.to_str())
        .ok_or_else(invalid)?;
    let root = home
        .join("worktrees")
        .join(format!("{leaf}-{}", sha8(path)));
    let slug: String = branch
        .encode_utf16()
        .map(|unit| match unit {
            47 => '-',
            45..=46 | 48..=57 | 65..=90 | 95 | 97..=122 => {
                char::from_u32(u32::from(unit)).expect("ASCII")
            }
            _ => '_',
        })
        .collect();
    if slug.len() > 200 || !normal(&slug) || matches!(slug.as_str(), "." | "..") {
        return Err(invalid());
    }
    Ok([
        root.join(&slug),
        root.join(format!("{slug}-{}", sha8(branch))),
    ])
}

fn private_directory(path: &Path) -> Result<(), Error> {
    let metadata = fs::symlink_metadata(path).map_err(|_| invalid())?;
    if !metadata.is_dir()
        || metadata.uid() != nix::unistd::geteuid().as_raw()
        || metadata.permissions().mode() & 0o077 != 0
        || path.canonicalize().map_err(|_| invalid())? != path
    {
        return Err(invalid());
    }
    Ok(())
}
fn ensure_directory(path: &Path) -> Result<(), Error> {
    match fs::DirBuilder::new().mode(0o700).create(path) {
        Ok(()) => {
            fs::File::open(path.parent().ok_or_else(invalid)?)
                .and_then(|parent| parent.sync_all())
                .map_err(|_| api::storage())?;
        }
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(_) => return Err(api::storage()),
    }
    private_directory(path)
}
fn exists(path: &Path) -> Result<bool, Error> {
    match path.symlink_metadata() {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(_) => Err(invalid()),
    }
}
pub(crate) fn identity(path: &Path) -> Result<[u64; 2], Error> {
    let details = path.metadata().map_err(|_| invalid())?;
    if !details.is_dir() {
        return Err(invalid());
    }
    Ok([details.dev(), details.ino()])
}
fn canonical_directory(path: &Path) -> Result<PathBuf, Error> {
    let real = path.canonicalize().map_err(|_| invalid())?;
    if !real.is_dir() || !real.to_str().is_some_and(normal) {
        return Err(invalid());
    }
    Ok(real)
}

struct Git {
    holder: PathBuf,
    home: PathBuf,
}
impl Git {
    fn new(home: &Path) -> Result<Self, Error> {
        Ok(Self {
            holder: std::env::current_exe()
                .map_err(|_| failed())?
                .with_file_name("pult-worker-holder"),
            home: home.to_owned(),
        })
    }
    async fn run(&self, cwd: &Path, args: &[&str]) -> Result<(i32, String), Error> {
        // Host-reviewed absolute programs, literal options, no shell expansion
        // or process environment. An app launched from a Git hook cannot leak
        // another repository, index path, credential helper or external filter.
        let mut argv = [
            "GIT_CONFIG_NOSYSTEM=1",
            "GIT_CONFIG_GLOBAL=/dev/null",
            "GIT_ATTR_NOSYSTEM=1",
            "GIT_TERMINAL_PROMPT=0",
            "GIT_NO_LAZY_FETCH=1",
            "/usr/bin/git",
            "--no-optional-locks",
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "submodule.recurse=false",
            "-c",
            "protocol.allow=never",
            "-c",
            "core.quotePath=false",
        ]
        .into_iter()
        .map(OsString::from)
        .collect::<Vec<_>>();
        argv.extend(args.iter().map(OsString::from));
        let framing = Framing::raw_ndjson(MAX_OUTPUT, 128).map_err(|_| failed())?;
        let launch = Launch {
            holder: self.holder.clone(),
            program: "/usr/bin/env".into(),
            args: argv,
            cwd: cwd.to_owned(),
            env: [
                ("PATH".into(), "/usr/bin:/bin".into()),
                ("HOME".into(), self.home.as_os_str().to_owned()),
                ("LANG".into(), "C".into()),
            ]
            .into_iter()
            .collect(),
        };
        let mut process = match Process::spawn_owned(launch, framing).await {
            Ok(process) => process,
            Err(error) => {
                if let Some(mut process) = error.process {
                    reap(&mut process).await;
                }
                return Err(failed());
            }
        };
        let limit = if args.starts_with(&["worktree", "add"]) {
            Duration::from_secs(120)
        } else {
            Duration::from_secs(10)
        };
        let result = tokio::time::timeout(limit, async {
            let mut output = Vec::new();
            while let Some(frame) = process.recv_raw().await.map_err(|_| failed())? {
                let bytes = frame.as_bytes();
                if output.len() + bytes.len() > MAX_OUTPUT {
                    return Err(failed());
                }
                output.extend_from_slice(bytes);
            }
            String::from_utf8(output).map_err(|_| failed())
        })
        .await;
        let exit = reap(&mut process).await;
        if !process.output_finished_cleanly() {
            return Err(failed());
        }
        Ok((exit.ok_or_else(failed)?, result.map_err(|_| failed())??))
    }
    async fn resources(&self, source: &Path) -> Result<(PathBuf, PathBuf), Error> {
        let root = self.read_path(source, "--show-toplevel").await?;
        let common = self.read_path(source, "--git-common-dir").await?;
        if !source.starts_with(&root) {
            return Err(invalid());
        }
        Ok((root, common))
    }
    async fn read_path(&self, source: &Path, field: &str) -> Result<PathBuf, Error> {
        let (code, raw) = self
            .run(source, &["rev-parse", "--path-format=absolute", field])
            .await?;
        let value = raw
            .strip_suffix('\n')
            .filter(|v| normal(v))
            .ok_or_else(invalid)?;
        if code != 0 || !Path::new(value).is_absolute() {
            return Err(invalid());
        }
        canonical_directory(Path::new(value))
    }
    async fn verify_branch(&self, repo: &Path, name: &str) -> Result<(), Error> {
        if !normal(name) || name.starts_with('-') || name.len() > 200 {
            return Err(invalid());
        }
        let (code, raw) = self
            .run(repo, &["check-ref-format", "--branch", name])
            .await?;
        if code != 0 || raw.strip_suffix('\n') != Some(name) {
            return Err(invalid());
        }
        Ok(())
    }
    async fn revision(&self, repo: &Path, reference: &str) -> Result<Option<String>, Error> {
        if !normal(reference) {
            return Err(invalid());
        }
        let argument = format!("{reference}^{{commit}}");
        let (code, raw) = self
            .run(
                repo,
                &[
                    "rev-parse",
                    "--verify",
                    "--quiet",
                    "--end-of-options",
                    &argument,
                ],
            )
            .await?;
        match (code, raw.strip_suffix('\n')) {
            (0, Some(value)) if oid(value) => Ok(Some(value.to_owned())),
            (1, _) if raw.is_empty() => Ok(None),
            _ => Err(failed()),
        }
    }
    async fn configs(&self, repo: &Path) -> Result<(), Error> {
        let (code, names) = self.run(repo, &["config", "--name-only", "--list"]).await?;
        if code != 0 {
            return Err(failed());
        }
        // Repo-local smudge/process filters execute code during checkout. This
        // profile also avoids partial clones, whose missing blobs need a fetch.
        // A conditional include could enable a filter only after Git switches
        // to the destination branch or enters the linked checkout.
        if names.lines().any(|key| {
            let key = key.to_ascii_lowercase();
            key.starts_with("filter.")
                || key.starts_with("includeif.")
                || key == "extensions.partialclone"
                || (key.starts_with("remote.") && key.ends_with(".promisor"))
        }) {
            return Err(api::error(
                "not_implemented",
                "worktree checkout filters, conditional Git config and partial clones are unsupported",
            ));
        }
        Ok(())
    }
    async fn listed(&self, repo: &Path) -> Result<Vec<Listed>, Error> {
        let (code, output) = self.run(repo, &["worktree", "list", "--porcelain"]).await?;
        if code != 0 {
            return Err(failed());
        }
        listed(&output)
    }
}
async fn reap(process: &mut Process) -> Option<i32> {
    loop {
        if let Ok(exit) = process.stop().await {
            return exit.code;
        }
        // The owned start task retains its lane and process. No retry may
        // continue over a worktree whose previous mutation could still run.
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
}

struct Listed {
    path: PathBuf,
    branch: Option<String>,
    commit: Option<String>,
}
fn listed(raw: &str) -> Result<Vec<Listed>, Error> {
    let mut result = Vec::new();
    for entry in raw.split("\n\n").filter(|row| !row.is_empty()) {
        let mut lines = entry.lines();
        let path = lines
            .next()
            .and_then(|line| line.strip_prefix("worktree "))
            .filter(|value| normal(value) && Path::new(value).is_absolute())
            .ok_or_else(failed)?;
        let current = Path::new(path);
        let path = current
            .canonicalize()
            .unwrap_or_else(|_| current.to_owned());
        let mut row = Listed {
            path,
            branch: None,
            commit: None,
        };
        for line in lines {
            if let Some(branch) = line.strip_prefix("branch refs/heads/") {
                if !normal(branch) || row.branch.replace(branch.into()).is_some() {
                    return Err(failed());
                }
            } else if let Some(commit) = line.strip_prefix("HEAD ")
                && (!oid(commit) || row.commit.replace(commit.into()).is_some())
            {
                return Err(failed());
            }
        }
        if result.iter().any(|other: &Listed| other.path == row.path) {
            return Err(failed());
        }
        result.push(row);
    }
    if result.is_empty() {
        return Err(failed());
    }
    Ok(result)
}
fn choose(
    candidates: &[PathBuf; 2],
    worktrees: &[Listed],
    branch: &str,
) -> Result<(PathBuf, bool), Error> {
    for path in candidates {
        let registered = worktrees.iter().find(|row| &row.path == path);
        if registered.is_some_and(|row| row.branch.as_deref() == Some(branch)) {
            return Ok((path.clone(), true));
        }
        if registered.is_none() && !exists(path)? {
            return Ok((path.clone(), false));
        }
    }
    Err(changed())
}

pub(crate) async fn apply(home: &Path, request: Request) -> Result<Prepared, Error> {
    let home = canonical_directory(home)?;
    private_directory(&home)?;
    let git = Git::new(&home)?;
    if identity(&request.source)? != request.source_identity {
        return Err(changed());
    }
    let (repo, common) = git.resources(&request.source).await?;
    let repo_identity = identity(&repo)?;
    let common_identity = identity(&common)?;
    git.verify_branch(&repo, &request.branch).await?;
    let branch_ref = format!("refs/heads/{}", request.branch);
    let candidates = candidates(&home, &repo, &request.branch)?;
    let existing = git.listed(&repo).await?;
    if !existing.iter().any(|row| row.path == repo) {
        return Err(changed());
    }
    let intent = if request.receipt["phase"] == "worktree" {
        let intent: Intent = serde_json::from_value(request.receipt["worktreePlan"].clone())
            .map_err(|_| changed())?;
        if intent.source != request.source
            || intent.source_identity != request.source_identity
            || intent.repo != repo
            || intent.repo_identity != repo_identity
            || intent.common != common
            || intent.common_identity != common_identity
            || intent.branch != request.branch
            || intent.base != request.base
            || !candidates.contains(&intent.path)
            || !oid(&intent.commit)
        {
            return Err(changed());
        }
        intent
    } else {
        let (path, reuse) = choose(&candidates, &existing, &request.branch)?;
        if !reuse
            && existing
                .iter()
                .any(|row| row.branch.as_deref() == Some(&request.branch))
        {
            return Err(changed());
        }
        let known = git.revision(&repo, &branch_ref).await?;
        let (action, commit) = match known {
            Some(commit) => (
                if reuse {
                    Action::Reused
                } else {
                    Action::CheckedOut
                },
                commit,
            ),
            None if reuse => return Err(changed()),
            None => (
                Action::Created,
                git.revision(&request.source, request.base.as_deref().unwrap_or("HEAD"))
                    .await?
                    .ok_or_else(invalid)?,
            ),
        };
        let intent = Intent {
            source: request.source.clone(),
            source_identity: request.source_identity,
            repo: repo.clone(),
            repo_identity,
            common: common.clone(),
            common_identity,
            path,
            branch: request.branch.clone(),
            base: request.base.clone(),
            commit,
            action,
        };
        let mut receipt = request.receipt.clone();
        receipt["phase"] = json!("worktree");
        receipt["worktreePlan"] = serde_json::to_value(&intent).map_err(|_| api::storage())?;
        start_status::write(&home, receipt).map_err(|_| api::storage())?;
        intent
    };
    let root = intent.path.parent().ok_or_else(invalid)?;
    ensure_directory(root.parent().ok_or_else(invalid)?)?;
    ensure_directory(root)?;
    let selected = existing.iter().find(|row| row.path == intent.path);
    if selected.is_none() {
        if intent.action == Action::Reused
            || exists(&intent.path)?
            || existing
                .iter()
                .any(|row| row.branch.as_deref() == Some(&intent.branch))
            || git.resources(&request.source).await? != (repo.clone(), common.clone())
        {
            return Err(changed());
        }
        git.configs(&repo).await?;
        if identity(&request.source)? != request.source_identity
            || identity(&repo)? != repo_identity
            || identity(&common)? != common_identity
        {
            return Err(changed());
        }
        let branch = git.revision(&repo, &branch_ref).await?;
        let path = intent.path.to_str().ok_or_else(invalid)?;
        let (code, _) = match branch {
            Some(commit) if commit == intent.commit => {
                git.run(
                    &repo,
                    &[
                        "worktree",
                        "add",
                        "--no-guess-remote",
                        "--",
                        path,
                        &intent.branch,
                    ],
                )
                .await?
            }
            None if intent.action == Action::Created => {
                git.run(
                    &repo,
                    &[
                        "worktree",
                        "add",
                        "--no-guess-remote",
                        "-b",
                        &intent.branch,
                        "--",
                        path,
                        &intent.commit,
                    ],
                )
                .await?
            }
            _ => return Err(changed()),
        };
        if code != 0 {
            return Err(failed());
        }
    }
    let fresh = git.listed(&repo).await?;
    let good = fresh.iter().any(|row| {
        row.path == intent.path
            && row.branch.as_deref() == Some(intent.branch.as_str())
            && row.commit.as_deref() == Some(intent.commit.as_str())
    });
    if !good
        || canonical_directory(&intent.path)? != intent.path
        || git.resources(&intent.path).await? != (intent.path.clone(), common)
    {
        return Err(changed());
    }
    let suffix = request.source.strip_prefix(&repo).map_err(|_| invalid())?;
    let cwd = canonical_directory(&intent.path.join(suffix))?;
    if !cwd.starts_with(&intent.path) {
        return Err(invalid());
    }
    Ok(Prepared {
        request: request.id,
        name: request.name,
        cwd_identity: identity(&cwd)?,
        worktree_identity: identity(&intent.path)?,
        cwd,
        intent,
    })
}
