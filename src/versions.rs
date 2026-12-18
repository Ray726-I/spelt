//! Local version snapshots are separate from recovery drafts. A version
//! failure must never turn a successful document write into a failed save.
use super::*;
use std::io::Write;
use std::time::{SystemTime, UNIX_EPOCH};
const MAX_FILE: usize = 2 * 1024 * 1024;
const MAX_TOTAL: u64 = 50 * 1024 * 1024;
const MAX_COUNT: usize = 500;
static LOCK: Mutex<()> = Mutex::new(());

#[derive(Serialize)]
pub struct Version {
    id: String,
    time: u64,
    bytes: u64,
}
fn key(path: &Path) -> String {
    document::fingerprint(path.as_os_str().as_encoded_bytes())
}
fn directory(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("versions-v1"))
}
fn scan(dir: &Path) -> Result<Vec<Version>, String> {
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error.to_string()),
    };
    let mut rows = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|e| e.to_string())?;
        if !entry.file_type().map_err(|e| e.to_string())?.is_file() {
            continue;
        }
        let id = entry.file_name().to_string_lossy().into_owned();
        let mut fields = id.split('.');
        let digest = |s: &str| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit());
        let (Some(path), Some(stamp), Some(hash), None) =
            (fields.next(), fields.next(), fields.next(), fields.next())
        else {
            continue;
        };
        if !digest(path) || !digest(hash) {
            continue;
        }
        let Ok(time) = stamp.parse::<u64>() else {
            continue;
        };
        let bytes = entry.metadata().map_err(|e| e.to_string())?.len();
        rows.push(Version { id, time, bytes });
    }
    rows.sort_unstable_by_key(|row| std::cmp::Reverse(row.time));
    Ok(rows)
}

fn list(dir: &Path, path: &Path) -> Result<Vec<Version>, String> {
    let prefix = key(path);
    Ok(scan(dir)?
        .into_iter()
        .filter(|v| v.id.starts_with(&prefix))
        .collect())
}
fn valid_version_id(id: &str, prefix: &str) -> bool {
    let mut fields = id.split('.');
    let digest = |s: &str| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit());
    let (Some(path), Some(stamp), Some(hash), None) =
        (fields.next(), fields.next(), fields.next(), fields.next())
    else {
        return false;
    };
    path == prefix && digest(path) && digest(hash) && stamp.parse::<u64>().is_ok()
}

fn read(dir: &Path, path: &Path, id: &str) -> Result<String, String> {
    let prefix = key(path);
    if !valid_version_id(id, &prefix) {
        return Err("Version unavailable.".into());
    }
    let file_path = dir.join(id);
    let metadata = fs::symlink_metadata(&file_path).map_err(|_| "Version unavailable.")?;
    if !metadata.is_file() || metadata.len() > MAX_FILE as u64 {
        return Err("Version unavailable.".into());
    }
    let text = fs::read_to_string(file_path).map_err(|e| e.to_string())?;
    if !id.ends_with(&document::fingerprint(text.as_bytes())) {
        return Err("Version has changed.".into());
    }
    Ok(text)
}
fn clear(dir: &Path, path: Option<&Path>) -> Result<(), String> {
    let rows = match path {
        Some(path) => list(dir, path)?,
        None => scan(dir)?,
    };
    for row in rows {
        fs::remove_file(dir.join(row.id)).map_err(|e| e.to_string())?;
    }
    Ok(())
}
fn store(dir: &Path, path: &Path, text: &str, limit: usize) -> Result<(), String> {
    if text.len() > MAX_FILE {
        return Err("Local versions only cover files up to 2 MiB.".into());
    }
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let prefix = key(path);
    let hash = document::fingerprint(text.as_bytes());
    let mut rows = scan(dir)?;
    let latest = rows.iter().find(|v| v.id.starts_with(&prefix));
    if !latest.is_some_and(|row| row.id.ends_with(&hash)) {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64;
        let time = rows
            .first()
            .map_or(now, |v| now.max(v.time.saturating_add(1)));
        let id = format!("{prefix}.{time}.{hash}");
        let mut temp = tempfile::NamedTempFile::new_in(dir).map_err(|e| e.to_string())?;
        temp.write_all(text.as_bytes()).map_err(|e| e.to_string())?;
        temp.persist_noclobber(dir.join(&id))
            .map_err(|e| e.to_string())?;
        rows.insert(
            0,
            Version {
                id,
                time,
                bytes: text.len() as u64,
            },
        );
    }
    let (mut count, mut bytes, mut kept) = (0, 0, 0);
    for row in rows {
        let this_file = row.id.starts_with(&prefix);
        if this_file {
            count += 1;
        }
        if (this_file && count > limit) || bytes + row.bytes > MAX_TOTAL || kept >= MAX_COUNT {
            fs::remove_file(dir.join(row.id)).map_err(|e| e.to_string())?;
        } else {
            bytes += row.bytes;
            kept += 1;
        }
    }
    Ok(())
}

pub fn record(
    app: &tauri::AppHandle,
    path: &Path,
    content: &str,
    limit: usize,
) -> Result<(), String> {
    let _lock = LOCK.lock_or_recover();
    store(&directory(app)?, path, content, limit.clamp(1, 20))
}

#[tauri::command(async)]
pub async fn document_versions(
    document_id: Option<String>,
    action: String,
    version: Option<String>,
    webview: tauri::Webview,
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<AppState>>,
) -> Result<serde_json::Value, String> {
    renderer::ensure_main(webview.label())?;
    let dir = directory(&app)?;
    if action == "clear-all" {
        return tauri::async_runtime::spawn_blocking(move || {
            let _lock = LOCK.lock_or_recover();
            clear(&dir, None)?;
            Ok(serde_json::Value::Null)
        })
        .await
        .map_err(|e| e.to_string())?;
    }
    let doc = state
        .document_registry()
        .get_for(webview.label(), document_id.as_deref())?
        .ok_or("Save this file to use local versions.")?;
    tauri::async_runtime::spawn_blocking(move || {
        let _lock = LOCK.lock_or_recover();
        match action.as_str() {
            "list" => Ok(serde_json::json!(list(&dir, &doc.path)?)),
            "read" => Ok(serde_json::Value::String(read(
                &dir,
                &doc.path,
                version.as_deref().ok_or("Choose a version.")?,
            )?)),
            "clear" => {
                clear(&dir, Some(&doc.path))?;
                Ok(serde_json::Value::Null)
            }
            _ => Err("Unsupported version action.".into()),
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

pub fn baseline(path: &Path) -> Option<String> {
    let metadata = fs::symlink_metadata(path).ok()?;
    if !metadata.is_file() || metadata.len() > MAX_FILE as u64 {
        return None;
    }
    document::load_text_readonly(path, MAX_FILE as u64).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn versions_are_scoped_deduplicated_and_bounded() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().join("versions");
        let first = Path::new("/lab/Sample.md");
        let second = Path::new("/other/Sample.md");
        for text in ["a", "b", "b", "c", "c"] {
            store(&dir, first, text, 2).unwrap();
        }
        store(&dir, second, "unrelated", 2).unwrap();
        let rows = list(&dir, first).unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(read(&dir, first, &rows[0].id).unwrap(), "c");
        assert_eq!(read(&dir, first, &rows[1].id).unwrap(), "b");
        assert!(read(&dir, second, &rows[0].id).is_err());
        assert!(read(&dir, first, "../Sample.md").is_err());
        assert!(store(&dir, first, &"x".repeat(MAX_FILE + 1), 2).is_err());
        fs::write(dir.join("other.txt"), "other").unwrap();
        clear(&dir, Some(first)).unwrap();
        assert!(list(&dir, first).unwrap().is_empty());
        assert_eq!(list(&dir, second).unwrap().len(), 1);
        clear(&dir, None).unwrap();
        assert!(dir.join("other.txt").exists());
    }
}
