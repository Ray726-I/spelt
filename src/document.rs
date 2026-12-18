use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    borrow::Cow,
    fs,
    io::{self, Read, Write},
    path::{Path, PathBuf},
    time::SystemTime,
};

pub const MAX_DOCUMENT_BYTES: u64 = 20 * 1024 * 1024;
pub const MAX_IMAGE_BYTES: u64 = 10 * 1024 * 1024;

#[derive(Clone, Debug)]
pub struct OpenDocument {
    pub path: PathBuf,
    pub fingerprint: String,
    pub crlf: bool,
    pub bom: bool,
    pub line_ending: &'static str,
    modified: Option<SystemTime>,
    len: u64,
}

#[derive(Debug)]
pub enum SaveError {
    Changed(String),
    Other(String),
}

impl SaveError {
    pub fn code(&self) -> &'static str {
        match self {
            SaveError::Changed(_) => "file_changed",
            SaveError::Other(_) => "error",
        }
    }

    pub fn message(&self) -> &str {
        match self {
            SaveError::Changed(message) | SaveError::Other(message) => message,
        }
    }
}

impl From<String> for SaveError {
    fn from(error: String) -> Self {
        SaveError::Other(error)
    }
}

impl From<&str> for SaveError {
    fn from(error: &str) -> Self {
        SaveError::Other(error.into())
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Document {
    pub document_id: String,
    pub revision: u64,
    pub path: String,
    pub name: String,
    pub content: String,
    pub line_ending: &'static str,
    pub writable: bool,
}

// Probe handles only; never write document bytes. Atomic saves also require
// creating a sibling, so file write access alone is insufficient.
pub fn writable(path: &Path) -> bool {
    let Ok(metadata) = fs::symlink_metadata(path) else {
        return false;
    };
    if metadata.file_type().is_symlink()
        || !metadata.is_file()
        || metadata.permissions().readonly()
        || fs::OpenOptions::new().write(true).open(path).is_err()
    {
        return false;
    }
    path.parent().is_some_and(directory_writable)
}

#[cfg(unix)]
fn directory_writable(parent: &Path) -> bool {
    rustix::fs::access(
        parent,
        rustix::fs::Access::WRITE_OK | rustix::fs::Access::EXEC_OK,
    )
    .is_ok()
}

#[cfg(not(unix))]
fn directory_writable(parent: &Path) -> bool {
    tempfile::Builder::new()
        .prefix(".folio-access-")
        .tempfile_in(parent)
        .is_ok()
}

pub fn rename(document: &OpenDocument, name: &str) -> Result<OpenDocument, String> {
    if name.trim().is_empty() || name == "." || name == ".." || name.contains(['/', '\\', '\0']) {
        return Err("Choose a filename without path separators.".into());
    }
    if changed_exact(document) {
        return Err("This file changed on disk. Reload it before renaming.".into());
    }
    let destination = document
        .path
        .parent()
        .ok_or("Invalid document path")?
        .join(name);
    // A no-replace rename creates the destination exclusively, preserves the
    // document's bytes and identity, and works on FAT/exFAT where hard links
    // are unavailable. If the filesystem cannot perform an exclusive rename,
    // the move fails closed instead of risking a non-atomic hard-link fallback.
    crate::native_move::no_replace(&document.path, &destination)
        .map_err(|error| format!("Could not rename document: {error}"))?;
    let mut renamed = document.clone();
    renamed.path = destination;
    Ok(renamed)
}

pub fn fingerprint(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn read_bytes(path: &Path) -> Result<(Vec<u8>, fs::Metadata), String> {
    let file = fs::File::open(path).map_err(|e| format!("Could not open file: {e}"))?;
    read_regular_bytes(file)
}

fn read_regular_bytes(file: fs::File) -> Result<(Vec<u8>, fs::Metadata), String> {
    let metadata = file.metadata().map_err(|e| e.to_string())?;
    if !metadata.is_file() {
        return Err("Please open a regular text file.".into());
    }
    let mut bytes = Vec::with_capacity((metadata.len() as usize).min(MAX_DOCUMENT_BYTES as usize));
    file.take(MAX_DOCUMENT_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.len() as u64 > MAX_DOCUMENT_BYTES {
        return Err("This file exceeds Spelt's current 20 MB document limit.".into());
    }
    Ok((bytes, metadata))
}

/// Read a regular UTF-8 document up to `max_bytes` without running a write-probe
/// or SHA-256 fingerprint (used for read-only inspection such as link checking
/// and version baselines).
pub(crate) fn load_text_readonly(path: &Path, max_bytes: u64) -> Result<String, String> {
    let limit = max_bytes.min(MAX_DOCUMENT_BYTES);
    let file = fs::File::open(path).map_err(|e| format!("Could not open file: {e}"))?;
    let metadata = file.metadata().map_err(|e| e.to_string())?;
    if !metadata.is_file() {
        return Err("Please open a regular text file.".into());
    }
    if metadata.len() > limit {
        return Err("File exceeds size limit.".into());
    }
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    file.take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.len() as u64 > limit {
        return Err("File exceeds size limit.".into());
    }
    let mut text =
        String::from_utf8(bytes).map_err(|_| "This file is not UTF-8 text.".to_string())?;
    if text.starts_with('\u{feff}') {
        text.drain(..'\u{feff}'.len_utf8());
    }
    if text.contains("\r\n") {
        Ok(text.replace("\r\n", "\n"))
    } else {
        Ok(text)
    }
}

pub fn load(path: &Path) -> Result<(OpenDocument, Document), String> {
    let path = path
        .canonicalize()
        .map_err(|e| format!("Could not find file: {e}"))?;
    let (bytes, metadata) = read_bytes(&path)?;
    let mut text =
        String::from_utf8(bytes).map_err(|_| "This file is not UTF-8 text.".to_string())?;
    let fingerprint = fingerprint(text.as_bytes());
    let bom = text.starts_with('\u{feff}');
    if bom {
        text.drain(..'\u{feff}'.len_utf8());
    }
    let mut has_crlf = false;
    let mut has_lf = false;
    for (offset, _) in text.match_indices('\n') {
        if text[..offset].ends_with('\r') {
            has_crlf = true;
        } else {
            has_lf = true;
        }
        if has_crlf && has_lf {
            break;
        }
    }
    let crlf = has_crlf && !has_lf;
    let line_ending = match (has_crlf, has_lf) {
        (true, true) => "Mixed",
        (true, false) => "CRLF",
        _ => "LF",
    };
    let document = Document {
        document_id: String::new(),
        revision: 0,
        name: path
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .into(),
        path: path.to_string_lossy().into(),
        content: if has_crlf {
            text.replace("\r\n", "\n")
        } else {
            text
        },
        line_ending,
        writable: writable(&path),
    };
    Ok((
        OpenDocument {
            path,
            fingerprint,
            crlf,
            bom,
            line_ending,
            modified: metadata.modified().ok(),
            len: metadata.len(),
        },
        document,
    ))
}

fn normalize_line_endings(text: &str) -> Cow<'_, str> {
    if text.contains("\r\n") {
        Cow::Owned(text.replace("\r\n", "\n"))
    } else {
        Cow::Borrowed(text)
    }
}

fn without_bom(text: &str) -> &str {
    text.strip_prefix('\u{feff}').unwrap_or(text)
}

pub fn changed(document: &OpenDocument) -> bool {
    // This is the 3-second polling check used for the disk-change banner. It may
    // use cheap metadata to avoid reading a large file repeatedly, so it can be
    // conservative but must never be used to authorize a destructive save.
    let Ok(metadata) = fs::metadata(&document.path) else {
        return true;
    };
    if metadata.len() != document.len {
        return true;
    }
    if let (Ok(current), Some(saved)) = (metadata.modified(), document.modified) {
        if current == saved {
            return false;
        }
    }
    changed_exact(document)
}

/// Authoritative content check. Save conflicts must always compare bytes: an
/// external edit can preserve both the file length and its mtime (`touch -r`,
/// coarse timestamp filesystems, editors that restore timestamps), and silently
/// overwriting it would lose data.
pub(crate) fn changed_exact(document: &OpenDocument) -> bool {
    read_bytes(&document.path)
        .map(|(bytes, _)| fingerprint(&bytes) != document.fingerprint)
        .unwrap_or(true)
}

/// A pasted or dropped image that now lives beside its Markdown document.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedImage {
    pub path: String,
    pub name: String,
}

/// Map the image media types a clipboard can expose to the extension used in
/// Markdown. SVG is deliberately absent: raster clipboard data is bounded and
/// simple to validate, while SVG is an XML document with a much wider surface.
pub fn image_extension_from_mime(mime: &str) -> Option<&'static str> {
    match mime.trim().to_ascii_lowercase().as_str() {
        "image/png" => Some("png"),
        "image/jpeg" | "image/jpg" => Some("jpg"),
        "image/gif" => Some("gif"),
        "image/webp" => Some("webp"),
        _ => None,
    }
}

/// Normalize an image filename extension for a dropped file. These are the
/// formats the native renderer itself resolves; extensions it cannot display
/// are rejected rather than copied into the folder.
pub fn image_extension(extension: &str) -> Option<&'static str> {
    match extension.trim().to_ascii_lowercase().as_str() {
        "png" => Some("png"),
        "jpg" | "jpeg" => Some("jpg"),
        "gif" => Some("gif"),
        "webp" => Some("webp"),
        "svg" => Some("svg"),
        _ => None,
    }
}

/// Check the bytes actually match the declared raster format. A clipboard
/// payload is not trusted just because the webview labels it with a MIME type.
pub fn validate_image_bytes(extension: &str, bytes: &[u8]) -> Result<(), String> {
    let valid = match extension.trim().to_ascii_lowercase().as_str() {
        "png" => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
        "jpg" | "jpeg" => bytes.starts_with(&[0xff, 0xd8, 0xff]),
        "gif" => bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a"),
        "webp" => bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP",
        _ => false,
    };
    if valid {
        Ok(())
    } else {
        Err("The pasted image is not a supported PNG, JPEG, GIF, or WebP file.".into())
    }
}

fn image_name(index: usize, extension: &str) -> String {
    if index == 1 {
        format!("image.{extension}")
    } else {
        format!("image-{index}.{extension}")
    }
}

/// Create a fresh image file without ever replacing an existing one. The
/// exclusive create is what makes two quick pastes race safely.
fn create_image_file(directory: &Path, extension: &str) -> Result<(fs::File, PathBuf), String> {
    if !directory.is_dir() {
        return Err("The document's folder is no longer available.".into());
    }
    for index in 1..=10_000usize {
        let path = directory.join(image_name(index, extension));
        match fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
        {
            Ok(file) => return Ok((file, path)),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(format!("Could not create the image file: {error}")),
        }
    }
    Err("Could not find an unused image filename.".into())
}

fn saved_image(path: PathBuf) -> SavedImage {
    let name = path
        .file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .into();
    SavedImage {
        path: path.to_string_lossy().into(),
        name,
    }
}

/// Save clipboard bytes beside the document under the next free `image.*`
/// name. The returned name is safe to place directly in Markdown.
pub fn save_image_bytes(
    directory: &Path,
    bytes: &[u8],
    extension: &str,
) -> Result<SavedImage, String> {
    if bytes.is_empty() {
        return Err("The pasted image is empty.".into());
    }
    if bytes.len() as u64 > MAX_IMAGE_BYTES {
        return Err("The pasted image exceeds Spelt's 10 MB image limit.".into());
    }
    validate_image_bytes(extension, bytes)?;
    let (mut file, path) = create_image_file(directory, extension)?;
    if let Err(error) = file.write_all(bytes) {
        drop(file);
        let _ = fs::remove_file(&path);
        return Err(format!("Could not save the image: {error}"));
    }
    Ok(saved_image(path))
}

fn validate_imported_image_bytes(extension: &str, bytes: &[u8]) -> Result<(), String> {
    if extension.eq_ignore_ascii_case("svg") {
        let text = std::str::from_utf8(bytes)
            .map_err(|_| "The dropped SVG image is not valid UTF-8 XML.")?;
        let document = roxmltree::Document::parse(text)
            .map_err(|_| "The dropped SVG image is not valid XML.")?;
        if !document
            .root_element()
            .tag_name()
            .name()
            .eq_ignore_ascii_case("svg")
        {
            return Err("The dropped SVG image does not have an <svg> root element.".into());
        }
        return Ok(());
    }
    validate_image_bytes(extension, bytes).map_err(|_| {
        "The dropped image is not a supported PNG, JPEG, GIF, WebP, or SVG file.".into()
    })
}

/// Copy a dropped image into the document's folder under the next free
/// `image.*` name. The source file is read-only to Folio and is never moved or
/// changed; a growing source is still capped by the read budget.
pub fn import_image(directory: &Path, source: &Path) -> Result<SavedImage, String> {
    let metadata = fs::metadata(source)
        .map_err(|error| format!("Could not read the dropped image: {error}"))?;
    if !metadata.is_file() {
        return Err("Drop a regular image file, not a folder.".into());
    }
    if metadata.len() == 0 {
        return Err("The dropped image is empty.".into());
    }
    if metadata.len() > MAX_IMAGE_BYTES {
        return Err("The dropped image exceeds Spelt's 10 MB image limit.".into());
    }
    let extension = source
        .extension()
        .and_then(|value| value.to_str())
        .and_then(image_extension)
        .ok_or("Only PNG, JPEG, GIF, WebP, and SVG images can be added.")?;
    let mut input = fs::File::open(source)
        .map_err(|error| format!("Could not read the dropped image: {error}"))?;
    let mut bytes = Vec::with_capacity((metadata.len() as usize).min(MAX_IMAGE_BYTES as usize));
    Read::by_ref(&mut input)
        .take(MAX_IMAGE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("Could not read the dropped image: {error}"))?;
    if bytes.is_empty() {
        return Err("The dropped image is empty.".into());
    }
    if bytes.len() as u64 > MAX_IMAGE_BYTES {
        return Err("The dropped image exceeds Spelt's 10 MB image limit.".into());
    }
    validate_imported_image_bytes(extension, &bytes)?;
    let (mut output, path) = create_image_file(directory, extension)?;
    if let Err(error) = output.write_all(&bytes) {
        drop(output);
        let _ = fs::remove_file(&path);
        return Err(format!("Could not save the dropped image: {error}"));
    }
    Ok(saved_image(path))
}

#[cfg(test)]
fn save(
    path: &Path,
    text: &str,
    previous: Option<&OpenDocument>,
    force: bool,
) -> Result<OpenDocument, SaveError> {
    save_with_encoding(path, text, previous, force, None)
}

#[cfg(test)]
pub fn save_with_encoding(
    path: &Path,
    text: &str,
    previous: Option<&OpenDocument>,
    force: bool,
    encoding: Option<(bool, bool)>,
) -> Result<OpenDocument, SaveError> {
    let destination = save_destination(path, previous)?;
    save_to_destination(destination, text, previous, force, encoding)
}

pub fn save_destination(
    path: &Path,
    previous: Option<&OpenDocument>,
) -> Result<PathBuf, SaveError> {
    // A normal save targets the document's already canonical path. Save As
    // resolves the chosen folder (following intentional directory links) but
    // deliberately leaves the final entry unresolved: the writer inspects that
    // entry without following links.
    Ok(if previous.is_some_and(|document| document.path == path) {
        path.to_path_buf()
    } else {
        let name = path.file_name().ok_or("Invalid save path.")?;
        let parent = path.parent().unwrap_or_else(|| Path::new(""));
        let parent = if parent.as_os_str().is_empty() {
            Path::new(".")
        } else {
            parent
        };
        parent
            .canonicalize()
            .map_err(|error| format!("Could not find the save folder: {error}"))?
            .join(name)
    })
}

pub fn save_to_destination(
    destination: PathBuf,
    text: &str,
    previous: Option<&OpenDocument>,
    force: bool,
    encoding: Option<(bool, bool)>,
) -> Result<OpenDocument, SaveError> {
    if text.len() as u64 > MAX_DOCUMENT_BYTES {
        return Err("This document exceeds Spelt's current 20 MB limit.".into());
    }
    let baseline = previous.filter(|document| !force && document.path == destination);
    let (bom, crlf) = previous
        .map(|document| (document.bom, document.crlf))
        .or(encoding)
        .unwrap_or_default();
    let normalized = normalize_line_endings(text);
    let mut content = if crlf {
        Cow::Owned(normalized.replace('\n', "\r\n"))
    } else {
        normalized
    };
    if bom {
        content.to_mut().insert(0, '\u{feff}');
    }
    if content.len() as u64 > MAX_DOCUMENT_BYTES {
        return Err("This document exceeds Spelt's current 20 MB limit.".into());
    }
    let normalized_ending = if crlf { "CRLF" } else { "LF" };
    let (metadata, fingerprint, line_ending) =
        match write_atomically(&destination, &content, baseline)? {
            AtomicSave::Unchanged(metadata, fingerprint) => (
                Some(metadata),
                fingerprint,
                baseline.map_or(normalized_ending, |document| document.line_ending),
            ),
            AtomicSave::Written(metadata) => {
                (metadata, fingerprint(content.as_bytes()), normalized_ending)
            }
        };
    Ok(OpenDocument {
        path: destination,
        fingerprint,
        crlf,
        bom,
        line_ending,
        modified: metadata
            .as_ref()
            .and_then(|metadata| metadata.modified().ok()),
        len: metadata
            .map(|metadata| metadata.len())
            .unwrap_or(content.len() as u64),
    })
}

enum AtomicSave {
    Unchanged(fs::Metadata, String),
    Written(Option<fs::Metadata>),
}

fn check_save_conflict(
    baseline: Option<&OpenDocument>,
    content: &str,
    read: impl FnOnce() -> Result<(Vec<u8>, fs::Metadata), String>,
) -> Result<Option<AtomicSave>, SaveError> {
    let Some(document) = baseline else {
        return Ok(None);
    };
    let changed = || {
        SaveError::Changed(
            "This file changed on disk. Reload it or explicitly overwrite it.".into(),
        )
    };
    let (bytes, metadata) = read().map_err(|_| changed())?;
    let fingerprint = fingerprint(&bytes);
    if fingerprint != document.fingerprint {
        return Err(changed());
    }
    // Compare the same buffer representation produced by load. If it is
    // clean, preserve the original bytes and avoid replacing the file.
    let disk = std::str::from_utf8(&bytes).map_err(|_| changed())?;
    let edited = if document.bom {
        without_bom(content)
    } else {
        content
    };
    let unchanged = normalize_line_endings(without_bom(disk)) == normalize_line_endings(edited);
    Ok(unchanged.then_some(AtomicSave::Unchanged(metadata, fingerprint)))
}

const SAVE_PERMISSIONS_ERROR: &str =
    "Filesystem permissions prevent saving this file. Use Save As to create a writable copy.";

/// Replace `path` atomically. On Unix the parent directory is opened once and
/// every component is traversed with `O_NOFOLLOW`, then the temporary file and
/// rename are performed relative to that directory descriptor. A link swapped
/// into the final component is therefore replaced as a link (never followed),
/// and an ancestor swapped for a link makes the traversal fail closed. Other
/// platforms keep the path-based check-then-rename sequence and its small race.
fn write_atomically(
    path: &Path,
    content: &str,
    baseline: Option<&OpenDocument>,
) -> Result<AtomicSave, SaveError> {
    #[cfg(unix)]
    {
        write_atomically_unix(path, content, baseline)
    }
    #[cfg(not(unix))]
    {
        write_atomically_portable(path, content, baseline)
    }
}

#[cfg(unix)]
fn open_document_folder(parent: &Path) -> Result<fs::File, String> {
    use std::path::Component;

    let directory_flags =
        rustix::fs::OFlags::DIRECTORY | rustix::fs::OFlags::NOFOLLOW | rustix::fs::OFlags::CLOEXEC;
    // A searchable ancestor need not be readable on Linux.
    #[cfg(target_os = "linux")]
    let directory_flags = directory_flags | rustix::fs::OFlags::PATH;
    #[cfg(not(target_os = "linux"))]
    let directory_flags = directory_flags | rustix::fs::OFlags::RDONLY;
    let mut directory = rustix::fs::open("/", directory_flags, rustix::fs::Mode::empty())
        .map(fs::File::from)
        .map_err(|error| format!("Could not open the save folder: {error}"))?;
    for component in parent.components() {
        match component {
            Component::RootDir => {}
            Component::Normal(part) => {
                directory = rustix::fs::openat(
                    &directory,
                    part,
                    directory_flags,
                    rustix::fs::Mode::empty(),
                )
                .map(fs::File::from)
                .map_err(|error| {
                    format!("The document's folder changed before saving. Reload it and try again ({error}).")
                })?;
            }
            _ => return Err("Invalid save path.".into()),
        }
    }
    Ok(directory)
}

/// Read the current on-disk version of an already open document without
/// treating a symbolic-link replacement as the original file.
pub(crate) fn read_disk_version(document: &OpenDocument) -> Result<String, String> {
    let path = &document.path;
    #[cfg(unix)]
    let (bytes, _) = {
        let folder = open_document_folder(path.parent().ok_or("Invalid document path.")?)?;
        let name = path.file_name().ok_or("Invalid document path.")?;
        let file = rustix::fs::openat(
            &folder,
            name,
            rustix::fs::OFlags::RDONLY
                | rustix::fs::OFlags::NOFOLLOW
                | rustix::fs::OFlags::NONBLOCK
                | rustix::fs::OFlags::CLOEXEC,
            rustix::fs::Mode::empty(),
        )
        .map_err(|error| format!("Could not read the on-disk document: {error}"))?;
        read_regular_bytes(fs::File::from(file))?
    };
    #[cfg(windows)]
    let (bytes, _) = {
        if path.canonicalize().ok().as_ref() != Some(path) {
            return Err("The original path is no longer available.".into());
        }
        let file = crate::file_operations::read_windows_file(path)
            .map_err(|error| format!("Could not read the on-disk document: {error}"))?;
        read_regular_bytes(file)?
    };
    #[cfg(not(any(unix, windows)))]
    let (bytes, _) = read_bytes(path)?;
    let text = String::from_utf8(bytes).map_err(|_| "This file is not UTF-8 text.")?;
    Ok(without_bom(&text).replace("\r\n", "\n"))
}

#[cfg(unix)]
fn write_atomically_unix(
    path: &Path,
    content: &str,
    baseline: Option<&OpenDocument>,
) -> Result<AtomicSave, SaveError> {
    let parent = path.parent().ok_or("Invalid save path.")?;
    let name = path.file_name().ok_or("Invalid save path.")?;
    let directory = open_document_folder(parent)?;
    let existing = match rustix::fs::statat(&directory, name, rustix::fs::AtFlags::SYMLINK_NOFOLLOW)
    {
        Ok(stat) => Some(stat),
        Err(error) if error == rustix::io::Errno::NOENT => None,
        Err(error) => return Err(format!("Could not inspect the save path: {error}").into()),
    };
    let permissions = if let Some(stat) = existing {
        let file_type = rustix::fs::FileType::from_raw_mode(stat.st_mode);
        if file_type.is_symlink() {
            return Err("Refusing to save through a symbolic link. Choose a regular file.".into());
        }
        if !file_type.is_file() {
            return Err("Please save to a regular file.".into());
        }
        if stat.st_mode & 0o222 == 0 {
            return Err(SAVE_PERMISSIONS_ERROR.into());
        }
        // Probe write access without truncating. A normal save also reads its
        // baseline through this handle, within the same directory as the rename.
        let access = if baseline.is_some() {
            rustix::fs::OFlags::RDWR
        } else {
            rustix::fs::OFlags::WRONLY
        };
        let file = rustix::fs::openat(
            &directory,
            name,
            access
                | rustix::fs::OFlags::NOFOLLOW
                | rustix::fs::OFlags::NONBLOCK
                | rustix::fs::OFlags::CLOEXEC,
            rustix::fs::Mode::empty(),
        )
        .map(fs::File::from)
        .map_err(|_| SAVE_PERMISSIONS_ERROR)?;
        let metadata = file.metadata().map_err(|error| error.to_string())?;
        if !metadata.is_file() {
            return Err("Please save to a regular file.".into());
        }
        if metadata.permissions().readonly() {
            return Err(SAVE_PERMISSIONS_ERROR.into());
        }
        if let Some(unchanged) =
            check_save_conflict(baseline, content, || read_regular_bytes(file))?
        {
            return Ok(unchanged);
        }
        Some(metadata.permissions())
    } else {
        check_save_conflict(baseline, content, || Err("The document is missing.".into()))?;
        None
    };
    let create_flags = rustix::fs::OFlags::WRONLY
        | rustix::fs::OFlags::CREATE
        | rustix::fs::OFlags::EXCL
        | rustix::fs::OFlags::NOFOLLOW
        | rustix::fs::OFlags::CLOEXEC;
    let mut created = None;
    let mode = if permissions.is_some() { 0o600 } else { 0o666 };
    for _ in 0..8 {
        let temporary = format!(".folio-save-{}", crate::workspace::fresh_id());
        match rustix::fs::openat(
            &directory,
            &temporary,
            create_flags,
            rustix::fs::Mode::from_raw_mode(mode),
        ) {
            Ok(file) => {
                created = Some((temporary, fs::File::from(file)));
                break;
            }
            Err(error) if error == rustix::io::Errno::EXIST => continue,
            Err(error) => return Err(format!("Could not create save file: {error}").into()),
        }
    }
    let (temporary, mut file) = created.ok_or("Could not create save file.")?;
    let result = (|| -> Result<_, SaveError> {
        if let Some(permissions) = permissions {
            file.set_permissions(permissions)
                .map_err(|error| error.to_string())?;
        }
        file.write_all(content.as_bytes())
            .and_then(|_| file.sync_all())
            .map_err(|error| error.to_string())?;
        rustix::fs::renameat(&directory, &temporary, &directory, name)
            .map_err(|error| format!("Could not save document: {error}"))?;
        Ok(AtomicSave::Written(file.metadata().ok()))
    })();
    if result.is_err() {
        let _ = rustix::fs::unlinkat(&directory, &temporary, rustix::fs::AtFlags::empty());
    } else {
        // Open a readable handle for the best-effort sync, since O_PATH
        // descriptors cannot be synced.
        if let Ok(handle) = rustix::fs::openat(
            &directory,
            ".",
            rustix::fs::OFlags::RDONLY
                | rustix::fs::OFlags::DIRECTORY
                | rustix::fs::OFlags::CLOEXEC,
            rustix::fs::Mode::empty(),
        ) {
            let _ = fs::File::from(handle).sync_all();
        }
    }
    result
}

#[cfg(not(unix))]
fn write_atomically_portable(
    path: &Path,
    content: &str,
    baseline: Option<&OpenDocument>,
) -> Result<AtomicSave, SaveError> {
    let existing = match fs::symlink_metadata(path) {
        Ok(metadata) => Some(metadata),
        Err(error) if error.kind() == io::ErrorKind::NotFound => None,
        Err(error) => return Err(format!("Could not inspect the save path: {error}").into()),
    };
    if let Some(metadata) = &existing {
        if metadata.file_type().is_symlink() {
            return Err("Refusing to save through a symbolic link. Choose a regular file.".into());
        }
        if !metadata.is_file() {
            return Err("Please save to a regular file.".into());
        }
        if !writable(path) {
            return Err(SAVE_PERMISSIONS_ERROR.into());
        }
    }
    if let Some(unchanged) = check_save_conflict(baseline, content, || read_bytes(path))? {
        return Ok(unchanged);
    }
    let parent = path.parent().ok_or("Invalid save path.")?;
    let mut temp = tempfile::Builder::new()
        .tempfile_in(parent)
        .map_err(|error| format!("Could not create save file: {error}"))?;
    if let Some(metadata) = existing {
        temp.as_file()
            .set_permissions(metadata.permissions())
            .map_err(|error| error.to_string())?;
    }
    temp.write_all(content.as_bytes())
        .map_err(|error| error.to_string())?;
    temp.as_file()
        .sync_all()
        .map_err(|error| error.to_string())?;
    let saved = temp
        .persist(path)
        .map_err(|error| format!("Could not save document: {}", error.error))?;
    if let Ok(directory) = fs::File::open(parent) {
        let _ = directory.sync_all();
    }
    Ok(AtomicSave::Written(saved.metadata().ok()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn save_limits_include_encoded_line_endings_and_bom() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("limit.md");
        let mut text = "a".repeat(MAX_DOCUMENT_BYTES as usize - 5);
        text.push('\n');
        save_with_encoding(&path, &text, None, false, Some((true, true))).unwrap();
        let original = fs::read(&path).unwrap();
        assert_eq!(original.len() as u64, MAX_DOCUMENT_BYTES);
        text.push('!');
        let error = save_with_encoding(&path, &text, None, true, Some((true, true))).unwrap_err();
        assert!(error.message().contains("limit"));
        assert_eq!(fs::read(&path).unwrap(), original);
    }

    #[test]
    fn clean_save_preserves_mixed_line_endings_and_checks_disk_changes() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("mixed.md");
        let original = b"one\r\ntwo\nthree\r\n";
        fs::write(&path, original).unwrap();
        let (opened, document) = load(&path).unwrap();
        assert_eq!(document.line_ending, "Mixed");
        let saved = save(&path, &document.content, Some(&opened), false).unwrap();
        assert_eq!(fs::read(&path).unwrap(), original);
        assert_eq!(saved.fingerprint, opened.fingerprint);

        // A line-ending-only external edit still counts as a disk change.
        fs::write(&path, b"one\ntwo\nthree\n").unwrap();
        assert!(matches!(
            save(&path, &document.content, Some(&saved), false),
            Err(SaveError::Changed(_))
        ));
    }

    #[test]
    fn a_leading_bom_is_distinct_from_a_typed_zero_width_character() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("note.md");
        fs::write(&path, "\u{feff}original\r\n").unwrap();
        let (opened, _) = load(&path).unwrap();
        let saved = save(&path, "\u{feff}original\n", Some(&opened), false).unwrap();
        assert_eq!(
            fs::read_to_string(&path).unwrap(),
            "\u{feff}\u{feff}original\r\n"
        );
        assert_eq!(load(&path).unwrap().1.content, "\u{feff}original\n");
        assert_eq!(read_disk_version(&saved).unwrap(), "\u{feff}original\n");
        save(&path, "original\n", Some(&saved), false).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "\u{feff}original\r\n");
    }

    #[test]
    fn rename_preserves_bytes_and_refuses_existing_destinations() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("note.md");
        fs::write(&path, "\u{feff}# Keep\r\n").unwrap();
        let (document, _) = load(&path).unwrap();
        fs::write(directory.path().join("taken.md"), "Do not replace").unwrap();
        assert!(rename(&document, "taken.md").is_err());
        assert_eq!(
            fs::read_to_string(directory.path().join("taken.md")).unwrap(),
            "Do not replace"
        );
        for name in ["../escape.md", "sub/note.md", "sub\\note.md", "", ".", ".."] {
            assert!(rename(&document, name).is_err());
        }
        let renamed = rename(&document, "renamed.md").unwrap();
        assert!(!path.exists());
        assert_eq!(
            fs::read_to_string(&renamed.path).unwrap(),
            "\u{feff}# Keep\r\n"
        );
        save(&renamed.path, "# Edited\n", Some(&renamed), false).unwrap();
        assert_eq!(
            fs::read_to_string(&renamed.path).unwrap(),
            "\u{feff}# Edited\r\n"
        );
    }

    #[test]
    fn rename_refuses_external_changes() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("note.md");
        fs::write(&path, "Before").unwrap();
        let (document, _) = load(&path).unwrap();
        fs::write(&path, "After").unwrap();
        assert!(rename(&document, "renamed.md").is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), "After");
        assert!(!directory.path().join("renamed.md").exists());
    }

    #[cfg(unix)]
    #[test]
    fn normal_save_refuses_a_replaced_final_symlink_even_when_forced() {
        let directory = tempfile::tempdir().unwrap();
        let elsewhere = tempfile::tempdir().unwrap();
        let path = directory.path().join("note.md");
        fs::write(&path, "Original").unwrap();
        let (document, _) = load(&path).unwrap();

        let target = elsewhere.path().join("target.md");
        fs::write(&target, "Different target").unwrap();
        fs::remove_file(&path).unwrap();
        std::os::unix::fs::symlink(&target, &path).unwrap();

        for force in [false, true] {
            let error = save(&document.path, "Edited", Some(&document), force).unwrap_err();
            assert!(matches!(error, SaveError::Other(_)), "{error:?}");
            assert!(error.message().contains("symbolic link"), "{error:?}");
            assert_eq!(
                fs::read_to_string(&target).unwrap(),
                "Different target",
                "the symlink target is never overwritten (force: {force})"
            );
            assert!(
                fs::symlink_metadata(&path)
                    .unwrap()
                    .file_type()
                    .is_symlink(),
                "the unexpected link is left for the user to inspect (force: {force})"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn normal_save_refuses_a_replaced_ancestor_directory() {
        let root = tempfile::tempdir().unwrap();
        let notes = root.path().join("notes");
        fs::create_dir(&notes).unwrap();
        let path = notes.join("note.md");
        fs::write(&path, "Original").unwrap();
        let (document, _) = load(&path).unwrap();

        let moved = root.path().join("moved-notes");
        fs::rename(&notes, &moved).unwrap();
        let attacker = tempfile::tempdir().unwrap();
        fs::write(attacker.path().join("note.md"), "Decoy").unwrap();
        std::os::unix::fs::symlink(attacker.path(), &notes).unwrap();

        for force in [false, true] {
            assert!(
                matches!(
                    save(&document.path, "Edited", Some(&document), force),
                    Err(SaveError::Other(_))
                ),
                "a replaced ancestor directory must never redirect a save (force: {force})"
            );
            assert_eq!(
                fs::read_to_string(attacker.path().join("note.md")).unwrap(),
                "Decoy",
                "nothing outside the document's real folder is written (force: {force})"
            );
            assert_eq!(
                fs::read_to_string(moved.join("note.md")).unwrap(),
                "Original",
                "the moved original document is preserved (force: {force})"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn save_as_refuses_an_existing_symlink_destination() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("note.md");
        fs::write(&path, "Original").unwrap();
        let (document, _) = load(&path).unwrap();

        let target = directory.path().join("target.md");
        fs::write(&target, "Different target").unwrap();
        let link = directory.path().join("dest.md");
        std::os::unix::fs::symlink(&target, &link).unwrap();

        for force in [false, true] {
            assert!(
                save(&link, "Edited", Some(&document), force).is_err(),
                "Save As must refuse a symlink destination (force: {force})"
            );
            assert_eq!(
                fs::read_to_string(&target).unwrap(),
                "Different target",
                "the Save As symlink target is never overwritten (force: {force})"
            );
            assert!(
                fs::symlink_metadata(&link)
                    .unwrap()
                    .file_type()
                    .is_symlink(),
                "the Save As link itself is preserved (force: {force})"
            );
        }
    }

    #[test]
    fn save_as_replaces_an_existing_regular_file() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("note.md");
        fs::write(&path, "Original").unwrap();
        let (document, _) = load(&path).unwrap();

        let destination = directory.path().join("copy.md");
        fs::write(&destination, "Old copy").unwrap();
        let saved = save(&destination, "New copy", Some(&document), false).unwrap();
        assert_eq!(fs::read_to_string(&destination).unwrap(), "New copy");
        assert_eq!(saved.path, destination.canonicalize().unwrap());
    }

    #[cfg(unix)]
    #[test]
    fn readonly_permissions_are_reported_and_not_bypassed_by_atomic_save() {
        use std::os::unix::fs::PermissionsExt;
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("locked.md");
        fs::write(&path, "Original").unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o444)).unwrap();
        let (document, data) = load(&path).unwrap();
        assert!(!data.writable);
        assert!(save(&path, "Edit", Some(&document), true).is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), "Original");
        save(
            &directory.path().join("copy.md"),
            "Edit",
            Some(&document),
            false,
        )
        .unwrap();
        assert_eq!(
            fs::read_dir(directory.path()).unwrap().count(),
            2,
            "permission probes leave no files behind"
        );
    }

    #[test]
    fn refuses_to_overwrite_external_changes() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("note.md");
        fs::write(&path, "Original").unwrap();
        let (document, _) = load(&path).unwrap();
        fs::write(&path, "External edit").unwrap();
        let error = save(&path, "My edit", Some(&document), false).unwrap_err();
        assert!(matches!(error, SaveError::Changed(_)), "{error:?}");
        assert_eq!(fs::read_to_string(&path).unwrap(), "External edit");
        save(&path, "My edit", Some(&document), true).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "My edit");
    }

    #[test]
    fn unchanged_metadata_is_not_reported_as_an_external_edit() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("note.md");
        fs::write(&path, "Stable").unwrap();
        let (document, _) = load(&path).unwrap();
        assert!(!changed(&document));
        assert!(save(&path, "Stable", Some(&document), false).is_ok());
    }

    #[test]
    fn save_detects_same_size_edits_even_with_a_restored_mtime() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("note.md");
        fs::write(&path, "Original").unwrap();
        let (document, _) = load(&path).unwrap();
        let original = fs::metadata(&path).unwrap();

        // Same length as "Original", with the original mtime restored. This is
        // the case a metadata-only save check cannot distinguish.
        fs::write(&path, "Changed!").unwrap();
        let file = fs::OpenOptions::new().write(true).open(&path).unwrap();
        file.set_modified(original.modified().unwrap()).unwrap();
        drop(file);
        assert_eq!(fs::metadata(&path).unwrap().len(), original.len());

        let error = save(&path, "My edit", Some(&document), false).unwrap_err();
        assert!(matches!(error, SaveError::Changed(_)), "{error:?}");
        assert_eq!(fs::read_to_string(&path).unwrap(), "Changed!");
    }

    #[cfg(unix)]
    #[test]
    fn new_files_follow_the_process_umask() {
        use std::os::unix::fs::PermissionsExt;
        let directory = tempfile::tempdir().unwrap();
        // Creating a probe with the same requested mode reveals the effective
        // umask without mutating process-global state from a parallel test.
        let probe = tempfile::Builder::new()
            .permissions(fs::Permissions::from_mode(0o666))
            .tempfile_in(directory.path())
            .unwrap();
        let expected = probe.path().metadata().unwrap().permissions().mode() & 0o777;
        let path = directory.path().join("new.md");
        save(&path, "Hello\n", None, false).unwrap();
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            expected
        );
    }

    #[test]
    fn preserves_crlf_bom_and_permissions() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("note.md");
        fs::write(&path, "\u{feff}Hello\r\nworld\r\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&path, fs::Permissions::from_mode(0o640)).unwrap();
        }
        let (document, data) = load(&path).unwrap();
        assert_eq!(data.content, "Hello\nworld\n");
        let saved = save(&path, "Changed\n", Some(&document), false).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "\u{feff}Changed\r\n");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&path).unwrap().permissions().mode() & 0o777,
                0o640
            );
        }
        assert!(!changed(&saved));
    }
    const PNG: &[u8] = b"\x89PNG\r\n\x1a\npayload";

    #[test]
    fn pasted_images_get_unique_names_beside_the_document() {
        let directory = tempfile::tempdir().unwrap();
        let first = save_image_bytes(directory.path(), PNG, "png").unwrap();
        assert_eq!(first.name, "image.png");
        assert_eq!(
            fs::read(&first.path).unwrap(),
            PNG,
            "the pasted bytes are written beside the document"
        );
        let second = save_image_bytes(directory.path(), PNG, "png").unwrap();
        assert_eq!(
            second.name, "image-2.png",
            "an existing image is never overwritten"
        );
        assert_eq!(fs::read(&second.path).unwrap(), PNG);
    }

    #[test]
    fn clipboard_media_types_map_to_renderable_extensions() {
        assert_eq!(image_extension_from_mime("image/png"), Some("png"));
        assert_eq!(image_extension_from_mime("IMAGE/JPEG"), Some("jpg"));
        assert_eq!(image_extension_from_mime("image/webp"), Some("webp"));
        assert_eq!(image_extension_from_mime("image/svg+xml"), None);
        assert_eq!(image_extension("JPEG"), Some("jpg"));
        assert_eq!(image_extension("avif"), None);
    }

    #[test]
    fn pasted_images_must_match_their_declared_format() {
        assert!(validate_image_bytes("png", PNG).is_ok());
        assert!(validate_image_bytes("jpg", PNG).is_err());
        assert!(validate_image_bytes("gif", b"not an image").is_err());
        assert!(save_image_bytes(tempfile::tempdir().unwrap().path(), b"not png", "png").is_err());
    }

    #[test]
    fn imported_images_are_copied_beside_the_document() {
        let directory = tempfile::tempdir().unwrap();
        let source = directory.path().join("downloaded.jpg");
        let jpeg = b"\xff\xd8\xff\xe0jpeg bytes";
        fs::write(&source, jpeg).unwrap();
        let saved = import_image(directory.path(), &source).unwrap();
        assert_eq!(saved.name, "image.jpg");
        assert_eq!(fs::read(&saved.path).unwrap(), jpeg);
        assert_eq!(
            fs::read(&source).unwrap(),
            jpeg,
            "the dropped file is left alone"
        );
    }

    #[test]
    fn imported_images_must_match_their_declared_format() {
        let directory = tempfile::tempdir().unwrap();
        let fake_png = directory.path().join("fake.png");
        fs::write(&fake_png, b"not a png").unwrap();
        assert!(import_image(directory.path(), &fake_png).is_err());

        let fake_svg = directory.path().join("fake.svg");
        fs::write(&fake_svg, b"<html><body>not svg</body></html>").unwrap();
        assert!(import_image(directory.path(), &fake_svg).is_err());

        let valid_svg = directory.path().join("icon.svg");
        let svg =
            b"<svg xmlns=\"http://www.w3.org/2000/svg\"><rect width=\"1\" height=\"1\"/></svg>";
        fs::write(&valid_svg, svg).unwrap();
        let saved = import_image(directory.path(), &valid_svg).unwrap();
        assert_eq!(saved.name, "image.svg");
        assert_eq!(fs::read(&saved.path).unwrap(), svg);
    }

    #[cfg(unix)]
    #[test]
    fn writable_refuses_symlinks() {
        let directory = tempfile::tempdir().unwrap();
        let target = directory.path().join("target.md");
        fs::write(&target, "hello").unwrap();
        let link = directory.path().join("link.md");
        std::os::unix::fs::symlink(&target, &link).unwrap();
        assert!(writable(&target));
        assert!(!writable(&link));
    }

    #[test]
    fn imported_images_refuse_empty_files() {
        let directory = tempfile::tempdir().unwrap();
        let empty = directory.path().join("empty.png");
        fs::write(&empty, b"").unwrap();
        assert!(import_image(directory.path(), &empty).is_err());
    }

    #[test]
    fn imported_images_refuse_other_file_types() {
        let directory = tempfile::tempdir().unwrap();
        let text = directory.path().join("notes.txt");
        fs::write(&text, b"not an image").unwrap();
        assert!(import_image(directory.path(), &text).is_err());
    }

    #[test]
    fn image_imports_and_pastes_are_bounded() {
        let directory = tempfile::tempdir().unwrap();
        let oversized = vec![0; MAX_IMAGE_BYTES as usize + 1];
        assert!(save_image_bytes(directory.path(), &oversized, "png").is_err());
        let source = directory.path().join("huge.png");
        fs::write(&source, &oversized).unwrap();
        assert!(import_image(directory.path(), &source).is_err());
    }
}
