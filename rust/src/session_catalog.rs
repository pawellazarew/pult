use crate::network_guard::{CurlProbe, NetworkGuard};
use crate::session_runtime_api::{Result, error, fields, invalid, raw, storage};
use crate::turn_snapshot::{Provider, TurnSnapshot};
use crate::worker_process::{Framing, Launch, Process};
use crate::{State, claude_warm, codex_process, runtime_bootstrap, worker_env::Environment};
use serde_json::{Value, json, value::RawValue};
use std::collections::{HashSet, VecDeque};
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::Semaphore;

const TTL: Duration = Duration::from_secs(600);
const ENTRIES: usize = 32;
const MAX_COMMANDS: usize = 256;
const CATALOG_BYTES: usize = 768 * 1024;

#[derive(Clone, PartialEq, Eq)]
struct Key {
    provider: Provider,
    cwd: PathBuf,
    sources: Option<String>,
}

#[derive(Clone)]
struct Entry {
    loaded: Instant,
    at: i64,
    commands: Vec<Value>,
}

pub(crate) struct Catalog {
    cache: Mutex<VecDeque<(Key, Entry)>>,
    probes: Semaphore,
}
impl Default for Catalog {
    fn default() -> Self {
        Self {
            cache: Mutex::default(),
            probes: Semaphore::new(4),
        }
    }
}

fn provider(raw: &Value) -> Result<Provider> {
    match raw.as_str() {
        Some("claude") => Ok(Provider::Claude),
        Some("codex") => Ok(Provider::Codex),
        Some("zcode") => Ok(Provider::Zcode),
        _ => Err(invalid()),
    }
}

fn key(state: &State, params: &Value) -> Result<Key> {
    let name = params
        .get("name")
        .map(|v| v.as_str().ok_or_else(invalid))
        .transpose()?;
    if let Some(name) = name.filter(|s| !s.is_empty()) {
        let registry = state.registry.lock().map_err(|_| storage())?;
        let record = registry
            .find(name)
            .ok_or_else(|| error("not_found", "session not found"))?;
        let snapshot = TurnSnapshot::try_from(record).map_err(|_| invalid())?;
        return Ok(Key {
            provider: snapshot.provider,
            cwd: snapshot.cwd,
            sources: record.scalar("settingSources"),
        });
    }
    let general = match params.get("scope").and_then(Value::as_str) {
        Some("general") if params.get("cwd").is_none() => true,
        None if params.get("scope").is_none() => false,
        Some("project") => false,
        _ => return Err(invalid()),
    };
    let provider = provider(&params["provider"])?;
    let cwd = if general {
        crate::session_create::general_root(&state.home)
            .map_err(|e| error(e.code(), "general conversation workspace is unavailable"))?
    } else {
        PathBuf::from(params["cwd"].as_str().ok_or_else(invalid)?)
    };
    if !cwd.is_absolute() || cwd.as_os_str().as_encoded_bytes().contains(&0) || !cwd.is_dir() {
        return Err(invalid());
    }
    Ok(Key {
        provider,
        cwd,
        sources: None,
    })
}

fn usable(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with("__")
        && name.encode_utf16().count() <= 120
        && !name.chars().any(|c| {
            crate::claude_launch::js_whitespace(c) || c.is_control() || "/$\"'`<>".contains(c)
        })
}

fn short(text: &str, max: usize) -> String {
    text.chars().take(max).collect()
}

fn description(raw: &str) -> String {
    let mut value = raw.trim();
    for suffix in [
        "(project)",
        "(user)",
        "(claude.ai sync)",
        "(dynamic workflow)",
    ] {
        if let Some(text) = value.strip_suffix(suffix) {
            value = text.trim_end();
            break;
        }
    }
    if let Some(prefix) = value.strip_prefix('(')
        && let Some((plugin, text)) = prefix.split_once(')')
        && !plugin.is_empty()
        && !plugin.contains('(')
    {
        value = text.trim_start();
    }
    short(&value.split_whitespace().collect::<Vec<_>>().join(" "), 600)
}

fn codex_commands(reply: &Value, cwd: &Path) -> Vec<Value> {
    let Some(rows) = reply["data"].as_array() else {
        return Vec::new();
    };
    let cwd = cwd.to_str();
    let exact = rows.iter().any(|row| row["cwd"].as_str() == cwd);
    let mut seen = HashSet::new();
    rows.iter()
        .filter(|row| !exact || row["cwd"].as_str() == cwd)
        .filter_map(|row| row["skills"].as_array()).flatten()
        .filter_map(|skill| {
            let name = skill["name"].as_str()?.trim_matches(crate::claude_launch::js_whitespace);
            if skill["enabled"] == false || !usable(name) || !seen.insert(name) { return None }
            let text = [&skill["interface"]["shortDescription"], &skill["shortDescription"], &skill["description"]]
                .iter().filter_map(|value| value.as_str()).find(|s| !s.is_empty()).unwrap_or("");
            let source = if skill["pluginId"].as_str().is_some_and(|s| !s.is_empty()) { "plugin" } else { "skill" };
            Some(json!({"name":name,"description":description(text),"provider":"codex","source":source,"insert":format!("${name} ")}))
        })
        .take(MAX_COMMANDS).collect()
}

fn command_files(base: &Path, out: &mut HashSet<String>) {
    let root = base.join(".claude/commands");
    let mut dirs = vec![(root.clone(), 0)];
    let mut inspected = 0;
    while let Some((dir, depth)) = dirs.pop() {
        if let Ok(entries) = std::fs::read_dir(dir) {
            for entry in entries.flatten() {
                inspected += 1;
                if inspected > 2000 || out.len() >= 500 {
                    return;
                }
                let path = entry.path();
                let Ok(kind) = entry.file_type() else {
                    continue;
                };
                if kind.is_dir() && depth < 3 {
                    dirs.push((path, depth + 1));
                } else if kind.is_file()
                    && let Ok(relative) = path.strip_prefix(&root)
                    && let Some(command) = relative
                        .to_str()
                        .and_then(|value| value.strip_suffix(".md"))
                {
                    out.insert(command.replace('/', ":"));
                }
            }
        }
    }
}

fn claude_commands(reply: &Value, files: &HashSet<String>) -> Vec<Value> {
    let mut seen = HashSet::new();
    reply["commands"].as_array().into_iter().flatten().filter_map(|item| {
        let name = item["name"].as_str()?.trim_matches(crate::claude_launch::js_whitespace);
        let text = item["description"].as_str().unwrap_or("");
        let marker = text.trim_start().to_ascii_lowercase();
        if !usable(name) || marker.starts_with("(removed)") || marker.starts_with("renamed to /")
            || matches!(name, "clear" | "reset" | "new" | "focus" | "color" | "doctor" | "reload-plugins" |
                "model" | "effort" | "fast" | "rename" | "output-style" | "heapdump" | "auto-mode-setup" |
                "usage-credits" | "extra-usage" | "workflow-launch-exec")
            || !seen.insert(name)
        {
            return None;
        }
        let source = if item["builtin"] == true { "builtin" } else if files.contains(name) { "command" }
            else if name.contains(':') || text.starts_with('(') { "plugin" } else { "skill" };
        let mut command = json!({"name":name,"description":description(text),"provider":"claude","source":source,"insert":format!("/{name} ")});
        if let Some(hint) = item["argumentHint"].as_str().map(str::trim).filter(|s| !s.is_empty()) {
            command["argumentHint"] = json!(short(hint,200));
        }
        Some(command)
    }).take(MAX_COMMANDS).collect()
}

struct Probe {
    launch: Launch,
    config: crate::runtime_config::RuntimeConfig,
    curl: PathBuf,
    claude_home: Option<PathBuf>,
}

fn prepare(state: &State, key: &Key) -> Option<Probe> {
    let parent = std::env::vars_os().collect();
    let daemon = std::env::current_exe().ok()?;
    let probe = if key.provider == Provider::Codex {
        let bootstrap = runtime_bootstrap::load(&state.home, &daemon, &parent).ok()?;
        Probe {
            launch: Launch {
                holder: bootstrap.holder,
                program: bootstrap.codex,
                args: bootstrap.prefix_args,
                cwd: key.cwd.clone(),
                env: bootstrap.parent,
            },
            config: bootstrap.config,
            curl: bootstrap.curl,
            claude_home: None,
        }
    } else {
        let bootstrap = runtime_bootstrap::load_claude(&state.home, &daemon, &parent).ok()?;
        let mut args = bootstrap.prefix_args;
        args.extend(
            [
                "-p",
                "--input-format",
                "stream-json",
                "--output-format",
                "stream-json",
                "--verbose",
                "--strict-mcp-config",
                "--permission-prompts",
                "none",
            ]
            .map(OsString::from),
        );
        if let Some(sources) = key.sources.as_ref() {
            if sources.len() > 128 || sources.as_bytes().contains(&0) {
                return None;
            }
            args.extend(["--setting-sources".into(), sources.into()]);
        }
        Probe {
            launch: Launch {
                holder: bootstrap.holder,
                program: bootstrap.claude,
                args,
                cwd: key.cwd.clone(),
                env: bootstrap.parent,
            },
            config: bootstrap.config,
            curl: bootstrap.curl,
            claude_home: Some(bootstrap.child_home),
        }
    };
    Some(probe)
}

async fn confirm_stop(process: &mut Process) -> bool {
    if process.stop().await.is_ok() {
        return true;
    }
    loop {
        tokio::time::sleep(Duration::from_millis(100)).await;
        if process.stop().await.is_ok() {
            return false;
        }
    }
}

async fn process_commands(mut probe: Probe, key: &Key, force: bool) -> Option<Vec<Value>> {
    let curl = Arc::new(CurlProbe::with_program(&probe.curl, &probe.launch.env).ok()?);
    let guard = NetworkGuard::new(curl.clone());
    let network = &probe.config.network;
    let profile = if key.provider == Provider::Codex {
        &network.codex
    } else {
        &network.claude
    };
    let checked = guard
        .check(
            key.provider,
            profile,
            &probe
                .config
                .network_rule_for_model(key.provider.as_str(), None)
                .0,
            false,
        )
        .await;
    curl.shutdown().await;
    probe.launch.env = guard
        .worker_environment(&checked.ok()?, &probe.launch.env, &Environment::new())
        .ok()?;
    if key.provider == Provider::Codex {
        let mut connection = codex_process::start(probe.launch, Default::default()).ok()?;
        let mut cleanup = connection.cleanup();
        let reply = async {
            let client = connection.ready().await.ok()?;
            client
                .request(
                    "skills/list",
                    json!({"cwds":[key.cwd],"forceReload":force}),
                    Duration::from_secs(12),
                )
                .await
                .ok()
        }
        .await;
        connection.shutdown();
        let usable = cleanup.finished().await == codex_process::CleanupStatus::Stopped;
        while cleanup.status() != codex_process::CleanupStatus::Stopped {
            cleanup.retry();
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        return usable
            .then_some(reply)
            .flatten()
            .map(|reply| codex_commands(&reply, &key.cwd));
    }
    let mut process = match Process::spawn_owned(probe.launch, Framing::strict()).await {
        Ok(process) => process,
        Err(mut failure) => {
            if let Some(owned) = failure.process.as_mut() {
                confirm_stop(owned).await;
            }
            return None;
        }
    };
    let reply = claude_warm::control(
        &mut process,
        "pult-commands",
        json!({"subtype":"initialize"}),
        None,
    )
    .await;
    if !confirm_stop(&mut process).await {
        return None;
    }
    let reply = reply?;
    let cwd = key.cwd.clone();
    tokio::task::spawn_blocking(move || {
        let mut files = HashSet::new();
        command_files(&cwd, &mut files);
        if let Some(home) = probe.claude_home {
            command_files(&home, &mut files);
        }
        claude_commands(&reply, &files)
    })
    .await
    .ok()
}

pub(crate) async fn execute(state: Arc<State>, params: Value) -> Result<Box<RawValue>> {
    fields(&params, &["name", "provider", "scope", "cwd", "force"])?;
    if params.get("force").is_some_and(|v| !v.is_boolean()) {
        return Err(invalid());
    }
    let force = params["force"] == true;
    let owner = state.clone();
    let key = tokio::task::spawn_blocking(move || key(&owner, &params))
        .await
        .map_err(|_| storage())??;
    let catalog = &state.session_commands.catalog;
    let last = catalog
        .cache
        .lock()
        .map_err(|_| storage())?
        .iter()
        .find(|(cached, _)| cached == &key)
        .map(|(_, entry)| entry.clone());
    if let Some(entry) = last
        .as_ref()
        .filter(|entry| !force && entry.loaded.elapsed() < TTL)
    {
        return raw(
            json!({"provider":key.provider.as_str(),"cwd":key.cwd,"commands":entry.commands,"at":entry.at}),
        );
    }
    if key.provider == Provider::Zcode {
        return raw(
            json!({"provider":"zcode","cwd":key.cwd,"commands":[],"at":chrono::Utc::now().timestamp_millis()}),
        );
    }
    let slot = catalog
        .probes
        .try_acquire()
        .map_err(|_| error("capacity", "provider command probes are busy"))?;
    let job = state.host_jobs.track();
    let preparing = state.clone();
    let probe_key = key.clone();
    let setup = tokio::task::spawn_blocking(move || prepare(&preparing, &probe_key))
        .await
        .map_err(|_| storage())?;
    let data = if let Some(probe) = setup {
        let result = process_commands(probe, &key, force).await;
        drop(job);
        result
    } else {
        None
    };
    drop(slot);
    if let Some(mut commands) = data {
        let mut remaining = CATALOG_BYTES;
        commands.retain(|command| {
            let bytes = serde_json::to_vec(command)
                .map(|value| value.len() + 1)
                .unwrap_or(CATALOG_BYTES);
            if bytes > remaining {
                false
            } else {
                remaining -= bytes;
                true
            }
        });
        let entry = Entry {
            loaded: Instant::now(),
            at: chrono::Utc::now().timestamp_millis(),
            commands,
        };
        let reply = json!({"provider":key.provider.as_str(),"cwd":key.cwd,"commands":entry.commands,"at":entry.at});
        let mut cache = catalog.cache.lock().map_err(|_| storage())?;
        cache.retain(|(cached, _)| cached != &key);
        cache.push_back((key, entry));
        if cache.len() > ENTRIES {
            cache.pop_front();
        }
        raw(reply)
    } else {
        raw(json!({"provider":key.provider.as_str(),"cwd":key.cwd,
            "commands":last.as_ref().map(|entry| entry.commands.as_slice()).unwrap_or(&[]),
            "at":last.as_ref().map(|entry| entry.at).unwrap_or(0),
            "error":"provider commands are unavailable"}))
    }
}
