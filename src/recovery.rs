use crate::document::{fingerprint, MAX_DOCUMENT_BYTES};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    fs,
    io::{ErrorKind, Read, Write},
    path::{Path, PathBuf},
    time::SystemTime,
};
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Record {
    pub document_id: String,
    pub revision: u64,
    pub content: String,
    pub name: String,
    pub original_path: Option<String>,
    pub baseline_fingerprint: Option<String>,
    pub bom: bool,
    pub crlf: bool,
    pub snapshot_time: u64,
}
#[derive(Serialize, Deserialize)]
struct Envelope {
    version: u32,
    checksum: String,
    record: Record,
}
#[derive(Default, Serialize, Deserialize)]
struct Floor {
    revision: u64,
    retired: bool,
    #[serde(default)]
    high_water: u64,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Warning {
    pub document_id: String,
    pub message: String,
}
#[derive(Clone, Copy, PartialEq, Eq)]
struct FileStamp {
    len: u64,
    modified: Option<SystemTime>,
    #[cfg(unix)]
    dev: u64,
    #[cfg(unix)]
    ino: u64,
}
impl FileStamp {
    fn from_metadata(meta: &fs::Metadata) -> Self {
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            Self {
                len: meta.len(),
                modified: meta.modified().ok(),
                dev: meta.dev(),
                ino: meta.ino(),
            }
        }
        #[cfg(not(unix))]
        {
            Self {
                len: meta.len(),
                modified: meta.modified().ok(),
            }
        }
    }
}
#[derive(Clone, Copy, PartialEq, Eq)]
struct DirStamp {
    modified: SystemTime,
    #[cfg(unix)]
    dev: u64,
    #[cfg(unix)]
    ino: u64,
}
impl DirStamp {
    fn from_path(path: &Path) -> Option<Self> {
        let meta = fs::metadata(path).ok()?;
        let modified = meta.modified().ok()?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            Some(Self {
                modified,
                dev: meta.dev(),
                ino: meta.ino(),
            })
        }
        #[cfg(not(unix))]
        {
            Some(Self { modified })
        }
    }
}
#[derive(Clone, Copy)]
struct CachedGeneration {
    stamp: FileStamp,
    revision: u64,
}
#[derive(Clone, Copy)]
struct CachedDirUsage {
    stamp: DirStamp,
    used: u64,
}
enum GenerationState {
    Missing,
    Cached {
        stamp: FileStamp,
        revision: u64,
    },
    Loaded {
        stamp: FileStamp,
        record: Record,
        bytes: Vec<u8>,
    },
    Damaged {
        len: u64,
    },
}
impl GenerationState {
    fn disk_len(&self) -> u64 {
        match self {
            Self::Missing => 0,
            Self::Cached { stamp, .. } | Self::Loaded { stamp, .. } => stamp.len,
            Self::Damaged { len } => *len,
        }
    }
    fn revision(&self) -> Option<u64> {
        match self {
            Self::Cached { revision, .. } => Some(*revision),
            Self::Loaded { record, .. } => Some(record.revision),
            Self::Missing | Self::Damaged { .. } => None,
        }
    }
    fn is_damaged(&self) -> bool {
        matches!(self, Self::Damaged { .. })
    }
    fn stamp(&self) -> Option<FileStamp> {
        match self {
            Self::Cached { stamp, .. } | Self::Loaded { stamp, .. } => Some(*stamp),
            Self::Missing | Self::Damaged { .. } => None,
        }
    }
}
pub struct Store {
    root: PathBuf,
    budget: u64,
    generation_cache: HashMap<(String, &'static str), CachedGeneration>,
    cached_dir_bytes: Option<CachedDirUsage>,
}
impl Store {
    pub fn new(root: PathBuf) -> Self {
        Self {
            root,
            budget: 256 * 1024 * 1024,
            generation_cache: HashMap::new(),
            cached_dir_bytes: None,
        }
    }
    pub fn migrate_from(&self, legacy_root: &Path) -> Result<(), String> {
        if !legacy_root.is_dir()
            || legacy_root == self.root
            || same_file::is_same_file(legacy_root, &self.root).unwrap_or(false)
        {
            return Ok(());
        }
        let mut entries = Vec::new();
        for entry in fs::read_dir(legacy_root).map_err(|e| e.to_string())? {
            let entry = entry.map_err(|e| e.to_string())?;
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            let Some((id, kind)) = name.rsplit_once('.') else {
                continue;
            };
            if self.path(id, "current").is_err() {
                continue;
            }
            let priority = match kind {
                "floor" => 0,
                "previous" => 1,
                k if k.starts_with("damaged-") => 2,
                "current" => 3,
                _ => continue,
            };
            entries.push((priority, name, path));
        }
        if entries.is_empty() {
            return Ok(());
        }
        entries.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
        self.initialize()?;
        for (_, name, src) in entries {
            let dst = self.root.join(&name);
            if dst.exists() {
                continue;
            }
            if fs::rename(&src, &dst).is_err() {
                let bytes = fs::read(&src).map_err(|e| e.to_string())?;
                self.atomic(&dst, &bytes)?;
                let _ = fs::remove_file(&src);
            }
        }
        #[cfg(unix)]
        fs::File::open(&self.root)
            .and_then(|file| file.sync_all())
            .map_err(|e| e.to_string())?;
        let _ = fs::remove_dir(legacy_root);
        Ok(())
    }
    fn path(&self, id: &str, kind: &str) -> Result<PathBuf, String> {
        if id.is_empty()
            || id.len() > 160
            || !id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        {
            return Err("Invalid document ID".into());
        }
        Ok(self.root.join(format!("{id}.{kind}")))
    }
    fn initialize(&self) -> Result<(), String> {
        fs::create_dir_all(&self.root).map_err(|e| e.to_string())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&self.root, fs::Permissions::from_mode(0o700))
                .map_err(|e| e.to_string())?;
        }
        Ok(())
    }
    fn atomic(&self, path: &Path, bytes: &[u8]) -> Result<(), String> {
        self.initialize()?;
        let mut file = tempfile::NamedTempFile::new_in(&self.root).map_err(|e| e.to_string())?;
        file.write_all(bytes)
            .and_then(|_| file.as_file().sync_all())
            .map_err(|e| e.to_string())?;
        file.persist(path).map_err(|e| e.to_string())?;
        #[cfg(unix)]
        fs::File::open(&self.root)
            .and_then(|file| file.sync_all())
            .map_err(|e| e.to_string())?;
        Ok(())
    }
    fn floor_with_len(&self, id: &str) -> Result<(Floor, u64), String> {
        let path = self.path(id, "floor")?;
        match fs::read(path) {
            Ok(bytes) => {
                let len = bytes.len() as u64;
                let floor = serde_json::from_slice(&bytes)
                    .map_err(|e| format!("Damaged recovery ordering record: {e}"))?;
                Ok((floor, len))
            }
            Err(e) if e.kind() == ErrorKind::NotFound => Ok((Floor::default(), 0)),
            Err(e) => Err(e.to_string()),
        }
    }
    fn floor(&self, id: &str) -> Result<Floor, String> {
        self.floor_with_len(id).map(|(floor, _)| floor)
    }
    fn encode_envelope(record: &Record) -> Result<Vec<u8>, String> {
        let record_bytes = serde_json::to_vec(record).map_err(|e| e.to_string())?;
        let checksum = fingerprint(&record_bytes);
        let mut out = Vec::with_capacity(record_bytes.len() + checksum.len() + 36);
        out.extend_from_slice(br#"{"version":1,"checksum":""#);
        out.extend_from_slice(checksum.as_bytes());
        out.extend_from_slice(br#"","record":"#);
        out.extend_from_slice(&record_bytes);
        out.push(b'}');
        Ok(out)
    }
    fn raw_record_slice<'a>(bytes: &'a [u8], expected_checksum: &str) -> Option<&'a [u8]> {
        const PREFIX: &[u8] = br#"{"version":1,"checksum":""#;
        const SEP: &[u8] = br#"","record":"#;
        let rest = bytes.strip_prefix(PREFIX)?;
        let rest = rest.strip_prefix(expected_checksum.as_bytes())?;
        let rest = rest.strip_prefix(SEP)?;
        rest.strip_suffix(b"}")
    }
    fn is_single_json_object(bytes: &[u8]) -> bool {
        if bytes.first() != Some(&b'{') || bytes.last() != Some(&b'}') {
            return false;
        }
        let mut depth = 0usize;
        let mut in_string = false;
        let mut escaped = false;
        for (idx, &b) in bytes.iter().enumerate() {
            if in_string {
                if escaped {
                    escaped = false;
                } else if b == b'\\' {
                    escaped = true;
                } else if b == b'"' {
                    in_string = false;
                }
                continue;
            }
            match b {
                b'"' => in_string = true,
                b'{' => depth += 1,
                b'}' => {
                    depth = match depth.checked_sub(1) {
                        Some(d) => d,
                        None => return false,
                    };
                    if depth == 0 {
                        return idx + 1 == bytes.len();
                    }
                }
                _ => {}
            }
        }
        false
    }
    fn generation_with_bytes_and_stamp(
        &self,
        id: &str,
        kind: &str,
    ) -> Result<(Record, Vec<u8>, FileStamp), String> {
        let file = fs::File::open(self.path(id, kind)?).map_err(|e| e.to_string())?;
        let max_len = MAX_DOCUMENT_BYTES * 7 + 65536;
        let meta = file.metadata().map_err(|e| e.to_string())?;
        let stamp = FileStamp::from_metadata(&meta);
        let cap = meta.len().min(max_len) as usize;
        let mut bytes = Vec::with_capacity(cap);
        file.take(max_len)
            .read_to_end(&mut bytes)
            .map_err(|e| e.to_string())?;
        let envelope: Envelope = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
        if envelope.version != 1
            || envelope.record.document_id != id
            || envelope.record.content.len() as u64 > MAX_DOCUMENT_BYTES
        {
            return Err("Invalid recovery checksum or version".into());
        }
        let checksum_ok = Self::raw_record_slice(&bytes, &envelope.checksum).is_some_and(|raw| {
            Self::is_single_json_object(raw) && fingerprint(raw) == envelope.checksum
        }) || fingerprint(
            &serde_json::to_vec(&envelope.record).map_err(|e| e.to_string())?,
        ) == envelope.checksum;
        if !checksum_ok {
            return Err("Invalid recovery checksum or version".into());
        }
        Ok((envelope.record, bytes, stamp))
    }
    fn generation_with_bytes(&self, id: &str, kind: &str) -> Result<(Record, Vec<u8>), String> {
        self.generation_with_bytes_and_stamp(id, kind)
            .map(|(record, bytes, _)| (record, bytes))
    }
    fn generation(&self, id: &str, kind: &str) -> Result<Record, String> {
        self.generation_with_bytes(id, kind)
            .map(|(record, _)| record)
    }
    fn inspect_generation(
        &mut self,
        id: &str,
        kind: &'static str,
    ) -> Result<(GenerationState, bool), String> {
        let path = self.path(id, kind)?;
        let key = (id.to_string(), kind);
        let meta = match fs::metadata(&path) {
            Ok(meta) => meta,
            Err(e) if e.kind() == ErrorKind::NotFound => {
                let had = self.generation_cache.remove(&key).is_some();
                return Ok((GenerationState::Missing, had));
            }
            Err(e) => {
                self.generation_cache.remove(&key);
                self.cached_dir_bytes = None;
                return Err(e.to_string());
            }
        };
        let stamp = FileStamp::from_metadata(&meta);
        if let Some(cached) = self.generation_cache.get(&key) {
            if stamp.modified.is_some() && cached.stamp == stamp {
                return Ok((
                    GenerationState::Cached {
                        stamp,
                        revision: cached.revision,
                    },
                    false,
                ));
            }
        }
        let had = self.generation_cache.remove(&key).is_some();
        match self.generation_with_bytes_and_stamp(id, kind) {
            Ok((record, bytes, fd_stamp)) => {
                if fd_stamp.modified.is_some() {
                    self.generation_cache.insert(
                        key,
                        CachedGeneration {
                            stamp: fd_stamp,
                            revision: record.revision,
                        },
                    );
                }
                Ok((
                    GenerationState::Loaded {
                        stamp: fd_stamp,
                        record,
                        bytes,
                    },
                    had,
                ))
            }
            Err(_) => Ok((GenerationState::Damaged { len: meta.len() }, had)),
        }
    }
    pub fn restore(&self, id: &str) -> Result<Record, String> {
        let floor = self.floor(id)?;
        if floor.retired {
            return Err("Recovery was discarded".into());
        }
        ["current", "previous"]
            .iter()
            .filter_map(|kind| self.generation(id, kind).ok())
            .filter(|r| r.revision > floor.revision)
            .max_by_key(|r| r.revision)
            .map(|mut record| {
                record.revision = record.revision.max(floor.high_water);
                record
            })
            .ok_or("No valid recovery generation".into())
    }
    pub fn list(&self) -> Result<Vec<Record>, String> {
        let entries = match fs::read_dir(&self.root) {
            Ok(entries) => entries,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(e) => return Err(e.to_string()),
        };
        let mut ids = std::collections::BTreeSet::new();
        for entry in entries {
            let entry = entry.map_err(|e| e.to_string())?;
            let name = entry.file_name().to_string_lossy().into_owned();
            if let Some((id, kind)) = name.rsplit_once('.') {
                if kind == "current" || kind == "previous" {
                    ids.insert(id.to_string());
                }
            }
        }
        Ok(ids
            .into_iter()
            .filter_map(|id| self.restore(&id).ok())
            .collect())
    }
    pub fn warnings(&self) -> Result<Vec<Warning>, String> {
        let entries = match fs::read_dir(&self.root) {
            Ok(entries) => entries,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(e) => return Err(e.to_string()),
        };
        let mut warnings = Vec::new();
        let mut ids = std::collections::BTreeSet::new();
        let mut damaged_ids = std::collections::BTreeSet::new();
        for entry in entries {
            let name = entry
                .map_err(|e| e.to_string())?
                .file_name()
                .to_string_lossy()
                .into_owned();
            if let Some((id, kind)) = name.rsplit_once('.') {
                if kind.starts_with("damaged-") {
                    damaged_ids.insert(id.to_string());
                }
                if ["current", "previous", "floor"].contains(&kind) || kind.starts_with("damaged-")
                {
                    ids.insert(id.to_string());
                }
            }
        }
        for id in ids {
            if self.path(&id, "current").is_err() {
                continue;
            }
            let damaged = ["current", "previous"].iter().any(|kind| {
                self.path(&id, kind).is_ok_and(|path| path.exists())
                    && self.generation(&id, kind).is_err()
            }) || self.floor(&id).is_err();
            if damaged || damaged_ids.contains(&id) {
                warnings.push(Warning{document_id:id,message:"A damaged or unsupported recovery record was retained in the recovery-v1 app-data directory for manual investigation.".into()});
            }
        }
        Ok(warnings)
    }
    fn scan_dir_bytes(&mut self) -> Result<u64, String> {
        self.initialize()?;
        let mut used = 0u64;
        for entry in fs::read_dir(&self.root).map_err(|e| {
            self.cached_dir_bytes = None;
            e.to_string()
        })? {
            let metadata = entry
                .map_err(|e| {
                    self.cached_dir_bytes = None;
                    e.to_string()
                })?
                .metadata()
                .map_err(|e| {
                    self.cached_dir_bytes = None;
                    e.to_string()
                })?;
            if metadata.is_file() {
                used = used.saturating_add(metadata.len());
            }
        }
        self.cached_dir_bytes =
            DirStamp::from_path(&self.root).map(|stamp| CachedDirUsage { stamp, used });
        Ok(used)
    }
    fn check_budget(&mut self, additional: u64) -> Result<u64, String> {
        if let Some(cached) = self.cached_dir_bytes {
            if DirStamp::from_path(&self.root).is_some_and(|stamp| stamp == cached.stamp)
                && cached.used.saturating_add(additional) <= self.budget
            {
                return Ok(cached.used);
            }
        }
        let used = self.scan_dir_bytes()?;
        if used.saturating_add(additional) > self.budget {
            return Err("Recovery storage budget exceeded (256 MiB). Save or explicitly discard drafts to free space; no drafts were evicted.".into());
        }
        Ok(used)
    }
    pub fn write(&mut self, record: Record) -> Result<(), String> {
        if record.content.len() as u64 > MAX_DOCUMENT_BYTES {
            return Err("Recovery exceeds the 20 MB document limit".into());
        }
        let id = record.document_id.clone();
        let (mut floor, old_floor_len) = self.floor_with_len(&id)?;
        if floor.retired || record.revision <= floor.revision {
            return Err("Stale recovery revision".into());
        }
        // Inspect existing generations using the verified-state cache so repeated
        // writes avoid re-reading, re-parsing, and re-hashing unchanged files.
        let current_path = self.path(&id, "current")?;
        let previous_path = self.path(&id, "previous")?;
        let (current_state, current_changed) = self.inspect_generation(&id, "current")?;
        let (previous_state, previous_changed) = self.inspect_generation(&id, "previous")?;
        if current_changed || previous_changed {
            self.cached_dir_bytes = None;
        }
        let current_damaged = current_state.is_damaged();
        let previous_damaged = previous_state.is_damaged();
        let cur_disk_len = current_state.disk_len();
        let prev_disk_len = previous_state.disk_len();

        let mut best_prev_rev = 0u64;
        let mut rotate_from_current = false;
        let mut current_rev_for_rotation = 0u64;
        if let Some(cur_rev) = current_state.revision() {
            if cur_rev > floor.revision {
                best_prev_rev = cur_rev.max(floor.high_water);
                rotate_from_current = true;
                current_rev_for_rotation = cur_rev;
            }
        }
        if let Some(prev_rev) = previous_state.revision() {
            if prev_rev > floor.revision && prev_rev > best_prev_rev {
                best_prev_rev = prev_rev.max(floor.high_water);
                // Latest valid generation is already safely in `.previous`; no rewrite needed.
                rotate_from_current = false;
            }
        }
        if record.revision <= floor.high_water
            || (best_prev_rev > 0 && record.revision <= best_prev_rev)
        {
            // The previous attempt may have written the generation and then
            // failed before its ordering record became durable. Replay only a
            // byte-identical draft with the same baseline and revision.
            let matches_current = if record.revision >= floor.high_water
                && current_state.revision() == Some(record.revision)
            {
                let loaded_current = match current_state {
                    GenerationState::Loaded { record, .. } => Some(record),
                    GenerationState::Cached { .. } => self.generation(&id, "current").ok(),
                    GenerationState::Missing | GenerationState::Damaged { .. } => None,
                };
                loaded_current.is_some_and(|current| {
                    current.revision == record.revision
                        && current.content == record.content
                        && current.name == record.name
                        && current.original_path == record.original_path
                        && current.baseline_fingerprint == record.baseline_fingerprint
                        && current.bom == record.bom
                        && current.crlf == record.crlf
                })
            } else {
                false
            };
            if matches_current {
                floor.high_water = record.revision;
                let res = self.atomic(
                    &self.path(&id, "floor")?,
                    &serde_json::to_vec(&floor).map_err(|e| e.to_string())?,
                );
                self.cached_dir_bytes = None;
                return res;
            }
            return Err("Stale recovery revision".into());
        }
        // Serialize incoming record once for both budget check and durable write.
        let incoming_bytes = Self::encode_envelope(&record)?;
        let incoming = incoming_bytes.len() as u64 + 256;
        let rotate_via_rename = cfg!(unix) && rotate_from_current && !previous_damaged;
        let backup = if rotate_from_current && !rotate_via_rename {
            cur_disk_len + 256
        } else {
            0
        };
        let used = match self.check_budget(incoming.saturating_add(backup).saturating_add(4096)) {
            Ok(used) => used,
            Err(e) => {
                self.cached_dir_bytes = None;
                return Err(e);
            }
        };
        if rotate_from_current {
            if rotate_via_rename {
                // On Unix, renaming the already-fsynced `.current` inode to `.previous`
                // atomically replaces `.previous` with zero data copy and zero file sync.
                if let Err(e) = fs::rename(&current_path, &previous_path) {
                    self.generation_cache.remove(&(id.clone(), "current"));
                    self.generation_cache.remove(&(id.clone(), "previous"));
                    self.cached_dir_bytes = None;
                    return Err(e.to_string());
                }
                self.generation_cache.remove(&(id.clone(), "current"));
                if let Some(stamp) = current_state.stamp().filter(|s| s.modified.is_some()) {
                    self.generation_cache.insert(
                        (id.clone(), "previous"),
                        CachedGeneration {
                            stamp,
                            revision: current_rev_for_rotation,
                        },
                    );
                } else {
                    self.generation_cache.remove(&(id.clone(), "previous"));
                }
            } else {
                let prev_bytes = match current_state {
                    GenerationState::Loaded { bytes, .. } => bytes,
                    GenerationState::Cached { .. } => fs::read(&current_path).map_err(|e| {
                        self.generation_cache.remove(&(id.clone(), "current"));
                        self.cached_dir_bytes = None;
                        e.to_string()
                    })?,
                    GenerationState::Missing | GenerationState::Damaged { .. } => unreachable!(),
                };
                if let Err(e) =
                    self.write_generation_bytes(&id, "previous", &prev_bytes, previous_damaged)
                {
                    self.generation_cache.remove(&(id.clone(), "previous"));
                    self.cached_dir_bytes = None;
                    return Err(e);
                }
                if let Some(stamp) = fs::metadata(&previous_path)
                    .ok()
                    .map(|m| FileStamp::from_metadata(&m))
                    .filter(|s| s.modified.is_some())
                {
                    self.generation_cache.insert(
                        (id.clone(), "previous"),
                        CachedGeneration {
                            stamp,
                            revision: current_rev_for_rotation,
                        },
                    );
                } else {
                    self.generation_cache.remove(&(id.clone(), "previous"));
                }
            }
        }
        floor.high_water = record.revision;
        if let Err(e) =
            self.write_generation_bytes(&id, "current", &incoming_bytes, current_damaged)
        {
            self.generation_cache.remove(&(id.clone(), "current"));
            self.cached_dir_bytes = None;
            return Err(e);
        }
        if let Some(stamp) = fs::metadata(&current_path)
            .ok()
            .map(|m| FileStamp::from_metadata(&m))
            .filter(|s| s.modified.is_some())
        {
            self.generation_cache.insert(
                (id.clone(), "current"),
                CachedGeneration {
                    stamp,
                    revision: record.revision,
                },
            );
        } else {
            self.generation_cache.remove(&(id.clone(), "current"));
        }
        let floor_bytes = serde_json::to_vec(&floor).map_err(|e| {
            self.cached_dir_bytes = None;
            e.to_string()
        })?;
        let floor_path = self.path(&id, "floor").inspect_err(|_| {
            self.cached_dir_bytes = None;
        })?;
        if let Err(e) = self.atomic(&floor_path, &floor_bytes) {
            self.cached_dir_bytes = None;
            return Err(e);
        }
        if current_damaged || previous_damaged {
            self.cached_dir_bytes = None;
        } else {
            let replaced_len = if rotate_from_current {
                prev_disk_len
            } else {
                cur_disk_len
            };
            let new_used = used
                .saturating_sub(replaced_len)
                .saturating_add(incoming_bytes.len() as u64)
                .saturating_sub(old_floor_len)
                .saturating_add(floor_bytes.len() as u64);
            self.cached_dir_bytes = DirStamp::from_path(&self.root).map(|stamp| CachedDirUsage {
                stamp,
                used: new_used,
            });
        }
        Ok(())
    }
    fn write_generation_bytes(
        &mut self,
        id: &str,
        kind: &str,
        envelope_bytes: &[u8],
        damaged: bool,
    ) -> Result<(), String> {
        let original = self.path(id, kind)?;
        if damaged {
            let size = fs::metadata(&original).map_err(|e| e.to_string())?.len();
            self.check_budget(size)?;
            static QUARANTINE_SEQ: std::sync::atomic::AtomicU64 =
                std::sync::atomic::AtomicU64::new(0);
            let nonce = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos();
            let mut linked = false;
            for _ in 0..16 {
                let seq = QUARANTINE_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                let quarantine = self.root.join(format!("{id}.damaged-{kind}-{nonce}-{seq}"));
                match fs::hard_link(&original, &quarantine) {
                    Ok(()) => {
                        linked = true;
                        break;
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                    Err(e) => return Err(format!("Could not preserve damaged recovery data: {e}")),
                }
            }
            if !linked {
                return Err(
                    "Could not preserve damaged recovery data: quarantine filename collision"
                        .into(),
                );
            }
            #[cfg(unix)]
            fs::File::open(&self.root)
                .and_then(|file| file.sync_all())
                .map_err(|e| e.to_string())?;
        }
        self.atomic(&original, envelope_bytes)
    }
    pub fn saved(&mut self, id: &str, revision: u64) -> Result<(), String> {
        let mut floor = self.floor(id)?;
        floor.revision = floor.revision.max(revision);
        self.cached_dir_bytes = None;
        self.atomic(
            &self.path(id, "floor")?,
            &serde_json::to_vec(&floor).map_err(|e| e.to_string())?,
        )?;
        let res = self.cleanup(id, &floor);
        self.generation_cache.remove(&(id.to_string(), "current"));
        self.generation_cache.remove(&(id.to_string(), "previous"));
        self.cached_dir_bytes = None;
        res
    }
    pub fn discard(&mut self, id: &str) -> Result<(), String> {
        let mut floor = self.floor(id)?;
        floor.retired = true;
        self.cached_dir_bytes = None;
        self.atomic(
            &self.path(id, "floor")?,
            &serde_json::to_vec(&floor).map_err(|e| e.to_string())?,
        )?;
        let res = self.cleanup(id, &floor);
        self.generation_cache.remove(&(id.to_string(), "current"));
        self.generation_cache.remove(&(id.to_string(), "previous"));
        self.cached_dir_bytes = None;
        res
    }
    fn cleanup(&self, id: &str, floor: &Floor) -> Result<(), String> {
        for kind in ["current", "previous"] {
            if floor.retired
                || self
                    .generation(id, kind)
                    .is_ok_and(|r| r.revision <= floor.revision)
            {
                match fs::remove_file(self.path(id, kind)?) {
                    Ok(()) => (),
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
                    Err(e) => return Err(e.to_string()),
                }
            }
        }
        if floor.retired {
            let damaged_prefix = format!("{id}.damaged-");
            if let Ok(entries) = fs::read_dir(&self.root) {
                for entry in entries.flatten() {
                    let name = entry.file_name().to_string_lossy().into_owned();
                    if name.starts_with(&damaged_prefix) {
                        match fs::remove_file(entry.path()) {
                            Ok(()) => (),
                            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
                            Err(e) => return Err(e.to_string()),
                        }
                    }
                }
            }
        }
        Ok(())
    }
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recovery_replays_an_identical_snapshot_but_rejects_reused_revisions() {
        let directory = tempfile::tempdir().unwrap();
        let mut store = Store::new(directory.path().to_path_buf());
        store.write(record(1)).unwrap();
        let mut retry = record(1);
        retry.snapshot_time += 1;
        store.write(retry.clone()).unwrap();
        retry.content.push_str("changed");
        assert!(store.write(retry).is_err());
        assert_eq!(store.restore("doc-1").unwrap().content, "draft 1");
    }
    fn record(revision: u64) -> Record {
        Record {
            document_id: "doc-1".into(),
            revision,
            content: format!("draft {revision}"),
            name: "Untitled".into(),
            original_path: None,
            baseline_fingerprint: None,
            bom: false,
            crlf: false,
            snapshot_time: 1,
        }
    }
    #[test]
    fn discovery_survives_restart_and_corrupt_current() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = Store::new(dir.path().into());
        store.write(record(1)).unwrap();
        store.write(record(2)).unwrap();
        std::fs::write(dir.path().join("doc-1.current"), "broken").unwrap();
        let mut restarted = Store::new(dir.path().into());
        assert_eq!(restarted.list().unwrap()[0].content, "draft 1");
        assert_eq!(restarted.list().unwrap()[0].revision, 2);
        assert!(restarted.write(record(1)).is_err());
        assert!(restarted.write(record(2)).is_err());
        restarted.write(record(3)).unwrap();
        let quarantined: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .flatten()
            .filter(|entry| entry.file_name().to_string_lossy().contains(".damaged-"))
            .collect();
        assert_eq!(
            quarantined.len(),
            1,
            "damaged bytes must survive subsequent snapshots for manual recovery"
        );
        assert_eq!(fs::read_to_string(quarantined[0].path()).unwrap(), "broken");
        assert_eq!(restarted.warnings().unwrap().len(), 1);
    }
    #[test]
    fn discard_blocks_late_writes_and_saved_allows_newer_revisions() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = Store::new(dir.path().into());
        store.write(record(3)).unwrap();
        store.saved("doc-1", 2).unwrap();
        assert_eq!(store.list().unwrap().len(), 1);
        store.saved("doc-1", 3).unwrap();
        assert!(store.list().unwrap().is_empty());
        assert!(store.write(record(3)).is_err());
        store.write(record(4)).unwrap();
        store.discard("doc-1").unwrap();
        assert!(Store::new(dir.path().into()).write(record(99)).is_err());
    }
    #[test]
    fn storage_budget_refuses_new_drafts_without_eviction() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = Store::new(dir.path().into());
        store.write(record(1)).unwrap();
        store.budget = 1;
        assert!(store.write(record(2)).unwrap_err().contains("budget"));
        assert_eq!(store.restore("doc-1").unwrap().content, "draft 1");
    }
    #[test]
    fn discard_clears_quarantined_damaged_files_and_warnings() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = Store::new(dir.path().into());
        store.write(record(1)).unwrap();
        std::fs::write(dir.path().join("doc-1.current"), "corrupt-1").unwrap();
        store.write(record(2)).unwrap();
        std::fs::write(dir.path().join("doc-1.current"), "corrupt-2").unwrap();
        store.write(record(3)).unwrap();
        let quarantined: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .flatten()
            .filter(|entry| entry.file_name().to_string_lossy().contains(".damaged-"))
            .collect();
        assert_eq!(quarantined.len(), 2);
        assert_eq!(store.warnings().unwrap().len(), 1);

        store.discard("doc-1").unwrap();
        assert!(store.warnings().unwrap().is_empty());
        let remaining_damaged: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .flatten()
            .filter(|entry| entry.file_name().to_string_lossy().contains(".damaged-"))
            .collect();
        assert!(remaining_damaged.is_empty());
        assert!(store.write(record(4)).is_err());
    }

    #[test]
    fn damaged_records_are_exposed_without_content() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().into());
        std::fs::write(dir.path().join("doc-1.current"), "secret damaged content").unwrap();
        let warnings = store.warnings().unwrap();
        assert_eq!(warnings.len(), 1);
        assert_eq!(warnings[0].document_id, "doc-1");
        assert!(!warnings[0].message.contains("secret"));
    }
    #[test]
    #[ignore = "spawned by forced_process_termination_preserves_the_durable_snapshot"]
    fn crash_writer_child() {
        let Some(path) = std::env::var_os("FOLIO_CRASH_TEST_DIR") else {
            return;
        };
        let mut store = Store::new(PathBuf::from(path));
        store.write(record(7)).unwrap();
        println!("FOLIO_SNAPSHOT_DURABLE");
        std::io::stdout().flush().unwrap();
        loop {
            std::thread::park();
        }
    }
    #[test]
    fn forced_process_termination_preserves_the_durable_snapshot() {
        use std::io::BufRead;
        let directory = tempfile::tempdir().unwrap();
        let mut child = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "recovery::tests::crash_writer_child",
                "--ignored",
                "--nocapture",
            ])
            .env("FOLIO_CRASH_TEST_DIR", directory.path())
            .stdout(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        let mut output = std::io::BufReader::new(child.stdout.take().unwrap());
        let mut line = String::new();
        let mut durable = false;
        while output.read_line(&mut line).unwrap() != 0 {
            if line.contains("FOLIO_SNAPSHOT_DURABLE") {
                durable = true;
                break;
            }
            line.clear();
        }
        let _ = child.kill();
        let _ = child.wait();
        assert!(durable, "child did not acknowledge a durable snapshot");
        let restored = Store::new(directory.path().into())
            .restore("doc-1")
            .unwrap();
        assert_eq!(restored.content, "draft 7");
        assert_eq!(restored.revision, 7);
    }
    #[test]
    fn oversized_content_is_rejected_without_losing_draft() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = Store::new(dir.path().into());
        store.write(record(1)).unwrap();
        let mut large = record(2);
        large.content = "x".repeat(crate::document::MAX_DOCUMENT_BYTES as usize + 1);
        assert!(store.write(large).is_err());
        assert_eq!(store.list().unwrap()[0].revision, 1);
    }
    #[test]
    fn migrates_legacy_recovery_drafts_floors_and_damaged_records() {
        let dir = tempfile::tempdir().unwrap();
        let legacy_dir = dir.path().join("dev.folio.desktop").join("recovery-v1");
        let current_dir = dir.path().join("dev.spelt.desktop").join("recovery-v1");

        let mut legacy = Store::new(legacy_dir.clone());
        legacy.write(record(1)).unwrap();
        legacy.write(record(2)).unwrap();

        let mut retired = record(1);
        retired.document_id = "doc-retired".into();
        legacy.write(retired).unwrap();
        legacy.discard("doc-retired").unwrap();

        std::fs::write(legacy_dir.join("doc-damaged.current"), "corrupt bytes").unwrap();

        let mut migrated = Store::new(current_dir.clone());
        migrated.migrate_from(&legacy_dir).unwrap();

        let active = migrated.list().unwrap();
        assert_eq!(active.len(), 1);
        assert_eq!(active[0].document_id, "doc-1");
        assert_eq!(active[0].revision, 2);
        assert_eq!(active[0].content, "draft 2");

        // Retired floor must stay retired after migration.
        assert!(migrated.restore("doc-retired").is_err());
        let mut resurrect = record(9);
        resurrect.document_id = "doc-retired".into();
        assert!(migrated.write(resurrect).is_err());

        // Damaged files are migrated and surfaced as warnings.
        let warnings = migrated.warnings().unwrap();
        assert_eq!(warnings.len(), 1);
        assert_eq!(warnings[0].document_id, "doc-damaged");

        // Idempotent when called again and never overwrites newer Spelt files.
        migrated.write(record(3)).unwrap();
        std::fs::create_dir_all(&legacy_dir).unwrap();
        std::fs::write(legacy_dir.join("doc-1.current"), "stale").unwrap();
        migrated.migrate_from(&legacy_dir).unwrap();
        assert_eq!(migrated.restore("doc-1").unwrap().content, "draft 3");
    }
    #[test]
    fn envelope_checksum_supports_raw_slice_fallback_and_rejects_injected_fields() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().into());
        let rec = record(1);
        let record_bytes = serde_json::to_vec(&rec).unwrap();
        let checksum = fingerprint(&record_bytes);

        // Non-canonical envelope (pretty whitespace / different key order) still passes via fallback.
        let non_canonical = serde_json::json!({
            "record": rec,
            "checksum": checksum,
            "version": 1
        });
        fs::write(
            dir.path().join("doc-1.current"),
            serde_json::to_vec_pretty(&non_canonical).unwrap(),
        )
        .unwrap();
        assert_eq!(store.restore("doc-1").unwrap().content, "draft 1");

        // Crafted canonical-prefix envelope with an injected extra field whose raw bytes
        // match the checksum must NOT pass validation.
        let mut spoofed_raw = record_bytes.clone();
        spoofed_raw.extend_from_slice(br#","extra":1"#);
        let spoofed_checksum = fingerprint(&spoofed_raw);
        let mut spoofed = Vec::new();
        spoofed.extend_from_slice(br#"{"version":1,"checksum":""#);
        spoofed.extend_from_slice(spoofed_checksum.as_bytes());
        spoofed.extend_from_slice(br#"","record":"#);
        spoofed.extend_from_slice(&spoofed_raw);
        spoofed.push(b'}');
        fs::write(dir.path().join("doc-1.current"), spoofed).unwrap();
        assert!(store.restore("doc-1").is_err());

        // Canonical envelope raw slice matches without fallback.
        let canonical = Store::encode_envelope(&rec).unwrap();
        let extracted = Store::raw_record_slice(&canonical, &checksum).unwrap();
        assert_eq!(extracted, record_bytes.as_slice());
        assert!(Store::is_single_json_object(extracted));
        fs::write(dir.path().join("doc-1.current"), canonical).unwrap();
        assert_eq!(store.restore("doc-1").unwrap().content, "draft 1");
    }
    #[test]
    fn cache_tracks_dir_bytes_rotates_and_invalidates_on_external_changes() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = Store::new(dir.path().into());
        for rev in 1..=5 {
            store.write(record(rev)).unwrap();
            let actual_used: u64 = fs::read_dir(dir.path())
                .unwrap()
                .map(|entry| entry.unwrap().metadata().unwrap().len())
                .sum();
            assert_eq!(store.cached_dir_bytes.unwrap().used, actual_used);
            assert_eq!(
                store
                    .generation_cache
                    .get(&("doc-1".to_string(), "current"))
                    .unwrap()
                    .revision,
                rev
            );
            if rev >= 2 {
                assert_eq!(
                    store
                        .generation_cache
                        .get(&("doc-1".to_string(), "previous"))
                        .unwrap()
                        .revision,
                    rev - 1
                );
            }
        }
        // Corrupt current externally; restore sees previous (rev 4, high_water 5).
        fs::write(dir.path().join("doc-1.current"), "corrupted!").unwrap();
        assert_eq!(store.restore("doc-1").unwrap().content, "draft 4");
        assert_eq!(store.restore("doc-1").unwrap().revision, 5);

        // Next write detects external change, quarantines corrupt current, and clears dir cache.
        store.write(record(6)).unwrap();
        assert_eq!(store.warnings().unwrap().len(), 1);
        assert_eq!(store.restore("doc-1").unwrap().content, "draft 6");

        // Corrupt previous externally; next write quarantines it via fallback write.
        fs::write(dir.path().join("doc-1.previous"), "bad-prev").unwrap();
        store.write(record(7)).unwrap();
        let quarantined: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .flatten()
            .filter(|entry| entry.file_name().to_string_lossy().contains(".damaged-"))
            .collect();
        assert_eq!(quarantined.len(), 2);
        assert_eq!(store.restore("doc-1").unwrap().content, "draft 7");

        // Saved and discard invalidate caches cleanly.
        store.saved("doc-1", 7).unwrap();
        assert!(store.generation_cache.is_empty());
        assert!(store.cached_dir_bytes.is_none());

        store.write(record(8)).unwrap();
        fs::remove_file(dir.path().join("doc-1.current")).unwrap();
        store.write(record(9)).unwrap();
        assert_eq!(store.restore("doc-1").unwrap().content, "draft 9");

        store.discard("doc-1").unwrap();
        assert!(store.generation_cache.is_empty());
        assert!(store.cached_dir_bytes.is_none());
    }
}
