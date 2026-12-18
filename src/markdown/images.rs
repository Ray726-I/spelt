use super::{
    author_html::tokenize_fragment, limits::RenderLimits, remote_image_url, PreviewLimitError,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use html5ever::tokenizer::{TagKind, Token};
use std::{
    collections::{HashMap, VecDeque},
    fs::File,
    io::Read,
    path::{Path, PathBuf},
    sync::{Arc, LazyLock, Mutex},
    time::SystemTime,
};

/// One version of a local image file: canonical path, modification time, and
/// length. Editing an image changes at least its mtime or its length, so an
/// entry is never served for a different version of the file.
type ImageKey = (PathBuf, SystemTime, u64);

/// Upper bounds for the process-wide encoded-image cache. Entries are evicted
/// oldest-first until both the count and the byte budget hold.
const MAX_IMAGE_CACHE_ENTRIES: usize = 128;
const MAX_IMAGE_CACHE_BYTES: usize = 64 * 1024 * 1024;

/// Process-wide local-image cache keyed by canonical path, mtime, and length.
/// The value is the base64 payload without the `data:` prefix. Budget
/// accounting is still done over the final sanitized HTML on every render, so
/// cache hits are charged once per document occurrence.
#[derive(Default)]
pub(crate) struct ImageCache {
    cache: HashMap<ImageKey, Arc<str>>,
    /// Insertion order, so the oldest entry is evicted first.
    order: VecDeque<ImageKey>,
    /// Total bytes of encoded payloads currently cached.
    bytes: usize,
}

impl ImageCache {
    fn new() -> Self {
        Self::default()
    }

    fn insert(&mut self, key: ImageKey, encoded: Arc<str>) {
        let bytes = encoded.len();
        if bytes > MAX_IMAGE_CACHE_BYTES {
            return;
        }
        if self.cache.contains_key(&key) {
            return;
        }
        self.cache.insert(key.clone(), encoded);
        self.bytes += bytes;
        self.order.push_back(key);
        while self.cache.len() > MAX_IMAGE_CACHE_ENTRIES || self.bytes > MAX_IMAGE_CACHE_BYTES {
            let Some(oldest) = self.order.pop_front() else {
                break;
            };
            if let Some(evicted) = self.cache.remove(&oldest) {
                self.bytes = self.bytes.saturating_sub(evicted.len());
            }
        }
    }
}

static IMAGE_CACHE: LazyLock<Mutex<ImageCache>> = LazyLock::new(|| Mutex::new(ImageCache::new()));

/// Reads and encoding stay outside the cache lock. Cloning the cached Arc
/// also keeps copying a large image payload out of the critical section.
pub(crate) fn resolve_image(
    destination: &str,
    base: Option<&Path>,
    allow_remote_images: bool,
    limits: &RenderLimits,
) -> String {
    match resolve_image_detailed(destination, base, allow_remote_images, limits) {
        Ok(src) => src,
        Err(_) if remote_image_url(destination) && !allow_remote_images => {
            super::BLOCKED_REMOTE_IMAGE.into()
        }
        Err(_) => super::LOCAL_IMAGE_PLACEHOLDER.into(),
    }
}

pub(crate) fn resolve_image_detailed(
    destination: &str,
    base: Option<&Path>,
    allow_remote_images: bool,
    limits: &RenderLimits,
) -> Result<String, String> {
    if destination.trim().is_empty() {
        return Err("Invalid image destination.".into());
    }
    if remote_image_url(destination) {
        return if allow_remote_images {
            Ok(destination.into())
        } else {
            Err("Remote images are blocked.".into())
        };
    }
    let (path, mime) = resolve_local_path_detailed(destination, base)?;
    let size_limit_message = || {
        let mib = limits.max_image_file_bytes / super::limits::MIB;
        if mib > 0 {
            format!("Image exceeds the {mib} MiB size limit.")
        } else {
            format!(
                "Image exceeds the {} byte size limit.",
                limits.max_image_file_bytes
            )
        }
    };
    let data_url: Arc<str> = if let Some((modified, length)) = file_stamp(&path) {
        if length > limits.max_image_file_bytes as u64 {
            return Err(size_limit_message());
        }
        let key = (path, modified, length);
        let cached = IMAGE_CACHE
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .cache
            .get(&key)
            .cloned();
        match cached {
            Some(value) => value,
            None => {
                let bytes = read_bounded_detailed(&key.0, limits.max_image_file_bytes).map_err(
                    |error| match error {
                        ImageReadError::TooLarge => size_limit_message(),
                        ImageReadError::Io => "Local image file could not be read.".into(),
                    },
                )?;
                let mut url = String::with_capacity(mime.len() + 13 + (bytes.len() / 3 + 1) * 4);
                url.push_str("data:");
                url.push_str(mime);
                url.push_str(";base64,");
                STANDARD.encode_string(&bytes, &mut url);
                let data_url: Arc<str> = Arc::from(url);
                // A smaller per-call limit must not poison the process cache.
                // Cache only contents verified against the stamped version.
                if file_stamp(&key.0) == Some((modified, length)) {
                    IMAGE_CACHE
                        .lock()
                        .unwrap_or_else(|error| error.into_inner())
                        .insert(key, Arc::clone(&data_url));
                }
                data_url
            }
        }
    } else {
        let bytes =
            read_bounded_detailed(&path, limits.max_image_file_bytes).map_err(
                |error| match error {
                    ImageReadError::TooLarge => size_limit_message(),
                    ImageReadError::Io => "Local image file could not be read.".into(),
                },
            )?;
        let mut url = String::with_capacity(mime.len() + 13 + (bytes.len() / 3 + 1) * 4);
        url.push_str("data:");
        url.push_str(mime);
        url.push_str(";base64,");
        STANDARD.encode_string(&bytes, &mut url);
        return Ok(url);
    };
    Ok(data_url.to_string())
}

/// Modification time and length of a canonical local image. Missing paths,
/// non-regular files, and filesystems without a usable modification time have
/// no stamp and are therefore read uncached.
fn file_stamp(path: &Path) -> Option<(SystemTime, u64)> {
    let metadata = std::fs::metadata(path).ok()?;
    if !metadata.is_file() {
        return None;
    }
    Some((metadata.modified().ok()?, metadata.len()))
}

/// Count every sanitized `<img src>` occurrence and every data-URL output byte.
/// This runs once over the final document, so Markdown-generated images and
/// author HTML images cannot use separate budgets and cache hits are charged
/// exactly as many times as they appear.
pub(crate) fn account_images(html: &str, limits: &RenderLimits) -> Result<(), PreviewLimitError> {
    if !html.contains("<img") {
        return Ok(());
    }
    let mut occurrences = 0usize;
    let mut encoded_bytes = 0usize;
    let mut error = None;
    tokenize_fragment(html, |token| {
        if error.is_some() {
            return;
        }
        let Token::TagToken(tag) = token else {
            return;
        };
        let tag_name: &str = tag.name.as_ref();
        if tag.kind == TagKind::EndTag || !tag_name.eq_ignore_ascii_case("img") {
            return;
        }
        let Some(source) = tag.attrs.iter().find(|attribute| {
            let name: &str = attribute.name.local.as_ref();
            name.eq_ignore_ascii_case("src")
        }) else {
            return;
        };
        occurrences += 1;
        if occurrences > limits.max_image_occurrences {
            error = Some(PreviewLimitError::new(
                super::PreviewLimitKind::ImageOccurrences,
                format!(
                    "This document contains more than the {} image occurrences allowed in a preview.",
                    limits.max_image_occurrences
                ),
            ));
            return;
        }
        let source_url: &str = source.value.as_ref();
        if super::is_data_url(source_url) {
            encoded_bytes = encoded_bytes.saturating_add(source_url.len());
            if encoded_bytes > limits.max_encoded_image_bytes {
                error = Some(PreviewLimitError::new(
                    super::PreviewLimitKind::ImageBytes,
                    format!(
                        "This document's embedded images need more than the {} MiB preview limit.",
                        limits.max_encoded_image_bytes / super::limits::MIB
                    ),
                ));
            }
        }
    });
    error.map_or(Ok(()), Err)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ImageReadError {
    TooLarge,
    Io,
}

fn normalize_lexical(path: &Path) -> PathBuf {
    let mut stack: Vec<std::path::Component<'_>> = Vec::new();
    for component in path.components() {
        match component {
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                if matches!(stack.last(), Some(std::path::Component::Normal(_))) {
                    stack.pop();
                } else if !matches!(
                    stack.last(),
                    Some(std::path::Component::RootDir | std::path::Component::Prefix(_))
                ) {
                    stack.push(component);
                }
            }
            _ => stack.push(component),
        }
    }
    stack.into_iter().collect()
}

fn escapes_base(base: &Path, target: &Path) -> bool {
    let normalized_base = normalize_lexical(base);
    let combined = if target.is_absolute() {
        target.to_path_buf()
    } else {
        normalized_base.join(target)
    };
    !normalize_lexical(&combined).starts_with(&normalized_base)
}

fn canonical_ancestor_escapes_base(base: &Path, joined: &Path) -> bool {
    let normalized = normalize_lexical(joined);
    for candidate in [joined, normalized.as_path()] {
        let mut current = Some(candidate);
        let mut found_ancestor = false;
        while let Some(prefix) = current {
            if let Ok(resolved) = prefix.canonicalize() {
                found_ancestor = true;
                if !resolved.starts_with(base) {
                    return true;
                }
                break;
            }
            current = prefix.parent();
        }
        if !found_ancestor {
            return true;
        }
    }
    false
}

/// Resolve a Markdown image destination to a canonical local path inside the
/// document directory and its media type, returning an actionable error reason
/// without acting as an outside-folder existence oracle.
pub(crate) fn resolve_local_path_detailed(
    destination: &str,
    base: Option<&Path>,
) -> Result<(PathBuf, &'static str), String> {
    if destination.contains(':') && !Path::new(destination).is_absolute() {
        return Err(
            "Unsupported image link scheme. Only local image files and HTTPS images are supported."
                .into(),
        );
    }
    let Some(base) = base else {
        return Err("Save this document before loading local images.".into());
    };
    let decoded = percent_encoding::percent_decode_str(destination)
        .decode_utf8()
        .map_err(|_| "Image path contains invalid URL encoding.".to_string())?;
    let target = Path::new(decoded.as_ref());
    if !target.is_absolute() && escapes_base(base, target) {
        return Err("Image is outside the document folder.".into());
    }
    let joined = base.join(target);
    let path = match joined.canonicalize() {
        Ok(path) => path,
        Err(error) => {
            if canonical_ancestor_escapes_base(base, &joined) {
                return Err("Image is outside the document folder.".into());
            }
            return Err(match error.kind() {
                std::io::ErrorKind::NotFound => "Local image file not found.".into(),
                _ => "Local image file could not be accessed.".into(),
            });
        }
    };
    if !path.starts_with(base) {
        return Err("Image is outside the document folder.".into());
    }
    if !path.is_file() {
        return Err("Image path does not point to a file.".into());
    }
    let ext = path
        .extension()
        .and_then(|extension| extension.to_str())
        .map(|extension| extension.to_ascii_lowercase());
    let mime = match ext.as_deref() {
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("svg") => "image/svg+xml",
        Some(other) => {
            return Err(format!(
                "Unsupported image format (.{other}). Supported formats: PNG, JPEG, GIF, WebP, and SVG."
            ));
        }
        None => {
            return Err(
                "Unsupported image format. Supported formats: PNG, JPEG, GIF, WebP, and SVG."
                    .into(),
            );
        }
    };
    Ok((path, mime))
}

/// Resolve a Markdown image destination to a canonical local path inside the
/// document directory and its media type. Relative and absolute paths are
/// accepted only when their canonical target is within that directory.
pub(crate) fn resolve_local_path(
    destination: &str,
    base: Option<&Path>,
) -> Option<(PathBuf, &'static str)> {
    resolve_local_path_detailed(destination, base).ok()
}

pub(crate) fn read_bounded_detailed(path: &Path, limit: usize) -> Result<Vec<u8>, ImageReadError> {
    let file = File::open(path).map_err(|_| ImageReadError::Io)?;
    let metadata = file.metadata().map_err(|_| ImageReadError::Io)?;
    if !metadata.is_file() {
        return Err(ImageReadError::Io);
    }
    let mut bytes = Vec::with_capacity((metadata.len() as usize).min(limit));
    file.take(limit as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| ImageReadError::Io)?;
    if bytes.len() > limit {
        return Err(ImageReadError::TooLarge);
    }
    Ok(bytes)
}

/// Read at most `limit` bytes. The file is opened and read with a hard bound;
/// metadata length is advisory only, so a file that grows after a metadata
/// check still cannot exceed the per-image budget.
pub(crate) fn read_bounded(path: &Path, limit: usize) -> Option<Vec<u8>> {
    read_bounded_detailed(path, limit).ok()
}

/// Compatibility helper used by the focused image-security test.
#[allow(dead_code)]
pub(crate) fn local_image(
    destination: &str,
    base: Option<&Path>,
    allow_remote_images: bool,
) -> Option<String> {
    if remote_image_url(destination) {
        return Some(if allow_remote_images {
            destination.into()
        } else {
            super::BLOCKED_REMOTE_IMAGE.into()
        });
    }
    let base = base?.canonicalize().ok()?;
    let (path, mime) = resolve_local_path(destination, Some(&base))?;
    let bytes = read_bounded(&path, 10 * 1024 * 1024)?;
    Some(format!("data:{mime};base64,{}", STANDARD.encode(bytes)))
}
