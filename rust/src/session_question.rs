use crate::journal::JournalRecord;
use crate::session_runtime_api as api;
use crate::turn_driver::{Input, InputMetadata};
use crate::{State, turn_snapshot::SessionKey};
use serde::Deserialize;
use serde_json::{Value, json, value::RawValue};
use std::sync::Arc;

const MAX_SAFE_ID: u64 = 9_007_199_254_740_991;
const DISPATCH_ID: &str = "lastQuestionDispatchId";

struct Answer {
    name: String,
    id: u64,
    answers: Vec<String>,
}

impl Answer {
    fn parse(params: &Value) -> api::Result<Self> {
        api::fields(params, &["name", "questionId", "answers"])?;
        let name = api::name(params)?;
        let id = params["questionId"]
            .as_u64()
            .filter(|id| (1..=MAX_SAFE_ID).contains(id))
            .ok_or_else(api::invalid)?;
        let answers = params["answers"]
            .as_array()
            .filter(|answers| (1..=8).contains(&answers.len()))
            .ok_or_else(api::invalid)?;
        let answers = answers
            .iter()
            .map(|value| {
                let value = value.as_str().ok_or_else(api::invalid)?;
                let text = value.trim_matches(crate::runtime_config::js_space);
                if text.is_empty() || value.encode_utf16().count() > 10_000 {
                    return Err(api::invalid());
                }
                Ok(text.to_owned())
            })
            .collect::<api::Result<Vec<_>>>()?;
        Ok(Self { name, id, answers })
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Event<'a> {
    kind: &'a str,
    provider: &'a str,
    ts: &'a str,
    #[serde(borrow)]
    parent_id: Option<&'a RawValue>,
    #[serde(borrow)]
    data: &'a RawValue,
}

fn event(record: &JournalRecord) -> api::Result<Event<'_>> {
    serde_json::from_str(record.json.get()).map_err(|_| api::invalid())
}

fn data(event: &Event<'_>) -> api::Result<Value> {
    serde_json::from_str(event.data.get()).map_err(|_| api::invalid())
}

fn removed(event: &Event<'_>) -> api::Result<bool> {
    Ok(event.kind == "session.ended" && data(event)?["reason"] == "rm")
}

struct Plan {
    turn: String,
    text: String,
    finished: bool,
}

fn plan(rows: &[JournalRecord], session: &SessionKey, answer: &Answer) -> api::Result<Plan> {
    let stale = || api::error("invalid_params", "this question belongs to an earlier turn");
    let unknown = || api::error("not_found", "Codex question was not found");
    let index = rows
        .binary_search_by_key(&answer.id, |row| row.id)
        .map_err(|_| unknown())?;
    let question = event(&rows[index])?;
    if question.kind != "message.done"
        || question.provider != "codex"
        || question.parent_id.is_some_and(|id| id.get() != "null")
    {
        return Err(unknown());
    }
    let created = chrono::DateTime::parse_from_rfc3339(&session.created_at).map_err(|_| stale())?;
    let asked = chrono::DateTime::parse_from_rfc3339(question.ts).map_err(|_| stale())?;
    if asked < created {
        return Err(stale());
    }
    let card = data(&question)?;
    let questions = crate::codex_events::questions(card.get("questions")).ok_or_else(unknown)?;
    let questions = questions.as_array().ok_or_else(unknown)?;
    if questions.len() != answer.answers.len() {
        return Err(api::error(
            "invalid_params",
            "answer every question on the card",
        ));
    }

    let mut origin = None;
    for row in rows[..index].iter().rev() {
        let row = event(row)?;
        if removed(&row)? {
            break;
        }
        if row.kind == "status.changed" {
            let status = data(&row)?;
            if status["status"] == "working" {
                origin = status["turnId"].as_str().map(str::to_owned);
                break;
            }
        }
    }
    let turn = origin.filter(|turn| !turn.is_empty()).ok_or_else(stale)?;
    if card.get("turnId").is_some() && card["turnId"] != turn {
        return Err(stale());
    }
    let mut finished = false;
    for row in &rows[index + 1..] {
        let row = event(row)?;
        if removed(&row)? {
            return Err(stale());
        }
        match row.kind {
            "message.user" => {
                let input = data(&row)?;
                if input["questionId"] == answer.id {
                    return Err(api::error(
                        "invalid_params",
                        "this question was already answered",
                    ));
                }
                if input["steering"] != true || input["turnId"] != turn {
                    return Err(stale());
                }
            }
            "status.changed" => {
                let status = data(&row)?;
                if status["status"] == "working" {
                    return Err(stale());
                }
                if status["turnId"] == turn && status["status"] == "idle" {
                    finished = true;
                }
            }
            "message.done"
                if row.parent_id.is_none_or(|id| id.get() == "null")
                    && data(&row)?.get("questions").is_some() =>
            {
                return Err(stale());
            }
            _ => {}
        }
    }
    let text = questions
        .iter()
        .zip(&answer.answers)
        .map(|(question, text)| {
            format!("{}\n{text}", question["title"].as_str().unwrap_or_default())
        })
        .collect::<Vec<_>>()
        .join("\n\n");
    if text.len() > 65_536 {
        return Err(api::invalid());
    }
    Ok(Plan {
        turn,
        text,
        finished,
    })
}

pub(crate) async fn execute(
    state: Arc<State>,
    params: Value,
    command: api::CommandGuard,
    revoked: Arc<tokio::sync::watch::Sender<bool>>,
) -> api::Result<Box<RawValue>> {
    let answer = Answer::parse(&params)?;
    let (key, provider) = api::lookup(state.clone(), answer.name.clone()).await?;
    if provider != "codex" {
        return Err(api::invalid());
    }
    let result = dispatch(state.clone(), &key, answer, &command, revoked).await;
    drop(command);
    crate::session_queue::schedule(state, key);
    result
}

async fn dispatch(
    state: Arc<State>,
    key: &SessionKey,
    answer: Answer,
    command: &api::CommandGuard,
    revoked: Arc<tokio::sync::watch::Sender<bool>>,
) -> api::Result<Box<RawValue>> {
    let id = answer.id;
    let reading = state.clone();
    let expected = key.clone();
    let job = state.host_jobs.track();
    let selected = tokio::task::spawn_blocking(move || {
        let _job = job;
        let store = reading.store.lock().map_err(|_| api::storage())?;
        let rows = store
            .read_session(&expected.name.encode_utf16().collect::<Vec<_>>())
            .map_err(|_| api::storage())?;
        plan(&rows, &expected, &answer)
    })
    .await
    .map_err(|_| api::storage())??;

    let driver = state.driver.get().ok_or_else(api::storage)?;
    let active = driver.active_ticket(key);
    if active
        .as_ref()
        .is_some_and(|ticket| driver.public_turn_id(ticket).as_deref() != Some(&selected.turn))
    {
        return Err(api::error(
            "invalid_params",
            "the question's Codex turn is no longer available",
        ));
    }
    if selected.finished && active.is_some() {
        tokio::time::timeout(
            std::time::Duration::from_secs(10),
            crate::runtime_state::wait_idle(&state, key),
        )
        .await
        .map_err(|_| api::error("busy", "the question's Codex turn is still closing"))?;
    }
    let runtime = match active {
        Some(_) if !selected.finished => {
            Some(state.native_runtime.get().ok_or_else(api::invalid)?.clone())
        }
        _ if selected.finished && !crate::runtime_state::busy(&state, key) => None,
        _ => {
            return Err(api::error(
                "invalid_params",
                "the question's Codex turn is no longer available",
            ));
        }
    };
    if !crate::permission_state::list(&state, Some(&key.name)).is_empty() {
        return Err(api::error("busy", "resolve the blocking request first"));
    }

    // Reserve delivery in the shared registry before dispatch. A process or
    // connection lost between native send and receipt cannot reopen this card.
    command.check()?;
    let writing = state.clone();
    let expected = key.clone();
    let job = state.host_jobs.track();
    let previous = tokio::task::spawn_blocking(move || {
        let _job = job;
        let mut registry = writing.registry.lock().map_err(|_| api::storage())?;
        let record = registry.find(&expected.name).ok_or_else(api::invalid)?;
        if api::key(record)? != expected || record.get("queueDispatch").is_some() {
            return Err(api::invalid());
        }
        let previous = record
            .get(DISPATCH_ID)
            .map(|raw| serde_json::from_str::<u64>(raw.get()).map_err(|_| api::invalid()))
            .transpose()?;
        if previous.is_some_and(|watermark| watermark >= id) {
            return Err(api::error(
                "invalid_params",
                "delivery for this question was already attempted",
            ));
        }
        if record.scalar("scope").as_deref() == Some("general") {
            let cwd = record.scalar("cwd").ok_or_else(api::invalid)?;
            crate::host_paths::validate_general(
                &writing.home,
                &expected.name,
                std::path::Path::new(&cwd),
            )
            .map_err(|_| api::invalid())?;
        }
        if registry
            .update_checked(&expected, |record| {
                record.set_raw(DISPATCH_ID, serde_json::value::to_raw_value(&id)?);
                Ok(())
            })
            .is_err()
        {
            drop(registry);
            writing.execution_storage_failed();
            return Err(api::storage());
        }
        Ok(previous)
    })
    .await
    .map_err(|_| api::storage())??;
    if let Err(error) = command.check() {
        restore(state, key, id, previous).await?;
        return Err(error);
    }

    let metadata = InputMetadata {
        question_id: Some(id),
        ..Default::default()
    };
    let (result, rejected) = if let Some(runtime) = runtime {
        match runtime
            .steer_answer(
                key,
                &selected.turn,
                Input {
                    text: selected.text,
                    metadata,
                },
                revoked.subscribe(),
            )
            .await
        {
            Ok(turn) => (api::raw(json!({"turnId":turn})), false),
            Err(error) => {
                let rejected = matches!(
                    error.code.as_str(),
                    "invalid_params" | "access_denied" | "interrupted"
                );
                let code = if rejected {
                    "invalid_params"
                } else {
                    "send_unknown"
                };
                (
                    Err(api::error(
                        code,
                        "Codex did not confirm delivery of the answer",
                    )),
                    rejected,
                )
            }
        }
    } else {
        let result = api::ordinary(
            state.clone(),
            json!({"name":key.name, "text":selected.text}),
            Some(command),
            metadata,
            key.clone(),
            revoked,
        )
        .await;
        let rejected = result.as_ref().is_err_and(|error| {
            matches!(
                error.code,
                "invalid_params" | "busy" | "network_denied" | "runtime_unavailable"
            )
        });
        (result, rejected)
    };
    if rejected {
        restore(state, key, id, previous).await?;
    }
    result
}

async fn restore(
    state: Arc<State>,
    key: &SessionKey,
    id: u64,
    previous: Option<u64>,
) -> api::Result<()> {
    let writing = state.clone();
    let key = key.clone();
    let job = state.host_jobs.track();
    let result = tokio::task::spawn_blocking(move || {
        let _job = job;
        let mut registry = writing.registry.lock().map_err(|_| api::storage())?;
        registry
            .update_checked(&key, |record| {
                if record
                    .get(DISPATCH_ID)
                    .and_then(|value| serde_json::from_str::<u64>(value.get()).ok())
                    == Some(id)
                {
                    if let Some(previous) = previous {
                        record.set_raw(DISPATCH_ID, serde_json::value::to_raw_value(&previous)?);
                    } else {
                        record.remove(DISPATCH_ID);
                    }
                }
                Ok(())
            })
            .map_err(|_| api::storage())?;
        Ok::<(), api::Error>(())
    })
    .await;
    if !matches!(result, Ok(Ok(()))) {
        state.execution_storage_failed();
        return Err(api::storage());
    }
    Ok(())
}
