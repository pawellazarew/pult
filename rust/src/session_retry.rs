use crate::journal::JournalRecord;
use crate::session_runtime_api as api;
use crate::turn_snapshot::SessionKey;
use crate::{State, session_live::Status};
use serde::Deserialize;
use serde_json::{Value, json, value::RawValue};
use std::sync::Arc;

#[derive(Deserialize)]
struct Event<'a> {
    kind: &'a str,
    #[serde(rename = "sessionId")]
    session_id: &'a str,
    #[serde(default)]
    ts: Option<&'a str>,
    #[serde(borrow)]
    data: &'a RawValue,
}

fn data(event: &Event<'_>) -> api::Result<Value> {
    serde_json::from_str(event.data.get()).map_err(|_| api::invalid())
}

fn attention(kind: &str, data: &Value) -> Option<&'static str> {
    let status = data["status"].as_str().unwrap_or_default();
    let reason = data["reason"].as_str().unwrap_or_default();
    let background = matches!(reason, "background_turn_done" | "server_turn_done");
    match kind {
        "status.changed"
            if data["rateLimitStatus"] == "allowed_warning"
                || reason == "permission_outside_turn" =>
        {
            None
        }
        "status.changed" if status == "failed" && reason != "net_blocked" => Some("failed"),
        "status.changed" if status == "limited" && turn_id(data).is_some() => Some("limit"),
        "status.changed" if status == "idle" && (turn_id(data).is_some() || background) => {
            Some("done")
        }
        "permission.requested" | "question.asked" => Some("ask"),
        "limit.hit" if status != "allowed_warning" => Some("limit"),
        "net.blocked" | "provider.blocked" => Some("blocked"),
        "turn.stalled" => Some("stalled"),
        _ => None,
    }
}

fn turn_id(data: &Value) -> Option<&str> {
    data["turnId"]
        .as_str()
        .map(|s| s.trim_matches(crate::runtime_config::js_space))
        .filter(|s| !s.is_empty())
}

fn retry_turn<'a>(event: &Event<'_>, data: &'a Value) -> Option<&'a str> {
    if matches!(
        data["reason"].as_str(),
        Some("background_turn_done" | "server_turn_done")
    ) || matches!(
        data["errorCode"].as_str(),
        Some("start_unknown" | "unknown_send" | "send_unknown" | "cleanup_unconfirmed")
    ) {
        return None;
    }
    match (event.kind, attention(event.kind, data)) {
        ("status.changed", Some("failed" | "limit")) | ("net.blocked", _) => turn_id(data),
        _ => None,
    }
}

pub(crate) fn failure_attention(record: &JournalRecord, session: &SessionKey) -> Option<Value> {
    let event: Event<'_> = serde_json::from_str(record.json.get()).ok()?;
    let data = data(&event).ok()?;
    if event.session_id != session.name || !current_completion(&data, session) {
        return None;
    }
    let turn = retry_turn(&event, &data)?;
    let mut result = json!({
        "id":record.id, "at":event.ts?, "kind":attention(event.kind, &data)?, "turnId":turn
    });
    if let Some(text) = ["message", "error", "errorCode", "reason"]
        .into_iter()
        .filter_map(|field| data[field].as_str())
        .find(|text| !text.trim().is_empty())
    {
        let line = text.split_whitespace().collect::<Vec<_>>().join(" ");
        result["text"] = if line.chars().count() > 300 {
            json!(line.chars().take(299).chain(['…']).collect::<String>())
        } else {
            json!(line)
        };
    }
    Some(result)
}

struct Plan {
    error_id: u64,
    text: String,
    attachments: Value,
}

fn original_input(error_id: u64, input: &Value) -> api::Result<Plan> {
    let text = input["text"].as_str().ok_or_else(api::invalid)?;
    let attachments = input
        .get("attachments")
        .cloned()
        .unwrap_or_else(|| json!([]));
    if input["steering"] == true
        || (text.chars().all(crate::runtime_config::js_space)
            && attachments.as_array().is_none_or(Vec::is_empty))
    {
        return Err(api::invalid());
    }
    Ok(Plan {
        error_id,
        text: text.into(),
        attachments,
    })
}

fn current_completion(data: &Value, session: &SessionKey) -> bool {
    data["completion"]
        .get("incarnation")
        .is_none_or(|value| *value == session.created_at)
}

fn select(records: &[JournalRecord], session: &SessionKey) -> api::Result<Plan> {
    let mut newest_failure: Option<(u64, String, Option<u64>)> = None;
    let mut found_working = false;
    let mut deferred_input = None;
    for row in records.iter().rev() {
        let event: Event<'_> = serde_json::from_str(row.json.get()).map_err(|_| api::invalid())?;
        match event.kind {
            "session.ended" if data(&event)?["reason"] == "rm" => break,
            "message.user" if found_working => {
                let (error_id, _, source) = newest_failure.ok_or_else(api::invalid)?;
                let input = data(&event)?;
                if source.is_some_and(|id| id != row.id) {
                    break;
                }
                return original_input(error_id, &input);
            }
            "message.user" if newest_failure.is_some() => {
                let (error_id, turn, source) = newest_failure.as_ref().expect("selected failure");
                let input = data(&event)?;
                if *source == Some(row.id)
                    && (input["queueItemId"].is_string() || input["questionId"].as_u64().is_some())
                {
                    // Queue and question receipts are journaled after "working".
                    deferred_input = Some(original_input(*error_id, &input)?);
                } else if input["steering"] != true || turn_id(&input) != Some(turn) {
                    break;
                }
            }
            "message.user" => break,
            "status.changed" if newest_failure.is_some() => {
                let (_, turn, _) = newest_failure.as_ref().expect("selected failure");
                let status = data(&event)?;
                if status["status"] == "working" {
                    if turn_id(&status) != Some(turn) || found_working {
                        break;
                    }
                    if let Some(plan) = deferred_input.take() {
                        return Ok(plan);
                    }
                    found_working = true;
                }
            }
            "status.changed"
            | "permission.requested"
            | "question.asked"
            | "limit.hit"
            | "net.blocked"
            | "provider.blocked"
            | "turn.stalled"
                if newest_failure.is_none() =>
            {
                let status = data(&event)?;
                if attention(event.kind, &status).is_none() {
                    continue;
                }
                let Some(turn) = retry_turn(&event, &status) else {
                    break;
                };
                let completion = &status["completion"];
                if !current_completion(&status, session) {
                    break;
                }
                let source = completion
                    .get("userEventId")
                    .map(|value| value.as_u64().ok_or_else(api::invalid))
                    .transpose()?;
                newest_failure = Some((row.id, turn.to_owned(), source));
            }
            _ => {}
        }
    }
    Err(api::error(
        "invalid_params",
        "no retryable failed turn in this session",
    ))
}

pub(crate) async fn execute(
    state: Arc<State>,
    name: String,
    command: api::CommandGuard,
    revoked: Arc<tokio::sync::watch::Sender<bool>>,
) -> api::Result<Box<RawValue>> {
    let (key, _) = api::lookup(state.clone(), name).await?;
    let response = retry(state.clone(), &key, &command, revoked).await;
    drop(command);
    crate::session_queue::schedule(state, key);
    response
}

async fn retry(
    state: Arc<State>,
    key: &SessionKey,
    command: &api::CommandGuard,
    revoked: Arc<tokio::sync::watch::Sender<bool>>,
) -> api::Result<Box<RawValue>> {
    if crate::runtime_state::busy(&state, key)
        || state
            .live_sessions
            .lock()
            .map_err(|_| api::storage())?
            .view(key)
            .is_some_and(|view| view.status == Status::Working || view.status.needs_human())
    {
        return Err(api::error("invalid_params", "session is busy"));
    }
    let reading = state.clone();
    let expected = key.clone();
    let job = state.host_jobs.track();
    let plan = tokio::task::spawn_blocking(move || {
        let _job = job;
        let store = reading.store.lock().map_err(|_| api::storage())?;
        let registry = reading.registry.lock().map_err(|_| api::storage())?;
        let record = registry.find(&expected.name).ok_or_else(api::invalid)?;
        if api::key(record)? != expected
            || [
                "queueDispatch",
                "zcodePendingInput",
                "claudeReservedSessionId",
            ]
            .iter()
            .any(|field| record.get(field).is_some())
        {
            return Err(api::invalid());
        }
        let general = (record.scalar("scope").as_deref() == Some("general"))
            .then(|| record.scalar("cwd").ok_or_else(api::invalid))
            .transpose()?;
        drop(registry);
        if let Some(cwd) = general {
            crate::host_paths::validate_general(
                &reading.home,
                &expected.name,
                std::path::Path::new(&cwd),
            )
            .map_err(|_| api::invalid())?;
        }
        let rows = store
            .read_session(&expected.name.encode_utf16().collect::<Vec<_>>())
            .map_err(|_| api::storage())?;
        select(&rows, &expected)
    })
    .await
    .map_err(|_| api::storage())??;
    command.check()?;
    let response = api::ordinary(
        state.clone(),
        json!({"name":key.name, "text":plan.text, "attachments":plan.attachments}),
        Some(command),
        Default::default(),
        key.clone(),
        revoked,
    )
    .await;
    if response.is_ok() {
        let writing = state.clone();
        let expected = key.clone();
        let job = state.host_jobs.track();
        let saved = tokio::task::spawn_blocking(move || {
            let _job = job;
            let store = writing.store.lock().map_err(|_| api::storage())?;
            let mut registry = writing.registry.lock().map_err(|_| api::storage())?;
            let record = registry.find(&expected.name).ok_or_else(api::invalid)?;
            if api::key(record)? != expected {
                return Err(api::invalid());
            }
            registry
                .seen(&expected.name, false, Some(plan.error_id), store.last_id())
                .map_err(|_| api::storage())?;
            Ok::<(), api::Error>(())
        })
        .await;
        if !matches!(saved, Ok(Ok(()))) {
            // The input is already accepted. Preserve its receipt even when
            // the independent unread-marker commit fails.
            state.execution_storage_failed();
        }
    }
    response
}

#[cfg(test)]
mod tests {
    use super::*;

    fn event(id: u64, kind: &str, data: Value) -> JournalRecord {
        JournalRecord {
            id,
            json: serde_json::value::to_raw_value(&json!({
                "id": id, "kind": kind, "sessionId": "chat", "data": data
            }))
            .unwrap(),
        }
    }

    #[test]
    fn retry_keeps_original_attachments_and_rejects_stale_or_uncertain_input() {
        let session = SessionKey {
            name: "chat".into(),
            created_at: "2026-12-01T10:00:00.000Z".into(),
        };
        let attachments = json!([{"path": "/test/fixture.png"}]);
        let mut rows = vec![
            event(
                1,
                "message.user",
                json!({"text":"","attachments":attachments}),
            ),
            event(
                2,
                "status.changed",
                json!({"status":"working","turnId":"turn"}),
            ),
            event(
                3,
                "message.user",
                json!({"text":"clarify","steering":true,"turnId":"turn"}),
            ),
            event(
                4,
                "status.changed",
                json!({"status":"failed","turnId":"turn"}),
            ),
        ];
        let plan = select(&rows, &session).unwrap();
        assert_eq!(plan.error_id, 4);
        assert_eq!(plan.text, "");
        assert_eq!(plan.attachments, attachments);

        rows.push(event(5, "message.user", json!({"text":"new prompt"})));
        assert!(select(&rows, &session).is_err());
        rows.pop();
        rows.push(event(5, "session.ended", json!({"reason":"rm"})));
        assert!(select(&rows, &session).is_err());
        rows.truncate(3);
        rows.push(event(
            4,
            "status.changed",
            json!({
                "status":"failed","turnId":"turn","errorCode":"start_unknown"
            }),
        ));
        assert!(select(&rows, &session).is_err());

        let rows = [
            event(
                1,
                "status.changed",
                json!({"status":"working","turnId":"queued"}),
            ),
            event(
                2,
                "message.user",
                json!({"text":"selected item","queueItemId":"item"}),
            ),
            event(
                3,
                "status.changed",
                json!({
                    "status":"failed", "turnId":"queued",
                    "completion":{"incarnation":session.created_at,"userEventId":2}
                }),
            ),
        ];
        assert_eq!(select(&rows, &session).unwrap().text, "selected item");
    }
}
