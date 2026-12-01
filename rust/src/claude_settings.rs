//! Bounded inherited Claude permission settings, matching the Node resolver.
//! Call from owned blocking work. Paths/HOME are trusted host input, not RPC data.
use crate::{history::Fields, journal::decode_js_string};
use serde_json::value::RawValue;
use std::{
    fs::{self, OpenOptions},
    io::Read,
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
};
const MAX_BYTES: u64 = 1024 * 1024;
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SettingsError {
    InvalidPath,
    UnrepresentableMode,
    Capacity,
}
#[derive(Clone, PartialEq, Eq)]
pub(crate) struct WarmStamp {
    cwd: (u64, u64),
    files: Vec<(PathBuf, Option<[i128; 8]>)>,
}
fn metadata_stamp(path: &Path) -> Option<Option<[i128; 8]>> {
    match fs::metadata(path) {
        Ok(meta) if meta.is_file() || meta.is_dir() => Some(Some([
            meta.dev().into(),
            meta.ino().into(),
            meta.mode().into(),
            meta.len().into(),
            meta.mtime().into(),
            meta.mtime_nsec().into(),
            meta.ctime().into(),
            meta.ctime_nsec().into(),
        ])),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Some(None),
        _ => None,
    }
}
pub struct Settings {
    user: PathBuf,
    managed: PathBuf,
    managed_overlays: Option<PathBuf>,
}
impl Settings {
    /// Capture the actual child HOME, not PULT_HOME. Managed configuration is
    /// always considered, independently of setting-sources.
    pub fn new(child_home: &Path, managed_directory: PathBuf) -> Result<Self, SettingsError> {
        if !child_home.is_absolute() || !managed_directory.is_absolute() {
            return Err(SettingsError::InvalidPath);
        }
        Ok(Self {
            user: child_home.join(".claude/settings.json"),
            managed: managed_directory.join("managed-settings.json"),
            managed_overlays: Some(managed_directory.join("managed-settings.d")),
        })
    }
    pub(crate) fn test_fixture(home: &Path) -> Self {
        Self {
            user: home.join("claude-settings.json"),
            managed: home.join("claude-managed-settings.json"),
            managed_overlays: None,
        }
    }

    pub(crate) fn managed_directory() -> PathBuf {
        if cfg!(target_os = "macos") {
            PathBuf::from("/Library/Application Support/ClaudeCode")
        } else {
            PathBuf::from("/etc/claude-code")
        }
    }

    /// Comparable identity for the local permission configuration loaded by
    /// a warm Claude process. Any ambiguous inspection uses a fresh process.
    /// Call from owned blocking runtime preparation.
    pub(crate) fn warm_stamp(
        &self,
        cwd: &Path,
        program: &Path,
        holder: &Path,
    ) -> Option<WarmStamp> {
        let folder = fs::metadata(cwd)
            .ok()
            .filter(|metadata| metadata.is_dir())?;
        let mut paths = vec![
            self.user.clone(),
            program.to_path_buf(),
            holder.to_path_buf(),
            self.managed.clone(),
        ];
        for (index, directory) in cwd.ancestors().enumerate() {
            if index >= 64 {
                return None;
            }
            paths.push(directory.join(".claude/settings.json"));
            paths.push(directory.join(".claude/settings.local.json"));
        }
        if let Some(managed_entries) = &self.managed_overlays {
            paths.push(managed_entries.clone());
            match fs::read_dir(managed_entries) {
                Ok(entries) => {
                    for (index, entry) in entries.enumerate() {
                        if index >= 4096 {
                            return None;
                        }
                        let entry = entry.ok()?;
                        if entry
                            .path()
                            .extension()
                            .is_some_and(|extension| extension == "json")
                        {
                            paths.push(entry.path());
                        }
                    }
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(_) => return None,
            }
        }
        paths.sort_unstable();
        paths.dedup();
        let files = paths
            .into_iter()
            .map(|path| {
                let stamp = metadata_stamp(&path)?;
                Some((path, stamp))
            })
            .collect::<Option<Vec<_>>>()?;
        Some(WarmStamp {
            cwd: (folder.dev(), folder.ino()),
            files,
        })
    }

    pub fn effective_mode(
        &self,
        cwd: &Path,
        sources: Option<&str>,
    ) -> Result<String, SettingsError> {
        if !cwd.is_absolute() {
            return Err(SettingsError::InvalidPath);
        }
        let allowed = sources.filter(|s| !s.is_empty()).map(|s| {
            s.split(',')
                .map(|s| s.trim_matches(crate::claude_launch::js_whitespace))
                .collect::<Vec<_>>()
        });
        let mut files = Vec::new();
        for (kind, path) in [
            ("user", self.user.clone()),
            ("project", cwd.join(".claude/settings.json")),
            ("local", cwd.join(".claude/settings.local.json")),
        ] {
            if allowed.as_ref().is_none_or(|a| a.contains(&kind)) {
                files.push(path);
            }
        }
        files.push(self.managed.clone());
        if let Some(directory) = &self.managed_overlays
            && let Ok(entries) = fs::read_dir(directory)
        {
            let mut names = Vec::new();
            for (index, entry) in entries.enumerate() {
                if index >= 4096 {
                    return Err(SettingsError::Capacity);
                }
                if let Some(name) = entry
                    .ok()
                    .and_then(|e| e.file_name().into_string().ok())
                    .filter(|s| s.ends_with(".json"))
                {
                    names.push(name);
                }
            }
            // JS Array.sort compares UTF-16 code units, not UTF-8 bytes.
            names.sort_by_cached_key(|s| s.encode_utf16().collect::<Vec<_>>());
            files.extend(names.into_iter().map(|name| directory.join(name)));
        }
        default_mode(&files).map_or_else(
            || Ok("default".into()),
            |s| String::from_utf16(&s).map_err(|_| SettingsError::UnrepresentableMode),
        )
    }
}
/// Exact JS string units retain unknown/future modes, including lone surrogates.
/// An unsafe existing file counts as bypass, malformed JSON contributes nothing.
pub fn default_mode(files: &[PathBuf]) -> Option<Vec<u16>> {
    files.iter().rev().find_map(|f| mode_of(f))
}
fn mode_of(path: &Path) -> Option<Vec<u16>> {
    // Match Node stat failure behavior; there is no file contribution.
    let metadata = fs::metadata(path).ok()?;
    let bypass = || Some("bypassPermissions".encode_utf16().collect());
    if !metadata.is_file() || metadata.len() > MAX_BYTES {
        return bypass();
    }
    // Follow dotfile symlinks, but inspect the opened descriptor and never block
    // opening a swapped FIFO. Recheck the bound while reading a growing file.
    let raw = (|| {
        let file = OpenOptions::new()
            .read(true)
            .custom_flags(nix::libc::O_NONBLOCK)
            .open(path)
            .ok()?;
        let metadata = file.metadata().ok()?;
        if !metadata.is_file() || metadata.len() > MAX_BYTES {
            return None;
        }
        let mut bytes = Vec::new();
        file.take(MAX_BYTES + 1).read_to_end(&mut bytes).ok()?;
        (bytes.len() as u64 <= MAX_BYTES).then_some(bytes)
    })();
    let Some(raw) = raw else {
        return bypass();
    };
    let text = String::from_utf8_lossy(&raw);
    let parsed: Box<RawValue> = serde_json::from_str(&text).ok()?;
    let fields = Fields::parse(&parsed).ok()?;
    let permissions = Fields::parse(fields.get("permissions")?).ok()?;
    let mode = permissions.get("defaultMode")?;
    mode.get()
        .starts_with('"')
        .then(|| decode_js_string(mode).ok())
        .flatten()
}
