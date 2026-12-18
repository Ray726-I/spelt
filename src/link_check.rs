use super::*;
use std::collections::{HashMap, HashSet};

#[derive(Serialize)]
pub struct Finding {
    line: usize,
    target: String,
    reason: &'static str,
    uncertain: bool,
}

#[derive(Serialize)]
pub struct Report {
    checked: usize,
    findings: Vec<Finding>,
    truncated: bool,
}

#[tauri::command(async)]
pub async fn check_document_links(
    document_id: String,
    content: String,
    webview: tauri::Webview,
    state: tauri::State<'_, Arc<AppState>>,
) -> Result<Report, String> {
    renderer::ensure_main(webview.label())?;
    let base = state
        .document_registry()
        .get_for(webview.label(), Some(&document_id))?
        .and_then(|doc| doc.path.parent().map(Path::to_path_buf));
    tauri::async_runtime::spawn_blocking(move || inspect(&content, base.as_deref()))
        .await
        .map_err(|e| e.to_string())?
}

fn inspect(content: &str, base: Option<&Path>) -> Result<Report, String> {
    let index = markdown::link_index::collect(content, true)?;
    let mut report = Report {
        checked: 0,
        findings: Vec::new(),
        truncated: false,
    };
    let mut cache = HashMap::new();
    let mut remaining = 4 * 1024 * 1024;
    let canonical_base = base.and_then(|dir| dir.canonicalize().ok());
    for (line, target, image) in index.links {
        if has_uri_scheme(&target) || target.starts_with("//") {
            continue;
        }
        if report.checked >= 1000 || report.findings.len() >= 200 {
            report.truncated = true;
            break;
        }
        report.checked += 1;
        let (path, anchor) = target.split_once('#').unwrap_or((&target, ""));
        let mut check = || -> Result<(), (&'static str, bool)> {
            if target.is_empty() {
                return Err(("Empty destination", true));
            }
            let ids = if path.is_empty() {
                &index.headings
            } else {
                let base = base.ok_or(("Save the document to check relative paths", true))?;
                let decoded = percent_encoding::percent_decode_str(path)
                    .decode_utf8()
                    .map_err(|_| ("Invalid path", true))?;
                if Path::new(decoded.as_ref())
                    .components()
                    .any(|p| matches!(p, std::path::Component::ParentDir))
                {
                    return Err(("Parent path not checked", true));
                }
                let file = match canonical_base.as_deref() {
                    Some(canonical) => resolve_link_path_in_canonical(canonical, path),
                    None => resolve_link_path(base, path),
                }
                .map_err(|error| {
                    if error == LINK_MISSING {
                        (
                            if image {
                                "Missing image"
                            } else {
                                "Missing file"
                            },
                            false,
                        )
                    } else {
                        ("Path unavailable or outside the document folder", true)
                    }
                })?;
                if anchor.is_empty() || image {
                    return Ok(());
                }
                if !file
                    .extension()
                    .and_then(|e| e.to_str())
                    .is_some_and(|ext| {
                        MARKDOWN_EXTENSIONS
                            .iter()
                            .any(|e| ext.eq_ignore_ascii_case(e))
                    })
                {
                    return Err(("Non-Markdown fragment not checked", true));
                }
                if !cache.contains_key(&file) {
                    let size = file
                        .metadata()
                        .map_err(|_| ("Cannot read linked document", true))?
                        .len();
                    if cache.len() >= 32 || size > remaining {
                        return Err(("Linked document limit reached", true));
                    }
                    remaining -= size;
                    let text = document::load_text_readonly(&file, remaining)
                        .map_err(|_| ("Cannot read linked document", true))?;
                    let headings = markdown::link_index::collect(&text, false)
                        .map_err(|_| ("Cannot parse linked document", true))?
                        .headings;
                    cache.insert(file.clone(), headings);
                }
                &cache[&file]
            };
            check_heading(ids, anchor)
        };
        if let Err((reason, uncertain)) = check() {
            report.findings.push(Finding {
                line,
                target,
                reason,
                uncertain,
            });
        }
    }
    Ok(report)
}

fn check_heading(ids: &HashSet<String>, fragment: &str) -> Result<(), (&'static str, bool)> {
    let key = percent_encoding::percent_decode_str(fragment)
        .decode_utf8()
        .map_err(|_| ("Invalid fragment", true))?;
    if key.is_empty()
        || ids.contains(key.as_ref())
        || key.strip_prefix("doc-").is_some_and(|id| ids.contains(id))
    {
        Ok(())
    } else {
        Err(("Heading not found", false))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn local_links_images_and_heading_fragments() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("two words.md"), "# First\n# First\n").unwrap();
        let source = "# Here\n[ok](#here) [bad](#gone)\n![pic](lost.png)\n\
            [other](two%20words.md#first-1) [dead](two%20words.md#missing)\n\
            [web](https://example.com) [net](//example.org/a) `[code](missing)`\n\
            [out](../outside.md)\n";
        let report = inspect(source, Some(dir.path())).unwrap();
        assert_eq!(report.checked, 6);
        assert_eq!(
            report.findings.iter().map(|f| f.line).collect::<Vec<_>>(),
            [2, 3, 4, 6]
        );
        assert_eq!(report.findings[1].reason, "Missing image");
        assert!(report.findings.last().unwrap().uncertain);
        assert!(!report.truncated);
    }
    #[test]
    fn unsaved_file_checks_internal_links_without_a_base() {
        let report = inspect("# Title\n[x](#title) [y](a.md)\n", None).unwrap();
        assert_eq!(report.findings.len(), 1);
        assert!(report.findings[0].uncertain);
    }
}
