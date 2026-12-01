//! Park only a detached, exactly owned Claude process. A stopping slot keeps
//! its identity until the holder proves cleanup, including at daemon shutdown.
use crate::{turn_driver::WorkerError, turn_snapshot::SessionKey, worker_process::Process};
use serde_json::{Value, json};
use std::collections::{BTreeSet, HashMap};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::{Notify, oneshot};
use tokio::time::Instant;

const CONTROL_TIMEOUT: Duration = Duration::from_secs(8);
pub(crate) const AUDITED_VERSION: &str = "2.1.333";

fn unavailable() -> WorkerError {
    WorkerError {
        code: "cleanup_unconfirmed".into(),
        message: "Claude warm process could not be retired".into(),
    }
}

pub(crate) async fn control(
    process: &mut Process,
    id: &str,
    request: Value,
    completed_input: Option<&str>,
) -> Option<Value> {
    tokio::time::timeout(CONTROL_TIMEOUT, async {
        process
            .send(&json!({"type":"control_request","request_id":id,"request":request}))
            .await
            .ok()?;
        // A matched final command event can follow result. Any other output
        // belongs to an unqualified protocol or an autonomous turn.
        for _ in 0..2 {
            let frame = process.recv().await.ok()??;
            if frame["type"] == "command_lifecycle"
                && frame["state"] == "completed"
                && frame["command_uuid"]
                    .as_str()
                    .is_some_and(|id| Some(id) == completed_input)
                && frame["parent_tool_use_id"].is_null()
            {
                continue;
            }
            let response = &frame["response"];
            return (frame["type"] == "control_response"
                && response["request_id"] == id
                && response["subtype"] == "success"
                && response["response"].is_object())
            .then(|| response["response"].clone());
        }
        None
    })
    .await
    .ok()
    .flatten()
}

fn names(value: &Value) -> Option<BTreeSet<&str>> {
    let list = value.as_array()?;
    let found = list
        .iter()
        .map(Value::as_str)
        .collect::<Option<BTreeSet<_>>>()?;
    (found.len() == list.len()).then_some(found)
}

pub(crate) async fn rotate(
    process: &mut Process,
    input_id: &str,
    previous_input: Option<&str>,
    servers: Value,
    removed: &BTreeSet<&str>,
) -> bool {
    let Some(servers) = servers.as_object() else {
        return false;
    };
    let expected: BTreeSet<&str> = servers.keys().map(String::as_str).collect();
    let Some(response) = control(
        process,
        &format!("{input_id}:rotate"),
        json!({"subtype":"mcp_set_servers","servers":servers}),
        previous_input,
    )
    .await
    else {
        return false;
    };
    if names(&response["added"]).as_ref() != Some(&expected)
        || names(&response["removed"]).as_ref() != Some(removed)
        || !response["errors"]
            .as_object()
            .is_some_and(|errors| errors.is_empty())
    {
        return false;
    }
    let Some(status) = control(
        process,
        &format!("{input_id}:mcp-state"),
        json!({"subtype":"mcp_status"}),
        None,
    )
    .await
    else {
        return false;
    };
    let Some(registrations) = status["mcpServers"].as_array() else {
        return false;
    };
    let actual = registrations
        .iter()
        .map(|server| {
            if server["status"] == "connected" && server["scope"] == "dynamic" {
                server["name"].as_str()
            } else {
                None
            }
        })
        .collect::<Option<BTreeSet<_>>>();
    registrations.len() == expected.len() && actual == Some(expected)
}

pub(crate) struct Parked {
    pub process: Process,
    pub native: String,
    pub settings: crate::turn_snapshot::TurnSnapshot,
    pub approval: crate::turn_snapshot::Approval,
    pub launch: crate::worker_process::Launch,
    pub setting_sources: Option<String>,
    pub stamp: crate::claude_settings::WarmStamp,
    pub expires: Instant,
}
impl Parked {
    pub(crate) fn expired(&self) -> bool {
        Instant::now() >= self.expires
    }
}
enum Slot {
    Ready(Arc<()>, Box<Parked>, oneshot::Sender<()>),
    Retiring(Arc<()>, bool),
}
#[derive(Default)]
struct Slots {
    closed: bool,
    by_session: HashMap<SessionKey, Slot>,
}
pub(crate) struct Pool {
    slots: Mutex<Slots>,
    changed: Notify,
    runtime: tokio::runtime::Handle,
}
impl Pool {
    pub(crate) fn new(runtime: tokio::runtime::Handle) -> Arc<Self> {
        Arc::new(Self {
            slots: Mutex::new(Slots::default()),
            changed: Notify::new(),
            runtime,
        })
    }
    pub(crate) fn take(&self, key: &SessionKey) -> Result<Option<Parked>, WorkerError> {
        let mut slots = self.slots.lock().expect("Claude warm pool");
        if slots.closed || matches!(slots.by_session.get(key), Some(Slot::Retiring(..))) {
            return Err(unavailable());
        }
        match slots.by_session.remove(key) {
            Some(Slot::Ready(_, parked, retained)) => {
                drop(retained);
                Ok(Some(*parked))
            }
            None => Ok(None),
            Some(Slot::Retiring(..)) => unreachable!("checked under the same lock"),
        }
    }
    pub(crate) fn park(
        self: &Arc<Self>,
        key: &SessionKey,
        slot: Box<Parked>,
        limit: usize,
    ) -> Result<(), Box<Parked>> {
        let stamp = Arc::new(());
        let expiry = slot.expires;
        let (retained, dropped) = oneshot::channel();
        {
            let mut slots = self.slots.lock().expect("Claude warm pool");
            if slots.closed || slots.by_session.len() >= limit || slots.by_session.contains_key(key)
            {
                return Err(slot);
            }
            slots
                .by_session
                .insert(key.clone(), Slot::Ready(stamp.clone(), slot, retained));
        }
        let pool = self.clone();
        let key = key.clone();
        self.runtime.spawn(async move {
            tokio::select! {
                _ = tokio::time::sleep_until(expiry) => { pool.retire(&key, Some(&stamp)); }
                _ = dropped => {}
            }
        });
        Ok(())
    }
    fn retire(self: &Arc<Self>, key: &SessionKey, expected: Option<&Arc<()>>) -> bool {
        let (stamp, mut parked) = {
            let mut slots = self.slots.lock().expect("Claude warm pool");
            let Some(slot) = slots.by_session.get_mut(key) else {
                return false;
            };
            let Slot::Ready(stamp, _, _) = slot else {
                return true;
            };
            if expected.is_some_and(|current| !Arc::ptr_eq(stamp, current)) {
                return false;
            }
            let stamp = stamp.clone();
            let Slot::Ready(_, parked, _) =
                std::mem::replace(slot, Slot::Retiring(stamp.clone(), false))
            else {
                unreachable!("exact ready slot")
            };
            (stamp, parked)
        };
        let pool = self.clone();
        let key = key.clone();
        self.runtime.spawn(async move {
            loop {
                let success = parked.process.stop().await.is_ok();
                {
                    let mut slots = pool.slots.lock().expect("Claude warm pool");
                    if let Some(Slot::Retiring(current, failed)) = slots.by_session.get_mut(&key)
                        && Arc::ptr_eq(current, &stamp)
                    {
                        if success {
                            slots.by_session.remove(&key);
                        } else {
                            *failed = true;
                        }
                    }
                }
                pool.changed.notify_waiters();
                if success {
                    return;
                }
                tokio::time::sleep(Duration::from_secs(1)).await;
            }
        });
        true
    }
    pub(crate) fn stop(self: &Arc<Self>, key: &SessionKey) -> bool {
        self.retire(key, None)
    }
    pub(crate) fn stop_name(self: &Arc<Self>, name: &str) -> bool {
        let keys: Vec<_> = self
            .slots
            .lock()
            .expect("Claude warm pool")
            .by_session
            .keys()
            .filter(|key| key.name == name)
            .cloned()
            .collect();
        let mut stopped = false;
        for key in keys {
            stopped |= self.stop(&key);
        }
        stopped
    }
    pub(crate) fn close(self: &Arc<Self>) {
        let keys: Vec<_> = {
            let mut slots = self.slots.lock().expect("Claude warm pool");
            slots.closed = true;
            slots.by_session.keys().cloned().collect()
        };
        for key in keys {
            self.stop(&key);
        }
        self.changed.notify_waiters();
    }
    pub(crate) async fn drained(&self) -> Result<(), WorkerError> {
        loop {
            let changed = self.changed.notified();
            tokio::pin!(changed);
            changed.as_mut().enable();
            {
                let slots = self.slots.lock().expect("Claude warm pool");
                if slots.by_session.is_empty() {
                    return Ok(());
                }
                if slots
                    .by_session
                    .values()
                    .any(|slot| matches!(slot, Slot::Retiring(_, true)))
                {
                    return Err(unavailable());
                }
            }
            changed.await;
        }
    }
}
