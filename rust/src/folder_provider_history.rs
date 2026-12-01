//! Recent project paths from bounded local provider history. Provider state is read-only.
use chrono::{DateTime, SecondsFormat, Utc};
use rustix::fd::OwnedFd;
use rustix::fs::{Dir, FileType, Mode, OFlags, open, openat};
use serde::Deserialize;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

const READ: OFlags = OFlags::RDONLY
    .union(OFlags::CLOEXEC)
    .union(OFlags::NOFOLLOW)
    .union(OFlags::NONBLOCK);
const DIRECTORY: OFlags = READ.union(OFlags::DIRECTORY);
const MAX_ENTRIES: usize = 8192;
const MAX_FILES: usize = 64;
const WINDOW: u64 = 128 * 1024;

#[derive(Clone, Copy)]
enum Provider {
    Claude,
    Codex,
}

impl Provider {
    fn root(self, anchor: &OwnedFd, test_mode: bool) -> Option<OwnedFd> {
        let open_dir = |parent, name| openat(parent, name, DIRECTORY, Mode::empty()).ok();
        match (self, test_mode) {
            (Self::Claude, true) => open_dir(anchor, "claude-projects"),
            (Self::Codex, true) => open_dir(anchor, "codex-sessions"),
            (Self::Claude, false) => open_dir(&open_dir(anchor, ".claude")?, "projects"),
            (Self::Codex, false) => open_dir(&open_dir(anchor, ".codex")?, "sessions"),
        }
    }

    fn source(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
        }
    }

    fn depth(self) -> usize {
        match self {
            Self::Claude => 1,
            Self::Codex => 3,
        }
    }

    fn descends(self, name: &str, level: usize) -> bool {
        match self {
            Self::Claude => true,
            Self::Codex => {
                let (width, range) = match level {
                    0 => (4, 1..=9999),
                    1 => (2, 1..=12),
                    _ => (2, 1..=31),
                };
                name.len() == width
                    && name.bytes().all(|byte| byte.is_ascii_digit())
                    && name
                        .parse::<u16>()
                        .is_ok_and(|value| range.contains(&value))
            }
        }
    }

    fn thread_id(self, name: &str) -> Option<&str> {
        let stem = name.strip_suffix(".jsonl")?;
        let id = match self {
            Self::Claude => stem,
            // CODEX_HOME/sessions/YYYY/MM/DD/rollout-<timestamp>-<thread id>.jsonl.
            Self::Codex => {
                let stem = stem.strip_prefix("rollout-")?;
                if stem.as_bytes().get(19) != Some(&b'-') {
                    return None;
                }
                stem.get(20..)?.split('_').next()?
            }
        };
        (id.len() == 36
            && id.bytes().enumerate().all(|(index, byte)| {
                if [8, 13, 18, 23].contains(&index) {
                    byte == b'-'
                } else {
                    byte.is_ascii_hexdigit()
                }
            }))
        .then_some(id)
    }
}

struct Transcript {
    id: String,
    file: File,
    size: u64,
    modified: SystemTime,
}

struct Scan {
    provider: Provider,
    remaining: usize,
    files: Vec<Transcript>,
}

impl Scan {
    fn directory(&mut self, parent: &OwnedFd, level: usize) {
        let Ok(entries) = Dir::read_from(parent) else {
            return;
        };
        let mut children = Vec::new();
        for entry in entries.take(self.remaining) {
            self.remaining -= 1;
            let Ok(entry) = entry else {
                break;
            };
            let Ok(name) = entry.file_name().to_str() else {
                continue;
            };
            if matches!(name, "." | "..") {
                continue;
            }
            if level < self.provider.depth() {
                if matches!(entry.file_type(), FileType::Directory | FileType::Unknown)
                    && self.provider.descends(name, level)
                {
                    children.push(name.to_owned());
                }
            } else if matches!(entry.file_type(), FileType::RegularFile | FileType::Unknown)
                && let Some(id) = self.provider.thread_id(name)
            {
                self.transcript(parent, name, id);
            }
        }
        // Bound time in Codex's date tree while giving the current dates precedence.
        if matches!(self.provider, Provider::Codex) {
            children.sort_unstable_by(|a, b| b.cmp(a));
        }
        for name in children {
            if self.remaining == 0 {
                break;
            }
            if let Ok(child) = openat(parent, name.as_str(), DIRECTORY, Mode::empty()) {
                self.directory(&child, level + 1);
            }
        }
    }

    fn transcript(&mut self, parent: &OwnedFd, name: &str, id: &str) {
        let Ok(fd) = openat(parent, name, READ, Mode::empty()) else {
            return;
        };
        let file = File::from(fd);
        let Ok(metadata) = file.metadata() else {
            return;
        };
        if !metadata.is_file()
            || metadata.uid() != rustix::process::geteuid().as_raw()
            || metadata.nlink() != 1
        {
            return;
        }
        let Ok(modified) = metadata.modified() else {
            return;
        };
        let index = self
            .files
            .partition_point(|entry| entry.modified >= modified);
        if index >= MAX_FILES {
            return;
        }
        if self.files.len() == MAX_FILES {
            self.files.pop();
        }
        self.files.insert(
            index,
            Transcript {
                id: id.into(),
                file,
                size: metadata.len(),
                modified,
            },
        );
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ClaudeRecord {
    cwd: Option<String>,
    is_sidechain: Option<bool>,
}

#[derive(Deserialize)]
struct CodexRecord {
    #[serde(rename = "type")]
    kind: String,
    payload: CodexMetadata,
}

#[derive(Deserialize)]
struct CodexMetadata {
    id: String,
    cwd: String,
}

fn lines(window: &[u8]) -> impl DoubleEndedIterator<Item = &[u8]> {
    window.split(|byte| *byte == b'\n')
}

fn cwd_is_absolute(cwd: &str) -> bool {
    Path::new(cwd).is_absolute() && !cwd.contains('\0')
}

impl Transcript {
    fn read_window(&mut self, offset: u64) -> std::io::Result<Vec<u8>> {
        let start = offset.saturating_sub(1);
        self.file.seek(SeekFrom::Start(start))?;
        let mut bytes = Vec::new();
        (&mut self.file)
            .take(WINDOW + (offset - start))
            .read_to_end(&mut bytes)?;
        if offset > 0 {
            // Include the previous byte to distinguish a complete first line in the tail.
            let first_line_end = bytes.iter().position(|byte| *byte == b'\n');
            bytes.drain(..first_line_end.map_or(bytes.len(), |index| index + 1));
        }
        Ok(bytes)
    }

    fn cwd(&mut self, provider: Provider) -> Option<String> {
        let head = self.read_window(0).ok()?;
        let cwd = match provider {
            Provider::Claude => {
                let tail = if self.size > WINDOW {
                    self.read_window(self.size - WINDOW).ok()?
                } else {
                    Vec::new()
                };
                lines(&tail)
                    .rev()
                    .chain(lines(&head).rev())
                    .filter_map(|line| serde_json::from_slice::<ClaudeRecord>(line).ok())
                    .filter(|row| row.is_sidechain != Some(true))
                    .find_map(|row| row.cwd.filter(|cwd| !cwd.is_empty()))?
            }
            Provider::Codex => {
                // The original thread's metadata comes first. Forks also contain copied
                // metadata from their parent, which must not replace the first entry.
                let row: CodexRecord = serde_json::from_slice(lines(&head).next()?).ok()?;
                if row.kind != "session_meta" || !row.payload.id.eq_ignore_ascii_case(&self.id) {
                    return None;
                }
                row.payload.cwd
            }
        };
        cwd_is_absolute(&cwd).then_some(cwd)
    }
}

pub(crate) struct RecentFolder {
    pub(crate) cwd: String,
    pub(crate) at: String,
    pub(crate) source: &'static str,
}

pub(crate) fn read(home: &Path, test_mode: bool) -> Vec<RecentFolder> {
    let anchor = if test_mode {
        home.to_owned()
    } else if let Some(user) = std::env::var_os("HOME") {
        PathBuf::from(user)
    } else {
        return Vec::new();
    };
    if !anchor.is_absolute() {
        return Vec::new();
    }
    let Ok(anchor) = open(&anchor, DIRECTORY, Mode::empty()) else {
        return Vec::new();
    };
    let mut recent = Vec::new();
    for provider in [Provider::Claude, Provider::Codex] {
        let Some(root) = provider.root(&anchor, test_mode) else {
            continue;
        };
        let mut scan = Scan {
            provider,
            remaining: MAX_ENTRIES,
            files: Vec::new(),
        };
        scan.directory(&root, 0);
        recent.extend(
            scan.files
                .into_iter()
                .filter_map(|mut transcript| {
                    let cwd = transcript.cwd(provider)?;
                    let modified = transcript
                        .modified
                        .duration_since(SystemTime::UNIX_EPOCH)
                        .ok()?;
                    let at = DateTime::<Utc>::from_timestamp(
                        modified.as_secs().try_into().ok()?,
                        modified.subsec_nanos(),
                    )?
                    .to_rfc3339_opts(SecondsFormat::Millis, true);
                    Some(RecentFolder {
                        cwd,
                        at,
                        source: provider.source(),
                    })
                })
                .take(50),
        );
    }
    recent
}
