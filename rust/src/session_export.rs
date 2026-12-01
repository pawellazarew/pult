//! Markdown export from the complete owned session projection.
use crate::{
    State,
    history::Fields,
    journal::{JournalRecord, decode_js_string},
    registry::Record,
    runtime_config::js_space,
    session_runtime_api as api,
};
use chrono::{DateTime, Local, TimeZone};
use rustix::fs::{self, AtFlags, Mode, OFlags};
use serde_json::{Value, json, value::RawValue};
use std::{
    collections::HashMap,
    fs::File,
    io::{self, Write},
    path::Path,
    sync::Arc,
};

const TOOL_FIELDS: &[&str] = &[
    "command",
    "file_path",
    "notebook_path",
    "path",
    "pattern",
    "description",
    "url",
    "query",
];

pub(crate) async fn execute(state: Arc<State>, params: Value) -> api::Result<Box<RawValue>> {
    api::fields(&params, &["name"])?;
    let name = api::name(&params)?;
    let tracked = state.host_jobs.track();
    tokio::task::spawn_blocking(move || {
        let _tracked = tracked;
        api::diagnostic_available(&state)?;
        let record = state
            .registry
            .lock()
            .map_err(|_| api::storage())?
            .find(&name)
            .cloned()
            .ok_or_else(|| api::error("not_found", "session does not exist"))?;
        let key = api::key(&record)?;
        let rows = state
            .store
            .lock()
            .map_err(|_| api::storage())?
            .read_session(&name.encode_utf16().collect::<Vec<_>>())
            .map_err(|_| api::storage())?;
        let now = Local::now();
        let body = markdown(&record, &rows, now).map_err(|_| api::storage())?;
        api::diagnostic_available(&state)?;
        // An export is a snapshot of one incarnation, even if a future
        // removal and another create reuse the same public name.
        let current = state.registry.lock().map_err(|_| api::storage())?;
        if current.find(&name).map(api::key).transpose()?.as_ref() != Some(&key) {
            return Err(api::error("not_found", "session no longer exists"));
        }
        drop(current);
        let path = write(
            &state.home,
            &name,
            &now.format("%Y%m%d-%H%M%S").to_string(),
            &body,
        )
        .map_err(|_| api::storage())?;
        api::raw(json!({"path":path,"bytes":body.len()}))
    })
    .await
    .map_err(|_| api::storage())?
}

fn text(raw: &RawValue) -> Option<String> {
    Some(String::from_utf16_lossy(&decode_js_string(raw).ok()?))
}
fn string(fields: &Fields, key: &str) -> Option<String> {
    fields.get(key).and_then(text)
}
fn object(raw: Option<&RawValue>) -> Fields {
    raw.and_then(|raw| Fields::parse(raw).ok())
        .unwrap_or_default()
}
fn flag(fields: &Fields, key: &str) -> bool {
    fields.get(key).is_some_and(|value| value.get() == "true")
}
fn trim(s: &str) -> &str {
    s.trim_matches(js_space)
}
fn one_line(s: &str) -> String {
    s.split(js_space)
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}
fn clip(s: String, n: usize) -> String {
    if let Some((at, _)) = s.char_indices().nth(n) {
        let end = s[..at].char_indices().last().unwrap().0;
        format!("{}…", &s[..end])
    } else {
        s
    }
}
fn code(s: &str) -> String {
    if s.contains('`') {
        format!("`` {s} ``")
    } else {
        format!("`{s}`")
    }
}
fn human(s: &str) -> String {
    crate::session_model::date_millis(s)
        .and_then(|ms| Local.timestamp_millis_opt(ms).single())
        .map_or_else(|| s.into(), |ts| ts.format("%Y-%m-%d %H:%M:%S").to_string())
}
fn quote(s: &str) -> String {
    let mut out = String::new();
    for (index, line) in s.split('\n').enumerate() {
        if index != 0 {
            out.push('\n');
        }
        out.push('>');
        if !line.is_empty() {
            out.push(' ');
            out.push_str(line);
        }
    }
    out
}

struct Event {
    kind: String,
    ts: String,
    parent: Option<String>,
    data: Fields,
}
impl Event {
    fn parse(record: &JournalRecord) -> anyhow::Result<Self> {
        let fields = Fields::parse(&record.json)?;
        Ok(Self {
            kind: string(&fields, "kind").unwrap_or_default(),
            ts: string(&fields, "ts").unwrap_or_default(),
            parent: string(&fields, "parentId"),
            data: object(fields.get("data")),
        })
    }
    fn value(&self, key: &str) -> Option<String> {
        string(&self.data, key)
    }
}
fn problem(event: &Event) -> Option<String> {
    let usable = |key: &str| event.value(key).filter(|s| !trim(s).is_empty());
    let first = |keys: &[&str]| keys.iter().find_map(|key| usable(key));
    let (label, detail) = match event.kind.as_str() {
        "status.changed" => {
            let status = event.value("status");
            if status.as_deref() == Some("interrupted") {
                return Some("**Ход прерван.**".into());
            }
            if event.value("rateLimitStatus").as_deref() == Some("allowed_warning")
                || event.value("reason").as_deref() == Some("permission_outside_turn")
            {
                return None;
            }
            match status.as_deref() {
                Some("failed") if event.value("reason").as_deref() != Some("net_blocked") => (
                    "Ошибка",
                    first(&["message", "error", "errorCode", "reason"]),
                ),
                Some("limited") if usable("turnId").is_some() => {
                    ("Лимит", first(&["message", "reason"]))
                }
                _ => return None,
            }
        }
        "limit.hit" if event.value("status").as_deref() != Some("allowed_warning") => (
            "Лимит",
            first(&["message", "reason", "rateLimitType", "status"]),
        ),
        "net.blocked" => {
            let detail = first(&["message", "reason"]).map(|why| {
                usable("loc").map_or_else(
                    || trim(&why).to_owned(),
                    |loc| format!("{} (выход {})", trim(&why), trim(&loc)),
                )
            });
            ("Заблокировано", detail)
        }
        "provider.blocked" => ("Заблокировано", first(&["text", "reason"])),
        "turn.stalled" => {
            let ms = event
                .data
                .get("silentForMs")
                .and_then(|raw| raw.get().parse::<f64>().ok())
                .filter(|n| n.is_finite());
            (
                "Похоже, завис",
                ms.map(|n| {
                    let minutes = (n / 60000.0).round().max(1.0);
                    format!("ход молчит {} мин", ryu_js::Buffer::new().format(minutes))
                }),
            )
        }
        _ => return None,
    };
    let detail = detail
        .map(|s| clip(one_line(&s), 300))
        .unwrap_or_else(|| event.kind.clone());
    Some(format!("**{label}:** {detail}"))
}

fn tool_summary(raw: Option<&RawValue>) -> String {
    let input = object(raw);
    let mut parts = Vec::new();
    for field in TOOL_FIELDS {
        let Some(value) = input.get(field) else {
            continue;
        };
        let mut units = decode_js_string(value).unwrap_or_else(|_| {
            let list: Vec<Box<RawValue>> = serde_json::from_str(value.get()).unwrap_or_default();
            let strings: Vec<_> = list
                .iter()
                .filter_map(|item| decode_js_string(item).ok())
                .collect();
            strings.join(&u16::from(b' '))
        });
        units.truncate(320);
        let part = String::from_utf16_lossy(&units);
        if !trim(&part).is_empty() {
            parts.push(part);
        }
    }
    clip(one_line(&parts.join(" · ")), 160)
}
fn outcome(finished: &HashMap<String, &Event>, id: &str) -> String {
    let Some(event) = finished.get(id) else {
        return String::new();
    };
    let mut parts = Vec::new();
    if let Some(code) = event
        .data
        .get("exitCode")
        .and_then(|raw| raw.get().parse::<f64>().ok())
    {
        parts.push(format!("код {}", ryu_js::Buffer::new().format(code)));
    }
    if flag(&event.data, "isError") {
        parts.push("ошибка".into());
    }
    if parts.is_empty() {
        String::new()
    } else {
        format!(" — {}", parts.join(", "))
    }
}

enum Line {
    Text(String),
    Child(usize),
}
#[derive(Default)]
struct Block(Vec<Line>);
impl Block {
    fn lines(&mut self, lines: impl IntoIterator<Item = String>) {
        self.0.extend(lines.into_iter().map(Line::Text));
    }
    fn bullet(&mut self, line: String) {
        if self
            .0
            .last()
            .is_some_and(|line| !matches!(line, Line::Text(s) if s.starts_with("- ")))
        {
            self.0.push(Line::Text(String::new()));
        }
        self.0.push(Line::Text(line));
    }
}
fn flatten(blocks: Vec<Block>) -> Vec<String> {
    let mut children = HashMap::new();
    for (index, block) in blocks.into_iter().enumerate().rev() {
        let mut lines = Vec::new();
        for line in block.0 {
            match line {
                Line::Text(line) => lines.push(line),
                Line::Child(child) => {
                    if let Some(text) = children.remove(&child) {
                        lines.push(String::new());
                        lines.push(text);
                    }
                }
            }
        }
        if index == 0 {
            return lines;
        }
        if let Some(first) = lines.iter().position(|line| !line.is_empty()) {
            children.insert(index, quote(&lines[first..].join("\n")));
        }
    }
    Vec::new()
}

fn markdown(
    record: &Record,
    rows: &[JournalRecord],
    now: DateTime<Local>,
) -> anyhow::Result<String> {
    let name = record.name();
    let provider = record.scalar("provider").unwrap_or_default();
    let title = record
        .get("title")
        .and_then(text)
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| name.into());
    let details = [
        Some(provider.clone()),
        record.scalar("model"),
        record.scalar("effort"),
    ]
    .into_iter()
    .flatten()
    .filter(|value| !value.is_empty())
    .collect::<Vec<_>>()
    .join(" · ");
    let mut head = vec![
        format!("# {}", one_line(&title)),
        String::new(),
        format!("- Сессия: {}", code(name)),
        format!("- Провайдер: {details}"),
        format!(
            "- Папка: {}",
            code(&record.scalar("cwd").unwrap_or_default())
        ),
    ];
    let worktree = object(record.get("worktree"));
    if let (Some(path), Some(branch)) = (string(&worktree, "path"), string(&worktree, "branch")) {
        head.push(format!(
            "- Worktree: {}, ветка {}",
            code(&path),
            code(&branch)
        ));
    }
    if let Some(created) = record.scalar("createdAt").filter(|s| !s.is_empty()) {
        head.push(format!("- Заведена: {}", human(&created)));
    }
    head.push(format!("- Выгружено: {}", now.format("%Y-%m-%d %H:%M:%S")));

    let mut events = Vec::new();
    for row in rows {
        let event = Event::parse(row)?;
        if event.kind == "session.ended" && event.value("reason").as_deref() == Some("rm") {
            events.clear();
        } else {
            events.push(event);
        }
    }
    let finished: HashMap<_, _> = events
        .iter()
        .filter(|event| matches!(event.kind.as_str(), "tool.finished" | "agent.finished"))
        .filter_map(|event| Some((event.value("toolUseId")?, event)))
        .collect();
    let mut blocks = vec![Block::default()];
    let mut by_id = HashMap::new();
    let mut turn = 0;
    for event in &events {
        let index = event
            .parent
            .as_ref()
            .and_then(|id| by_id.get(id))
            .copied()
            .unwrap_or(0);
        let out = &mut blocks[index];
        match event.kind.as_str() {
            "message.user" => {
                let value = event.value("text").unwrap_or_default();
                if index == 0 {
                    turn += 1;
                    out.lines([
                        String::new(),
                        format!("## Ход {turn} · {}", human(&event.ts)),
                    ]);
                }
                let message = trim(&value);
                let message = if index == 0 && message.is_empty() {
                    "(пусто)"
                } else {
                    message
                };
                out.lines([
                    String::new(),
                    "**Ты:**".into(),
                    String::new(),
                    quote(message),
                ]);
            }
            "message.done" => {
                let value = event.value("text").unwrap_or_default();
                let error = event.value("error");
                if trim(&value).is_empty() && error.is_none() {
                    continue;
                }
                out.lines([String::new(), format!("**{provider}:**"), String::new()]);
                if !trim(&value).is_empty() {
                    out.lines([trim(&value).into()]);
                }
                if let Some(error) = error {
                    out.lines([String::new(), format!("**Ошибка:** {}", one_line(&error))]);
                }
            }
            "tool.called" => {
                let name = event.value("name").unwrap_or_else(|| "tool".into());
                let summary = tool_summary(event.data.get("input"));
                let label = if summary.is_empty() {
                    name
                } else {
                    format!("{name}: {summary}")
                };
                out.bullet(format!(
                    "- {}{}",
                    code(&label),
                    outcome(&finished, &event.value("toolUseId").unwrap_or_default())
                ));
            }
            "agent.spawned" => {
                let Some(id) = event.value("toolUseId").filter(|s| !s.is_empty()) else {
                    continue;
                };
                let kind = event
                    .value("subagentType")
                    .unwrap_or_else(|| "agent".into());
                let description = event
                    .value("description")
                    .map(|s| format!(" — {}", one_line(&s)))
                    .unwrap_or_default();
                out.lines([
                    String::new(),
                    format!(
                        "**Субагент {}{description}**{}",
                        code(&kind),
                        outcome(&finished, &id)
                    ),
                ]);
                let child = blocks.len();
                blocks[index].0.push(Line::Child(child));
                blocks.push(Block::default());
                by_id.insert(id, child);
            }
            "permission.resolved" => {
                if let Some(name) = event.value("toolName").filter(|s| !s.is_empty()) {
                    let decision = if event.value("decision").as_deref() == Some("allow") {
                        "разрешено"
                    } else {
                        "отказано"
                    };
                    out.bullet(format!("- разрешение {}: {decision}", code(&name)));
                }
            }
            _ => {
                if let Some(problem) = problem(event) {
                    out.lines([String::new(), problem]);
                }
            }
        }
    }
    let body = flatten(blocks);
    if turn == 0 && !body.iter().any(|line| !trim(line).is_empty()) {
        head.extend([String::new(), "_Разговор пуст._".into()]);
    } else {
        head.extend(body);
    }
    let mut body = String::new();
    let mut newline_count = 0;
    for ch in head.join("\n").chars() {
        newline_count = if ch == '\n' { newline_count + 1 } else { 0 };
        if newline_count <= 2 {
            body.push(ch);
        }
    }
    Ok(format!("{}\n", body.trim_end_matches(js_space)))
}

fn write(home: &Path, name: &str, stamp: &str, body: &str) -> io::Result<std::path::PathBuf> {
    let directory = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
    let root = fs::open(home, directory, Mode::empty())?;
    match fs::mkdirat(&root, "exports", Mode::from_bits_truncate(0o700)) {
        Ok(()) | Err(rustix::io::Errno::EXIST) => {}
        Err(error) => return Err(error.into()),
    }
    let exports = fs::openat(&root, "exports", directory, Mode::empty())?;
    if fs::fstat(&exports)?.st_uid != rustix::process::geteuid().as_raw() {
        return Err(io::Error::other("exports directory has a foreign owner"));
    }
    fs::fchmod(&exports, Mode::from_bits_truncate(0o700))?;
    let safe = name.trim_start_matches('.');
    let name = if name.starts_with('.') {
        format!("_{safe}")
    } else {
        safe.to_owned()
    };
    let stem = format!("{name}-{stamp}");
    for seq in 1..100 {
        let file_name = if seq == 1 {
            format!("{stem}.md")
        } else {
            format!("{stem}-{seq}.md")
        };
        let flags =
            OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::NOFOLLOW | OFlags::CLOEXEC;
        let fd = match fs::openat(&exports, &file_name, flags, Mode::RUSR | Mode::WUSR) {
            Ok(fd) => fd,
            Err(rustix::io::Errno::EXIST) => continue,
            Err(error) => return Err(error.into()),
        };
        let result = (|| {
            fs::fchmod(&fd, Mode::RUSR | Mode::WUSR)?;
            let mut file = File::from(fd);
            file.write_all(body.as_bytes())?;
            file.sync_all()
        })();
        if let Err(error) = result {
            let _ = fs::unlinkat(&exports, &file_name, AtFlags::empty());
            return Err(error);
        }
        return Ok(home.join("exports").join(file_name));
    }
    Err(io::Error::other("export filename capacity reached"))
}
