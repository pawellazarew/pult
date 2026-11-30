//! Daemon-owned scheduled tasks in the format shared with the Node daemon.
use crate::registry::owner_private_file;
use crate::session_runtime_api::{self as api, Error};
use crate::{
    State, host_policy,
    turn_snapshot::{Approval, Provider},
};
use chrono::{
    Datelike, Duration as CalendarDuration, Local, NaiveDateTime, NaiveTime, TimeZone, Utc,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json, value::RawValue};
use std::fs::{self, File};
use std::io::Write;
use std::os::unix::fs::MetadataExt;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

pub(crate) const METHODS: &[&str] = &[
    "schedule.list",
    "schedule.put",
    "schedule.enable",
    "schedule.remove",
    "schedule.run",
];
const FILE: &str = "schedules.json";
const MAX_TASKS: usize = 20;
const MAX_RUNS: usize = 15;
const DAY: i64 = 86_400_000;

#[derive(Clone, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum Timing {
    Once { at: i64 },
    Daily { time: String },
    Weekly { time: String, days: Vec<u32> },
}

impl Timing {
    fn validate(&mut self, now: i64) -> Result<(), Error> {
        match self {
            Self::Once { at } if *at > now && *at <= now + 3660 * DAY => Ok(()),
            Self::Once { .. } => Err(invalid()),
            Self::Daily { time } => parse_time(time).map(|_| ()).ok_or_else(invalid),
            Self::Weekly { time, days } => {
                if parse_time(time).is_none()
                    || days.is_empty()
                    || days.len() > 7
                    || days.iter().any(|day| *day > 6)
                {
                    return Err(invalid());
                }
                days.sort_unstable();
                days.dedup();
                Ok(())
            }
        }
    }

    fn after(&self, after: i64) -> Option<i64> {
        let (time, days) = match self {
            Self::Once { at } => return (*at > after).then_some(*at),
            Self::Daily { time } => (time, None),
            Self::Weekly { time, days } => (time, Some(days)),
        };
        let time = parse_time(time)?;
        let start = Local.timestamp_millis_opt(after).single()?.date_naive();
        for offset in 0..=7 {
            let date = start.checked_add_days(chrono::Days::new(offset))?;
            if days.is_some_and(|days| !days.contains(&date.weekday().num_days_from_sunday())) {
                continue;
            }
            if let Some(at) = local_time(date.and_time(time))
                && at > after
            {
                return Some(at);
            }
        }
        None
    }
}

fn parse_time(time: &str) -> Option<NaiveTime> {
    let bytes = time.as_bytes();
    if bytes.len() != 5
        || bytes[2] != b':'
        || bytes
            .iter()
            .enumerate()
            .any(|(i, n)| i != 2 && !n.is_ascii_digit())
    {
        return None;
    }
    NaiveTime::parse_from_str(time, "%H:%M").ok()
}

fn local_time(time: NaiveDateTime) -> Option<i64> {
    if let Some(valid) = Local.from_local_datetime(&time).earliest() {
        return Some(valid.timestamp_millis());
    }
    // JavaScript Date advances a nonexistent wall-clock time by the gap.
    let before = time.checked_sub_signed(CalendarDuration::hours(26))?;
    let after = time.checked_add_signed(CalendarDuration::hours(26))?;
    let before = Local
        .from_local_datetime(&before)
        .earliest()?
        .offset()
        .local_minus_utc();
    let after = Local
        .from_local_datetime(&after)
        .earliest()?
        .offset()
        .local_minus_utc();
    let adjusted = time.checked_add_signed(CalendarDuration::seconds(i64::from(after - before)))?;
    Local
        .from_local_datetime(&adjusted)
        .earliest()
        .map(|valid| valid.timestamp_millis())
}

#[derive(Clone, Deserialize, Eq, PartialEq, Serialize)]
struct Folder {
    path: String,
    dev: String,
    ino: String,
}

impl Folder {
    fn capture(cwd: &Path) -> Result<Self, Error> {
        let changed = || {
            api::error(
                "folder_changed",
                "scheduled task folder is unavailable or changed",
            )
        };
        let path = cwd.canonicalize().map_err(|_| changed())?;
        let info = fs::metadata(&path).map_err(|_| changed())?;
        if !info.is_dir() {
            return Err(changed());
        }
        Ok(Self {
            path: path.to_str().ok_or_else(changed)?.into(),
            dev: info.dev().to_string(),
            ino: info.ino().to_string(),
        })
    }
}

#[derive(Clone, Deserialize, Serialize)]
struct Input {
    title: String,
    prompt: String,
    cwd: String,
    provider: String,
    approval: String,
    timing: Timing,
}

impl Input {
    fn provider(&self) -> Result<Provider, Error> {
        match self.provider.as_str() {
            "codex" => Ok(Provider::Codex),
            "claude" => Ok(Provider::Claude),
            "zcode" => Ok(Provider::Zcode),
            _ => Err(invalid()),
        }
    }

    fn approval(&self) -> Result<Approval, Error> {
        match self.approval.as_str() {
            "ask" => Ok(Approval::Ask),
            "read-only" => Ok(Approval::ReadOnly),
            "workspace" => Ok(Approval::Workspace),
            "full" => Ok(Approval::Full),
            _ => Err(invalid()),
        }
    }

    fn validate(&mut self, now: i64) -> Result<(), Error> {
        let title =
            crate::session_model::normalize_title(&self.title.encode_utf16().collect::<Vec<_>>())
                .filter(|title| crate::session_model::title_length(title) <= 60)
                .ok_or_else(invalid)?;
        self.title = String::from_utf16(&title).map_err(|_| invalid())?;
        if self
            .prompt
            .trim_matches(crate::runtime_config::js_space)
            .is_empty()
            || self.prompt.len() > 8192
            || self
                .prompt
                .bytes()
                .any(|c| matches!(c, 0..=8 | 11 | 12 | 14..=31))
            || self.cwd.encode_utf16().count() > 4096
            || self.cwd.contains('\0')
            || !Path::new(&self.cwd).is_absolute()
        {
            return Err(invalid());
        }
        self.prompt = self
            .prompt
            .trim_matches(crate::runtime_config::js_space)
            .to_owned();
        self.provider()?;
        self.approval()?;
        self.timing.validate(now)
    }
}

#[derive(Clone, Copy, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
enum RunStatus {
    Starting,
    Started,
    Missed,
    Failed,
    Interrupted,
}

#[derive(Clone, Deserialize, Serialize)]
struct Run {
    id: String,
    at: i64,
    manual: bool,
    status: RunStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    session: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

impl Run {
    fn new(at: i64, manual: bool, status: RunStatus) -> Result<Self, Error> {
        Ok(Self {
            id: uuid()?,
            at,
            manual,
            status,
            session: None,
            error: None,
        })
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Task {
    #[serde(flatten)]
    input: Input,
    id: String,
    enabled: bool,
    next_at: Option<i64>,
    runs: Vec<Run>,
    folder: Folder,
    #[serde(skip_serializing_if = "Option::is_none")]
    consent_rev: Option<u64>,
}

impl Task {
    fn starting(&self) -> bool {
        self.runs
            .iter()
            .any(|run| run.status == RunStatus::Starting)
    }

    fn note(&mut self, run: Run) {
        self.runs.insert(0, run);
        if self.runs.len() > MAX_RUNS {
            let drop = self
                .runs
                .iter()
                .rposition(|run| run.status != RunStatus::Starting)
                .unwrap_or(MAX_RUNS);
            self.runs.remove(drop);
        }
    }
}

pub(crate) struct ScheduleStore {
    tasks: Vec<Task>,
    poisoned: bool,
}
type Job = (Task, Run);

fn invalid() -> Error {
    api::error("invalid_params", "invalid scheduled task")
}

fn unavailable() -> Error {
    api::error(
        "internal",
        "scheduled tasks are unavailable; inspect the daemon log",
    )
}

fn uuid() -> Result<String, Error> {
    let mut bytes = [0; 16];
    getrandom::fill(&mut bytes).map_err(|_| unavailable())?;
    bytes[6] = (bytes[6] & 15) | 64;
    bytes[8] = (bytes[8] & 63) | 128;
    let [a, b, c, d, e, f, g, h, i, j, k, l, m, n, o, p] = bytes;
    Ok(format!(
        "{a:02x}{b:02x}{c:02x}{d:02x}-{e:02x}{f:02x}-{g:02x}{h:02x}-{i:02x}{j:02x}-{k:02x}{l:02x}{m:02x}{n:02x}{o:02x}{p:02x}"
    ))
}

fn session_for(state: &State, run_id: &str) -> Result<Option<String>, Error> {
    let registry = state.registry.lock().map_err(|_| unavailable())?;
    Ok(registry
        .records()
        .iter()
        .find(|row| row.scalar("startRequest").as_deref() == Some(run_id))
        .map(|row| row.name().to_owned()))
}

impl ScheduleStore {
    fn open(state: &State) -> Result<Self, Error> {
        let bytes = owner_private_file::read(
            &state.home,
            Path::new(FILE),
            1024 * 1024,
            owner_private_file::Policy {
                private_config: true,
            },
        )
        .map_err(|_| unavailable())?;
        let mut tasks: Vec<Task> = bytes
            .map(|bytes| serde_json::from_slice(&bytes))
            .transpose()
            .map_err(|_| unavailable())?
            .unwrap_or_default();
        if tasks.len() > MAX_TASKS
            || tasks.iter().any(|task| {
                task.runs.len() > MAX_RUNS
                    || !crate::start_status::valid_request(&task.id)
                    || task
                        .runs
                        .iter()
                        .any(|run| !crate::start_status::valid_request(&run.id))
            })
        {
            return Err(unavailable());
        }
        let mut ids = std::collections::HashSet::new();
        for task in &mut tasks {
            let at = match task.input.timing {
                Timing::Once { at } => at,
                _ => 1,
            };
            let safe_time = |at: i64| (0..=crate::journal::MAX_EVENT_ID as i64).contains(&at);
            if !safe_time(at)
                || task.next_at.is_some_and(|at| !safe_time(at))
                || !ids.insert(task.id.clone())
                || task
                    .runs
                    .iter()
                    .any(|run| !safe_time(run.at) || !ids.insert(run.id.clone()))
            {
                return Err(unavailable());
            }
            task.input
                .validate(at.saturating_sub(1))
                .map_err(|_| unavailable())?;
        }
        let mut changed = false;
        for task in &mut tasks {
            for run in &mut task.runs {
                if run.status == RunStatus::Starting {
                    run.status = RunStatus::Interrupted;
                    run.session = session_for(state, &run.id)?;
                    changed = true;
                }
            }
        }
        if changed {
            Self::save(state, &tasks).map_err(|_| unavailable())?;
        }
        Ok(Self {
            tasks,
            poisoned: false,
        })
    }

    fn save(state: &State, tasks: &[Task]) -> anyhow::Result<()> {
        let mut temporary = tempfile::NamedTempFile::new_in(&state.home)?;
        serde_json::to_writer(&mut temporary, tasks)?;
        temporary.write_all(b"\n")?;
        temporary.as_file().sync_all()?;
        temporary.persist(state.home.join(FILE))?;
        File::open(&state.home)?.sync_all()?;
        Ok(())
    }

    fn mutate<T>(
        &mut self,
        state: &State,
        action: impl FnOnce(&mut Vec<Task>) -> Result<(T, bool), Error>,
    ) -> Result<T, Error> {
        let mut next = self.tasks.clone();
        let (value, changed) = action(&mut next)?;
        if changed {
            if Self::save(state, &next).is_err() {
                self.poisoned = true;
                return Err(unavailable());
            }
            self.tasks = next;
        }
        Ok(value)
    }

    fn public(&self, state: &State) -> Result<Value, Error> {
        let sessions: std::collections::HashMap<_, _> = state
            .registry
            .lock()
            .map_err(|_| unavailable())?
            .records()
            .iter()
            .filter_map(|row| {
                row.scalar("startRequest")
                    .map(|id| (row.name().to_owned(), id))
            })
            .collect();
        let mut tasks = Vec::new();
        for task in &self.tasks {
            let mut value = serde_json::to_value(task).map_err(|_| unavailable())?;
            let fields = value.as_object_mut().ok_or_else(unavailable)?;
            fields.remove("folder");
            fields.remove("consentRev");
            if let Some(runs) = value["runs"].as_array_mut() {
                for (run, item) in task.runs.iter().zip(runs) {
                    if let Some(name) = run.session.as_deref()
                        && sessions.get(name) != Some(&run.id)
                    {
                        item.as_object_mut()
                            .ok_or_else(unavailable)?
                            .remove("session");
                    }
                }
            }
            tasks.push(value);
        }
        Ok(json!({ "schedules": tasks }))
    }

    fn tick(&mut self, state: &State, launch: bool) -> Result<Vec<Job>, Error> {
        let now = Utc::now().timestamp_millis();
        if !self
            .tasks
            .iter()
            .any(|task| task.enabled && task.next_at.is_some_and(|at| at <= now))
        {
            return Ok(Vec::new());
        }
        self.mutate(state, |tasks| {
            let mut jobs = Vec::new();
            for task in tasks {
                let Some(at) = task.next_at.filter(|at| task.enabled && *at <= now) else {
                    continue;
                };
                let limit = now - MAX_RUNS as i64 * 8 * DAY;
                let mut due = if at < limit && !matches!(task.input.timing, Timing::Once { .. }) {
                    task.input.timing.after(limit)
                } else {
                    Some(at)
                };
                while let Some(at) = due.filter(|at| *at <= now) {
                    due = task.input.timing.after(at);
                    let latest = due.is_none_or(|next| next > now);
                    if latest && launch && now - at <= 30_000 && !task.starting() {
                        let run = Run::new(at, false, RunStatus::Starting)?;
                        task.note(run.clone());
                        jobs.push((task.clone(), run));
                    } else {
                        task.note(Run::new(at, false, RunStatus::Missed)?);
                    }
                }
                task.next_at = due;
            }
            Ok((jobs, true))
        })
    }
}

fn index(tasks: &[Task], id: &Value) -> Result<usize, Error> {
    tasks
        .iter()
        .position(|task| id.as_str() == Some(&task.id))
        .ok_or_else(|| api::error("not_found", "schedule not found"))
}

fn authorize(state: &State, input: &Input, params: &Value) -> Result<(Folder, Option<u64>), Error> {
    let folder = Folder::capture(Path::new(&input.cwd))?;
    if crate::host_paths::covers_pult_home(Path::new(&folder.path), &state.home)
        .map_err(|_| invalid())?
    {
        return Err(invalid());
    }
    if input.approval()? != Approval::Full {
        return Ok((folder, None));
    }
    let rev = params["consentRev"]
        .as_u64()
        .filter(|rev| *rev <= crate::journal::MAX_EVENT_ID)
        .ok_or_else(|| {
            api::error(
                "consent_required",
                "confirm full access for this scheduled task",
            )
        })?;
    let stored = crate::runtime_state::consent(state).map_err(|_| unavailable())?;
    let consent = stored
        .lock()
        .map_err(|_| unavailable())?
        .read()
        .map_err(|_| unavailable())?
        .facts();
    host_policy::validate_full_selection(
        &host_policy::AccessFacts {
            provider: input.provider()?,
            desired: Approval::Full,
            effective_inherit_mode: None,
            inherit_seen: None,
            session_grant: None,
            consent,
        },
        host_policy::SelectionConfirmation {
            confirm: params["confirm"] == true,
            consent_rev: Some(rev),
            requested_grant: None,
            client: host_policy::ClientKind::Other,
        },
    )
    .map_err(|error| {
        api::error(
            error.code(),
            "full access for this scheduled task was not confirmed",
        )
    })?;
    Ok((folder, Some(rev)))
}

fn put(store: &mut ScheduleStore, state: &State, params: &Value) -> Result<(), Error> {
    let now = Utc::now().timestamp_millis();
    let mut input: Input = serde_json::from_value(params.clone()).map_err(|_| invalid())?;
    input.validate(now)?;
    let (folder, consent_rev) = authorize(state, &input, params)?;
    store.mutate(state, |tasks| {
        let existing = params.get("id").map(|id| index(tasks, id)).transpose()?;
        if let Some(existing) = existing {
            let task = &mut tasks[existing];
            task.input = input;
            task.folder = folder;
            task.consent_rev = consent_rev;
            task.next_at = task.enabled.then(|| task.input.timing.after(now)).flatten();
        } else {
            if tasks.len() >= MAX_TASKS {
                return Err(api::error("invalid_params", "schedule limit reached (20)"));
            }
            tasks.push(Task {
                id: uuid()?,
                enabled: true,
                next_at: input.timing.after(now),
                input,
                folder,
                consent_rev,
                runs: Vec::new(),
            });
        }
        Ok(((), true))
    })
}

fn checked_folder(home: &Path, task: &Task) -> Result<(), Error> {
    if Folder::capture(Path::new(&task.input.cwd))? != task.folder
        || crate::host_paths::covers_pult_home(Path::new(&task.folder.path), home)
            .map_err(|_| invalid())?
    {
        return Err(api::error(
            "folder_changed",
            "scheduled task folder changed; save the task again",
        ));
    }
    Ok(())
}

async fn validate_folder(state: &State, task: &Task) -> Result<(), Error> {
    let task = task.clone();
    let home = state.home.clone();
    let job = state.host_jobs.track();
    tokio::task::spawn_blocking(move || {
        let _job = job;
        checked_folder(&home, &task)
    })
    .await
    .map_err(|_| unavailable())?
}

async fn launch(state: &Arc<State>, task: &Task, run_id: &str) -> Result<String, Error> {
    validate_folder(state, task).await?;
    let mut start = json!({ "kind": task.input.provider, "cwd": task.folder.path, "approval": task.input.approval,
        "title": task.input.title, "confirm": task.input.approval == "full", "requestId": run_id });
    if let Some(rev) = task.consent_rev {
        start["consentRev"] = json!(rev);
    } else if task.input.approval == "full" {
        return Err(api::error(
            "consent_required",
            "confirm full access for this scheduled task",
        ));
    }
    let record = api::execute(
        state.clone(),
        "agent.start",
        start,
        host_policy::ClientKind::Other,
        "schedule",
    )
    .await?;
    let record: Value = serde_json::from_str(record.get()).map_err(|_| unavailable())?;
    let name = record["name"].as_str().ok_or_else(unavailable)?;
    validate_folder(state, task).await?;
    api::execute(
        state.clone(),
        "agent.prompt",
        json!({"name": name, "text": task.input.prompt}),
        host_policy::ClientKind::Other,
        "schedule",
    )
    .await?;
    Ok(name.into())
}

async fn finish(state: Arc<State>, (task, mut run): Job) -> Result<(), Error> {
    match launch(&state, &task, &run.id).await {
        Ok(session) => {
            run.session = Some(session);
            run.status = RunStatus::Started;
        }
        Err(error) => {
            run.status = RunStatus::Failed;
            run.error = Some(
                crate::redaction::redact_string(error.message)
                    .chars()
                    .take(400)
                    .collect(),
            );
        }
    }
    blocking(state, move |state, store| {
        if run.session.is_none() {
            run.session = session_for(state, &run.id)?;
        }
        store.mutate(state, |tasks| {
            let i = index(tasks, &json!(task.id))?;
            let current = tasks[i]
                .runs
                .iter_mut()
                .find(|row| row.id == run.id)
                .ok_or_else(unavailable)?;
            *current = run;
            Ok(((), true))
        })
    })
    .await
}

async fn blocking<T: Send + 'static>(
    state: Arc<State>,
    operation: impl FnOnce(&State, &mut ScheduleStore) -> Result<T, Error> + Send + 'static,
) -> Result<T, Error> {
    let job = state.host_jobs.track();
    tokio::task::spawn_blocking(move || {
        let _job = job;
        if *state.stop.borrow() {
            return Err(unavailable());
        }
        let mut store = state.schedules.lock().map_err(|_| unavailable())?;
        let store = store
            .as_mut()
            .filter(|store| !store.poisoned)
            .ok_or_else(unavailable)?;
        operation(&state, store)
    })
    .await
    .map_err(|_| unavailable())?
}

pub(crate) async fn boot(state: &Arc<State>) {
    let state = state.clone();
    let init = state.clone();
    let opened = tokio::task::spawn_blocking(move || {
        let mut store = ScheduleStore::open(&init)?;
        store.tick(&init, false)?;
        *init.schedules.lock().map_err(|_| unavailable())? = Some(store);
        Ok::<(), Error>(())
    })
    .await;
    if !matches!(opened, Ok(Ok(()))) {
        eprintln!("scheduled tasks unavailable during startup");
        return;
    }
    let mut shutdown = state.stop.subscribe();
    tokio::spawn(async move {
        let mut timer = tokio::time::interval(Duration::from_secs(1));
        timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            tokio::select! {
                _ = shutdown.changed() => break,
                _ = timer.tick() => {
                    match blocking(state.clone(), |state, store| store.tick(state, true)).await {
                        Ok(jobs) => {
                            for job in jobs {
                                let state = state.clone();
                                let tracked = state.host_jobs.track();
                                tokio::spawn(async move {
                                    let _tracked = tracked;
                                    if finish(state, job).await.is_err() { eprintln!("could not persist scheduled run outcome"); }
                                });
                            }
                        }
                        Err(_) => {
                            eprintln!("scheduled task storage unavailable");
                            break;
                        }
                    }
                }
            }
        }
    });
}

pub(crate) fn execute(
    state: Arc<State>,
    method: &str,
    params: Value,
) -> crate::turn_driver::Task<Result<Box<RawValue>, Error>> {
    let method = method.to_owned();
    let tracked = state.host_jobs.track();
    let task = tokio::spawn(async move {
        let _tracked = tracked;
        if method == "schedule.run" {
            let job = blocking(state.clone(), move |state, store| {
                store.mutate(state, |tasks| {
                    let i = index(tasks, &params["id"])?;
                    let task = &mut tasks[i];
                    if task.starting() {
                        return Err(api::error("invalid_params", "schedule is already starting"));
                    }
                    let run = Run::new(Utc::now().timestamp_millis(), true, RunStatus::Starting)?;
                    task.note(run.clone());
                    Ok(((task.clone(), run), true))
                })
            })
            .await?;
            finish(state, job).await?;
            return api::raw(json!({}));
        }
        blocking(state, move |state, store| {
            if method == "schedule.list" {
                return api::raw(store.public(state)?);
            }
            if method == "schedule.put" {
                put(store, state, &params)?;
            } else {
                store.mutate(state, |tasks| {
                    let i = index(tasks, &params["id"])?;
                    if method == "schedule.remove" {
                        if tasks[i].starting() {
                            return Err(api::error(
                                "invalid_params",
                                "schedule is already starting",
                            ));
                        }
                        tasks.remove(i);
                    } else {
                        let enabled = params["enabled"].as_bool().ok_or_else(invalid)?;
                        let task = &mut tasks[i];
                        if task.enabled == enabled {
                            return Ok(((), false));
                        }
                        task.enabled = enabled;
                        task.next_at = enabled
                            .then(|| task.input.timing.after(Utc::now().timestamp_millis()))
                            .flatten();
                    }
                    Ok(((), true))
                })?;
            }
            api::raw(json!({}))
        })
        .await
    });
    Box::pin(async move { task.await.map_err(|_| unavailable())? })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn local(date: u32, hour: u32, minute: u32) -> i64 {
        Local
            .with_ymd_and_hms(2026, 11, date, hour, minute, 0)
            .earliest()
            .unwrap()
            .timestamp_millis()
    }

    #[test]
    fn recurring_time_is_strictly_after_the_cursor_and_filters_weekdays() {
        let mut weekly = Timing::Weekly {
            time: "09:15".into(),
            days: vec![5, 1, 5],
        };
        let monday = local(23, 9, 15);
        weekly.validate(monday).unwrap();
        assert_eq!(weekly.after(monday - 1), Some(monday));
        assert_eq!(weekly.after(monday), Some(local(27, 9, 15)));
        assert!(matches!(weekly, Timing::Weekly { days, .. } if days == vec![1, 5]));

        let daily = Timing::Daily {
            time: "09:15".into(),
        };
        assert_eq!(daily.after(monday), Some(local(24, 9, 15)));
        assert!(
            Timing::Daily {
                time: "9:15".into()
            }
            .validate(monday)
            .is_err()
        );
    }
}
