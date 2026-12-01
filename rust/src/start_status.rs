//! Shared Node/Rust start receipts for chat registration and recovery.
use crate::registry::owner_private_file;
use crate::{State, session_api::ApiError};
use serde_json::{Value, json};
use std::fs::{self, File};
use std::io::Write;
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
use std::path::Path;
use std::sync::Arc;

const EPOCH: &str = "1970-01-01T00:00:00.000Z";
const PHASES: [&str; 6] = [
    "accepted",
    "name-reserved",
    "worktree",
    "registered",
    "prompt-accepted",
    "running",
];

fn hex(value: u8) -> bool {
    value.is_ascii_digit() || (b'a'..=b'f').contains(&value)
}

pub(crate) fn valid_request(value: &str) -> bool {
    value.len() == 36
        && value.bytes().enumerate().all(|(index, byte)| {
            if matches!(index, 8 | 13 | 18 | 23) {
                byte == b'-'
            } else {
                hex(byte)
            }
        })
}

fn error(code: &'static str, message: &'static str) -> ApiError {
    ApiError {
        code,
        message: message.into(),
    }
}

fn storage() -> ApiError {
    error("internal", "could not read the start journal")
}

fn missing() -> ApiError {
    error("not_found", "start receipt not found")
}

pub(crate) fn read(home: &Path, id: &str) -> Result<Value, ApiError> {
    let relative = format!("start/{id}.json");
    let bytes = owner_private_file::read(
        home,
        Path::new(&relative),
        64 * 1024,
        owner_private_file::Policy {
            private_config: true,
        },
    )
    .map_err(|_| storage())?
    .ok_or_else(missing)?;
    let value: Value = serde_json::from_slice(&bytes).map_err(|_| storage())?;
    let phase = value["phase"]
        .as_str()
        .filter(|phase| PHASES.contains(phase))
        .ok_or_else(storage)?;
    if value["requestId"] != id {
        return Err(storage());
    }
    let mut reply = json!({
        "requestId": id,
        "phase": phase,
        "at": value["at"].as_str().unwrap_or(EPOCH),
        "updatedAt": value["updatedAt"].as_str().unwrap_or(EPOCH),
    });
    if let Some(name) = value["name"].as_str() {
        reply["name"] = json!(name);
    }
    if let (Some(code), Some(message)) = (
        value["error"]["code"].as_str(),
        value["error"]["message"].as_str(),
    ) {
        reply["error"] = json!({"code": code, "message": message});
    }
    if let Some(plan) = value.get("worktreePlan").filter(|plan| plan.is_object()) {
        reply["worktreePlan"] = plan.clone();
    }
    for key in ["shape", "promptHash"] {
        if let Some(hash) = value[key]
            .as_str()
            .filter(|hash| hash.len() == 64 && hash.bytes().all(hex))
        {
            reply[key] = json!(hash);
        }
    }
    if let Some(cursor) = value["promptFrom"].as_f64().filter(|cursor| {
        cursor.is_finite()
            && cursor.fract() == 0.0
            && cursor.abs() <= crate::journal::MAX_EVENT_ID as f64
    }) {
        reply["promptFrom"] = json!(cursor as i64);
    }
    Ok(reply)
}

const RESERVED_PREFIX: &str = "chat-r-";
const NAME_DIGITS: usize = 25; // base 36 holds a 128-bit UUID in 25 digits.

pub(crate) fn reserved_name(id: &str) -> String {
    let mut number = u128::from_str_radix(&id.replace('-', ""), 16).expect("validated UUID");
    let digits = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut encoded = [b'0'; NAME_DIGITS];
    for digit in encoded.iter_mut().rev() {
        *digit = digits[(number % 36) as usize];
        number /= 36;
    }
    format!(
        "{RESERVED_PREFIX}{}",
        std::str::from_utf8(&encoded).expect("ASCII")
    )
}

pub(crate) fn reserved_for_another(
    home: &Path,
    name: &str,
    request: Option<&str>,
) -> Result<bool, ApiError> {
    let Some(encoded) = name
        .strip_prefix(RESERVED_PREFIX)
        .filter(|s| s.len() == NAME_DIGITS)
    else {
        return Ok(false);
    };
    let Ok(number) = u128::from_str_radix(encoded, 36) else {
        return Ok(false);
    };
    let hex = format!("{number:032x}");
    let id = format!(
        "{}-{}-{}-{}-{}",
        &hex[..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..]
    );
    if request == Some(id.as_str()) {
        return Ok(false);
    }
    match read(home, &id) {
        Ok(receipt) => Ok(matches!(
            receipt["phase"].as_str(),
            Some("name-reserved" | "worktree")
        ) && receipt["name"] == name),
        Err(error) if error.code == "not_found" => Ok(false),
        Err(error) => Err(error),
    }
}

pub(crate) fn remove_reservation(home: &Path, id: &str) -> Result<(), ApiError> {
    // Once Git can mutate a checkout, dropping a draft must leave its pinned
    // intent available for reconciliation. No Git state is removed here.
    match read(home, id) {
        Ok(receipt)
            if matches!(
                receipt["phase"].as_str(),
                Some("accepted" | "name-reserved")
            ) =>
        {
            let dir = home.join("start");
            fs::remove_file(dir.join(format!("{id}.json"))).map_err(|_| storage())?;
            File::open(dir)
                .and_then(|dir| dir.sync_all())
                .map_err(|_| storage())
        }
        Ok(_) => Ok(()),
        Err(error) if error.code == "not_found" => Ok(()),
        Err(error) => Err(error),
    }
}

pub(crate) fn shape(params: &Value) -> String {
    use sha2::{Digest, Sha256};
    let mut fields = vec![
        json!(params["kind"].as_str().unwrap_or("claude")),
        json!(params["cwd"].as_str().unwrap_or_default()),
        params["model"].clone(),
        params["effort"].clone(),
        json!(params["approval"].as_str().unwrap_or("ask")),
        params["worktree"].clone(),
        params["browser"].clone(),
        params["mode"].clone(),
    ];
    if params["scope"] == "general" {
        fields.push(json!({"scope": "general"}));
    }
    if params["serviceTier"] == "fast" {
        fields.push(json!({"serviceTier": "fast"}));
    }
    // Existing Node callers do not set a per-session memory policy in agent.start.
    if let Some(memory) = params.get("memory") {
        fields.push(json!({"memory": memory}));
    }
    let bytes = serde_json::to_vec(&fields).expect("JSON start shape");
    format!("{:x}", Sha256::digest(bytes))
}

pub(crate) fn save(
    home: &Path,
    id: &str,
    phase: &str,
    name: &str,
    at: &str,
    shape: &str,
) -> anyhow::Result<()> {
    write(
        home,
        json!({
            "requestId": id, "phase": phase, "name": name, "at": at, "shape": shape,
        }),
    )
}

pub(crate) fn write(home: &Path, mut receipt: Value) -> anyhow::Result<()> {
    let id = receipt["requestId"]
        .as_str()
        .filter(|id| valid_request(id))
        .ok_or_else(|| anyhow::anyhow!("invalid start receipt id"))?
        .to_owned();
    receipt["updatedAt"] =
        json!(chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true));
    let dir = home.join("start");
    match fs::DirBuilder::new().mode(0o700).create(&dir) {
        Ok(()) => File::open(home)?.sync_all()?,
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(error) => return Err(error.into()),
    }
    let metadata = fs::symlink_metadata(&dir)?;
    anyhow::ensure!(
        metadata.is_dir() && metadata.permissions().mode() & 0o077 == 0,
        "start journal is not a private directory"
    );
    let mut temporary = tempfile::NamedTempFile::new_in(&dir)?;
    serde_json::to_writer(&mut temporary, &receipt)?;
    temporary.write_all(b"\n")?;
    temporary.as_file().sync_all()?;
    temporary.persist(dir.join(format!("{id}.json")))?;
    File::open(dir)?.sync_all()?;
    Ok(())
}

pub(crate) async fn execute(state: Arc<State>, params: &Value) -> Result<Value, ApiError> {
    let id = params["requestId"]
        .as_str()
        .filter(|id| valid_request(id))
        .ok_or_else(|| error("invalid_params", "requestId must be a lowercase UUID"))?
        .to_owned();
    let job = state.host_jobs.track();
    tokio::task::spawn_blocking(move || {
        let _job = job;
        let mut reply = read(&state.home, &id)?;
        reply
            .as_object_mut()
            .expect("receipt object")
            .remove("worktreePlan");
        Ok(reply)
    })
    .await
    .map_err(|_| storage())?
}
