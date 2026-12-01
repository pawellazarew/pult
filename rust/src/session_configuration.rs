use crate::host_policy::{self, AccessFacts, ClientKind, SelectionConfirmation, SessionGrant};
use crate::session_runtime_api::{Result, error, fields, invalid, name, storage};
use crate::turn_snapshot::{Approval, Provider, ServiceTier, TurnSnapshot};
use crate::{State, history::Fields, runtime_state, session_model};
use serde_json::{
    Map, Value, json,
    value::{RawValue, to_raw_value},
};
use std::sync::Arc;

fn text<'a>(params: &'a Value, key: &str) -> Result<Option<&'a str>> {
    params
        .get(key)
        .map(|value| value.as_str().ok_or_else(invalid))
        .transpose()
}

fn change(changes: &mut Map<String, Value>, key: &str, before: Option<&str>, after: Option<&str>) {
    if after.is_some() && before != after {
        changes.insert(key.into(), json!({"from": before, "to": after}));
    }
}

fn context(record: &crate::registry::Record, field: &str) -> Option<f64> {
    let value = record
        .get("context")
        .and_then(|raw| serde_json::from_str::<Value>(raw.get()).ok())?;
    value[field].as_f64().filter(|n| n.is_finite() && *n > 0.0)
}

pub(crate) async fn execute(
    state: Arc<State>,
    params: Value,
    client: ClientKind,
) -> Result<Box<RawValue>> {
    fields(
        &params,
        &[
            "name",
            "model",
            "effort",
            "approval",
            "serviceTier",
            "confirm",
            "grant",
            "consentRev",
            "rememberAccess",
        ],
    )?;
    let name = name(&params)?;
    let confirm = params
        .get("confirm")
        .map(|v| v.as_bool().ok_or_else(invalid))
        .transpose()?
        .unwrap_or(false);
    let remember = params
        .get("rememberAccess")
        .map(|v| v.as_bool().ok_or_else(invalid))
        .transpose()?
        .unwrap_or(false);
    let requested_grant = match text(&params, "grant")? {
        None => None,
        Some("cli-once") => Some(SessionGrant::CliOnce),
        _ => return Err(invalid()),
    };
    let consent_rev = params
        .get("consentRev")
        .map(|v| {
            v.as_u64()
                .filter(|n| *n <= crate::journal::MAX_EVENT_ID)
                .ok_or_else(invalid)
        })
        .transpose()?;
    let selection = SelectionConfirmation {
        confirm,
        consent_rev,
        requested_grant,
        client,
    };
    let model = text(&params, "model")?.map(str::to_owned);
    let effort = text(&params, "effort")?.map(str::to_owned);
    let approval = match text(&params, "approval")? {
        None => None,
        Some("read-only") => Some(Approval::ReadOnly),
        Some("ask") => Some(Approval::Ask),
        Some("workspace") => Some(Approval::Workspace),
        Some("full") => Some(Approval::Full),
        Some("inherit") => Some(Approval::Inherit),
        _ => return Err(invalid()),
    };
    let tier = match text(&params, "serviceTier")? {
        None => None,
        Some("default") => Some(ServiceTier::Default),
        Some("fast") => Some(ServiceTier::Fast),
        _ => return Err(invalid()),
    };
    if model.is_none() && effort.is_none() && approval.is_none() && tier.is_none() {
        return Err(invalid());
    }
    let host_job = state.host_jobs.track();
    tokio::task::spawn_blocking(move || {
        let _host_job = host_job;
        let consent = runtime_state::consent(&state).map_err(|_| storage())?;
        let mut consent_guard = consent.lock().map_err(|_| storage())?;
        let consent = consent_guard.read().map_err(|_| storage())?.facts();
        let mut store = state.store.lock().map_err(|_| storage())?;
        let mut registry = state.registry.lock().map_err(|_| storage())?;
        let record = registry.find(&name).ok_or_else(|| error("not_found", "session not found"))?;
        let snapshot = TurnSnapshot::try_from(record).map_err(|_| invalid())?;
        let now = &snapshot.settings;
        let mut next = now.clone();
        let provider = snapshot.provider;
        if provider == Provider::Zcode && (model.is_some() || effort.is_some()) {
            return Err(invalid());
        }
        let mut changes = Map::new();
        if let Some(model) = model {
            if provider == Provider::Claude && now.model.as_deref() != Some(&model)
                && !["haiku","sonnet","opus","fable"].contains(&model.as_str())
            {
                return Err(invalid());
            }
            if now.model.as_deref() != Some(&model) && !confirm
                && let Some(used) = context(record, "used")
                && let Some(window) = registry.records().iter().filter(|row| row.scalar("model").as_deref() == Some(&model))
                    .filter_map(|row| context(row, "window")).next_back()
                && used > window
            {
                return Err(error("needs_confirm", "the known model context is smaller than the current conversation"));
            }
            change(&mut changes, "model", now.model.as_deref(), Some(&model));
            next.model = Some(model);
        }
        if let Some(effort) = effort {
            let known = matches!(effort.as_str(), "low" | "medium" | "high" | "xhigh" | "max")
                || (provider == Provider::Codex && effort == "ultra");
            if !known && (now.effort.as_deref() != Some(&effort) || changes.contains_key("model")) {
                return Err(invalid());
            }
            change(&mut changes, "effort", now.effort.as_deref(), Some(&effort));
            next.effort = Some(effort);
        }
        if let Some(tier) = tier {
            change(&mut changes, "serviceTier", Some(now.service_tier.unwrap_or(ServiceTier::Default).as_str()), Some(tier.as_str()));
            next.service_tier = Some(tier);
        }

        let old_grant = (record.scalar("grant").as_deref() == Some("cli-once")).then_some(SessionGrant::CliOnce);
        let inherit_mode = if approval.is_some() && (now.approval == Approval::Inherit || approval == Some(Approval::Inherit)) {
            if provider != Provider::Claude {
                return Err(invalid());
            }
            Some(crate::session_folder::settings(&state.home, state.test_mode)?
                .effective_mode(&snapshot.cwd, record.scalar("settingSources").as_deref())
                .map_err(|_| error("provider_unavailable", "Claude settings are unavailable"))?)
        } else {
            None
        };
        let facts = AccessFacts { provider, desired: now.approval, session_grant: old_grant,
            effective_inherit_mode: inherit_mode, inherit_seen: record.scalar("inheritSeen"), consent };
        let selected = approval.map(|desired| AccessFacts { desired, inherit_seen: None, ..facts.clone() });
        let validated = host_policy::validate_configure_selection(&facts, selected.as_ref(), selection)
            .map_err(|problem| match problem {
                host_policy::PolicyError::InvalidParams => invalid(),
                host_policy::PolicyError::Forbidden => error("forbidden", "this client cannot grant terminal access"),
                host_policy::PolicyError::ConsentRequired => error("consent_required", "full access requires consent"),
                host_policy::PolicyError::ConsentChanged => error("consent_changed", "full access consent changed"),
            })?;
        let grant = host_policy::session_grant_after_selection(now.approval, old_grant, approval, validated);
        if let Some(approval) = approval
            && approval != now.approval
        {
            if now.browser.is_some() || record.get("browserSuspended").is_some() {
                return Err(error("unsupported", "changing access for a browser session is not available"));
            }
            if approval != Approval::ReadOnly
                && crate::host_paths::covers_pult_home(&snapshot.cwd, &state.home).map_err(|_| invalid())?
            {
                return Err(invalid());
            }
            change(&mut changes, "approval", Some(now.approval.as_str()), Some(approval.as_str()));
            next.approval = approval;
        }
        next.validate(provider).map_err(|_| invalid())?;
        let remember = if remember && client == ClientKind::Shell && changes.contains_key("approval") {
            crate::session_folder::RememberAccess::capture(&json!({
                "kind": provider.as_str(),
                "scope": record.scalar("scope"),
                "cwd": snapshot.cwd,
                "approval": next.approval.as_str(),
                "approvalOrigin": "explicit",
                "consentRev": selection.consent_rev,
            }))
        } else {
            None
        };
        let grant_changed = grant != old_grant;
        let changed = !changes.is_empty() || grant_changed;
        let record = if changed {
            registry.update_checked(&snapshot.key, |record| {
                for (field, entry) in &changes {
                    if field == "approval" {
                        record.remove("inheritSeen");
                        if next.approval == Approval::Ask {
                            record.remove("approval");
                            continue;
                        }
                    }
                    record.set_raw(field, to_raw_value(&entry["to"])?);
                }
                if let Some(SessionGrant::CliOnce) = grant {
                    record.set_raw("grant", to_raw_value("cli-once")?);
                } else {
                    record.remove("grant");
                }
                Ok(())
            })
        } else {
            Ok(record.clone())
        };
        let poisoned = registry.write_poisoned();
        drop(registry);
        drop(consent_guard);
        if poisoned {
            drop(store);
            state.execution_storage_failed();
            return Err(storage());
        }
        let record = record.map_err(|_| storage())?;
        if changed {
            let mut data = json!({"changes":changes,"when":"next_turn"});
            if grant_changed && grant == Some(SessionGrant::CliOnce) && changes.is_empty() {
                data["access"] = json!("granted");
            }
            let result = store.append(json!({"sessionId":name,"provider":provider.as_str(),"kind":"session.configured","data":data}));
            let last = store.last_id();
            let degraded = store.projection_error().is_some();
            drop(store);
            if result.is_err() {
                state.execution_storage_failed();
                return Err(storage());
            }
            state.publish_commit(last, degraded);
        }
        if let Some(remember) = remember {
            let _ = remember.save(&state);
        }
        let public = session_model::public_record(&record).map_err(|_| storage())?;
        let mut result = Fields::parse(&public).map_err(|_| storage())?;
        result.set("changes", to_raw_value(&changes).map_err(|_| storage())?);
        result.set("when", to_raw_value("next_turn").map_err(|_| storage())?);
        result.into_raw().map_err(|_| storage())
    }).await.map_err(|_| storage())?
}
