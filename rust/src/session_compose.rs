//! First-prompt compose through the existing Rust session admission path.
//! A durable intent spans the gap between registration and native acceptance.
use crate::State;
use crate::host_policy::ClientKind;
use crate::session_runtime_api::{self as api, Result, error, invalid, raw, storage};
use serde::Serialize;
use serde_json::{Value, json, value::RawValue};
use sha2::{Digest, Sha256};
use std::sync::Arc;
use tokio::sync::watch;

const UNKNOWN: &str = "The first message may have been delivered; automatic retry is disabled";

async fn blocking<T: Send + 'static>(
    state: &Arc<State>,
    operation: impl FnOnce(Arc<State>) -> Result<T> + Send + 'static,
) -> Result<T> {
    let job = state.host_jobs.track();
    let state = state.clone();
    tokio::task::spawn_blocking(move || {
        let _job = job;
        operation(state)
    })
    .await
    .map_err(|_| storage())?
}

async fn write(state: &Arc<State>, receipt: Value) -> Result<()> {
    blocking(state, move |state| {
        if crate::start_status::write(&state.home, receipt).is_err() {
            state.execution_storage_failed();
            return Err(storage());
        }
        Ok(())
    })
    .await
}

#[derive(Serialize)]
struct AttachmentFingerprint<'a> {
    // Match the Node/Electron wire field order for compatible receipts.
    path: &'a Value,
    name: &'a Value,
    bytes: &'a Value,
    mime: &'a Value,
    kind: &'a Value,
}

fn prompt_hash(prompt: &str, attachments: Option<&Value>) -> Result<String> {
    let Some(attachments) = attachments else {
        return Ok(format!("{:x}", Sha256::digest(prompt)));
    };
    let attachments = attachments
        .as_array()
        .ok_or_else(invalid)?
        .iter()
        .map(|value| AttachmentFingerprint {
            path: &value["path"],
            name: &value["name"],
            bytes: &value["bytes"],
            mime: &value["mime"],
            kind: &value["kind"],
        })
        .collect::<Vec<_>>();
    let input = serde_json::to_vec(&(prompt, attachments)).map_err(|_| invalid())?;
    Ok(format!("{:x}", Sha256::digest(input)))
}

pub(crate) async fn start(
    state: Arc<State>,
    mut params: Value,
    client: ClientKind,
    revoked: Arc<watch::Sender<bool>>,
) -> Result<Box<RawValue>> {
    let request = params["requestId"]
        .as_str()
        .filter(|id| crate::start_status::valid_request(id))
        .ok_or_else(invalid)?
        .to_owned();
    let body = params.as_object_mut().ok_or_else(invalid)?;
    let claim = body.remove("draft");
    let remember = body
        .remove("rememberAccess")
        .map(|value| value.as_bool().ok_or_else(invalid))
        .transpose()?
        .unwrap_or(false);
    let reserve = body
        .remove("reserveOnly")
        .map(|value| value.as_bool().ok_or_else(invalid))
        .transpose()?
        .unwrap_or(false);
    let mut attachments = body.remove("attachments");
    if let Some(value) = &attachments
        && value
            .as_array()
            .filter(|items| items.len() <= crate::prompt_attachments::MAX_PROMPT_ATTACHMENTS)
            .ok_or_else(invalid)?
            .is_empty()
    {
        attachments = None;
    }
    let text = body
        .remove("prompt")
        .map(|value| {
            value
                .as_str()
                .filter(|text| text.len() <= 65536)
                .map(str::to_owned)
                .ok_or_else(invalid)
        })
        .transpose()?
        .unwrap_or_default();
    let has_prompt = attachments.is_some() || !text.chars().all(crate::runtime_config::js_space);
    if reserve && has_prompt {
        return Err(invalid());
    }
    let dispatch = has_prompt
        .then(|| prompt_hash(&text, attachments.as_ref()))
        .transpose()?;
    let copy = request.clone();
    let remember_params =
        (remember && !reserve && has_prompt && client == ClientKind::Shell).then(|| params.clone());
    let (lease, remember) = blocking(&state, move |state| {
        let lease = state
            .session_commands
            .drafts
            .begin(&state.home, &copy, claim.as_ref())?;
        let remember = remember_params
            .as_ref()
            .and_then(crate::session_folder::RememberAccess::capture);
        Ok((lease, remember))
    })
    .await?;
    let record =
        api::prepare_start(state.clone(), params, client, reserve, attachments.clone()).await?;
    if reserve {
        return Ok(record);
    }
    let mut reply: Value = serde_json::from_str(record.get()).map_err(|_| storage())?;
    let copy = request.clone();
    let (mut receipt, cursor) = blocking(&state, move |state| {
        let store = state.store.lock().map_err(|_| storage())?;
        let receipt = crate::start_status::read(&state.home, &copy).map_err(|_| storage())?;
        Ok((receipt, store.last_id()))
    })
    .await?;
    if receipt["phase"] == "running" {
        reply["duplicate"] = json!(true);
        if dispatch
            .as_deref()
            .zip(receipt["promptHash"].as_str())
            .is_some_and(|(new, old)| new != old)
        {
            reply["promptDiffers"] = json!(true);
        }
        return raw(reply);
    }
    // A recovered intent cannot be retried even when the last visible event
    // appears to precede a send. Rust and the paired Node backend agree here.
    if receipt["phase"] == "prompt-accepted" {
        reply["promptError"] = json!({"code":"send_unknown","message":UNKNOWN});
        reply["promptSent"] = json!(false);
        return raw(reply);
    }
    if receipt["phase"] != "registered" {
        return Err(error(
            "start_changed",
            "session start has an unexpected receipt",
        ));
    }
    let Some(digest) = dispatch else {
        return finish(state, lease, reply, None).await;
    };
    let (key, _) = api::lookup(state.clone(), api::name(&reply)?).await?;
    let command = state.session_commands.reserve(&key.name, false)?;
    receipt["phase"] = json!("prompt-accepted");
    receipt["promptHash"] = json!(digest);
    receipt["promptFrom"] = json!(cursor);
    receipt["error"] = json!({"code":"send_unknown","message":UNKNOWN});
    write(&state, receipt.clone()).await?;
    let mut input = json!({"name":key.name,"text":text});
    if let Some(items) = attachments {
        input["attachments"] = items;
    }
    let outcome = api::ordinary(
        state.clone(),
        input,
        Some(&command),
        Default::default(),
        key.clone(),
        revoked,
    )
    .await;
    match outcome {
        Ok(_) => {
            receipt["phase"] = json!("running");
            receipt
                .as_object_mut()
                .expect("receipt object")
                .remove("error");
            write(&state, receipt).await?;
            reply["phase"] = json!("running");
            reply["promptSent"] = json!(true);
            finish(state, lease, reply, remember).await
        }
        Err(problem) if matches!(problem.code, "runtime_unavailable" | "network_denied") => {
            // These errors arise from initialization and network admission,
            // before a provider can see the first message.
            receipt["phase"] = json!("registered");
            receipt["error"] = json!({"code":problem.code,"message":problem.message});
            write(&state, receipt).await?;
            reply["promptError"] = json!({"code":problem.code,"message":problem.message});
            raw(reply)
        }
        Err(_) => {
            reply["phase"] = json!("prompt-accepted");
            reply["promptError"] = json!({"code":"send_unknown","message":UNKNOWN});
            raw(reply)
        }
    }
}

async fn finish(
    state: Arc<State>,
    lease: crate::drafts::Lease,
    reply: Value,
    remember: Option<crate::session_folder::RememberAccess>,
) -> Result<Box<RawValue>> {
    // A preference write or draft cleanup cannot undo native acceptance.
    let _ = blocking(&state, move |state| {
        if let Some(remember) = remember
            && remember.save(&state).is_err()
        {
            eprintln!("accepted chat could not preserve folder access preference");
        }
        lease.consume(&state.home)
    })
    .await;
    raw(reply)
}
