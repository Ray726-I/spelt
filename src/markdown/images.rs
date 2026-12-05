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
    if remote_image_url(destination) {
        return if allow_remote_images {
            destination.into()
        } else {
            super::BLOCKED_REMOTE_IMAGE.into()
        };
    }
    let Some((path, mime)) = resolve_local_path(destination, base) else {
        return super::LOCAL_IMAGE_PLACEHOLDER.into();
    };
    let encoded: Option<Arc<str>> = if let Some((modified, length)) = file_stamp(&path) {
        if length > limits.max_image_file_bytes as u64 {
            return super::LOCAL_IMAGE_PLACEHOLDER.into();
        }
        let key = (path, modified, length);
        let cached = IMAGE_CACHE
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .cache
            .get(&key)
            .cloned();
        match cached {
            Some(value) => Some(value),
            None => {
                let encoded = read_bounded(&key.0, limits.max_image_file_bytes)
                    .map(|bytes| Arc::from(STANDARD.encode(bytes)));
                // A smaller per-call limit must not poison the process cache.
                // Cache only contents verified against the stamped version.
                if let Some(value) = &encoded {
                    if file_stamp(&key.0) == Some((modified, length)) {
                        IMAGE_CACHE
                            .lock()
                            .unwrap_or_else(|error| error.into_inner())
                            .insert(key, Arc::clone(value));
                    }
                }
                encoded
            }
        }
    } else {
        read_bounded(&path, limits.max_image_file_bytes)
            .map(|bytes| Arc::from(STANDARD.encode(bytes)))
    };
    match encoded {
        Some(encoded) => format!("data:{mime};base64,{encoded}"),
        None => super::LOCAL_IMAGE_PLACEHOLDER.into(),
    }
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

/// Resolve a Markdown image destination to a canonical local path inside the
/// document directory and its media type. Relative and absolute paths are
/// accepted only when their canonical target is within that directory.
pub(crate) fn resolve_local_path(
    destination: &str,
    base: Option<&Path>,
) -> Option<(PathBuf, &'static str)> {
    if destination.contains(':') && !Path::new(destination).is_absolute() {
        return None;
    }
    let base = base?;
    let decoded = percent_encoding::percent_decode_str(destination)
        .decode_utf8()
        .ok()?;
    let path = base.join(decoded.as_ref()).canonicalize().ok()?;
    if !path.starts_with(base) {
        return None;
    }
    let mime = match path.extension()?.to_str()?.to_ascii_lowercase().as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        _ => return None,
    };
    Some((path, mime))
}

/// Read at most `limit` bytes. The file is opened and read with a hard bound;
/// metadata length is advisory only, so a file that grows after a metadata
/// check still cannot exceed the per-image budget.
pub(crate) fn read_bounded(path: &Path, limit: usize) -> Option<Vec<u8>> {
    let file = File::open(path).ok()?;
    let metadata = file.metadata().ok()?;
    if !metadata.is_file() {
        return None;
    }
    let mut bytes = Vec::new();
    file.take(limit as u64 + 1).read_to_end(&mut bytes).ok()?;
    if bytes.len() > limit {
        return None;
    }
    Some(bytes)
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
