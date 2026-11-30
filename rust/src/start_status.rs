//! Read a start receipt written by the Node daemon without resending the turn.
use crate::registry::owner_private_file;
use crate::{State, session_api::ApiError};
use serde_json::{Value, json};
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

fn valid_request(value: &str) -> bool {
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

fn read(home: &Path, id: &str) -> Result<Value, ApiError> {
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
    let value: Value = serde_json::from_slice(&bytes).map_err(|_| missing())?;
    let phase = value["phase"]
        .as_str()
        .filter(|phase| PHASES.contains(phase))
        .ok_or_else(missing)?;
    if value["requestId"] != id {
        return Err(missing());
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

pub(crate) async fn execute(state: Arc<State>, params: &Value) -> Result<Value, ApiError> {
    let id = params["requestId"]
        .as_str()
        .filter(|id| valid_request(id))
        .ok_or_else(|| error("invalid_params", "requestId must be a lowercase UUID"))?
        .to_owned();
    let job = state.host_jobs.track();
    tokio::task::spawn_blocking(move || {
        let _job = job;
        read(&state.home, &id)
    })
    .await
    .map_err(|_| storage())?
}
