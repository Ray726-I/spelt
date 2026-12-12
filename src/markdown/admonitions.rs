use super::{escape_html, Arena, AstNode, LineIndex, NodeValue, Options};
use comrak::nodes::{AlertType, LineColumn, NodeAlert};
use comrak::options::AlertStyleType;

fn type_and_title(info: &str) -> Option<(&str, &str)> {
    let end = info
        .find(|c: char| c.is_ascii_whitespace() || c == '[')
        .unwrap_or(info.len());
    let (kind, title) = info.split_at(end);
    if kind.is_empty()
        || !kind
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return None;
    }
    let title = title.trim();
    let title = title
        .strip_prefix('[')
        .and_then(|t| t.strip_suffix(']'))
        .or_else(|| title.strip_prefix('"').and_then(|t| t.strip_suffix('"')))
        .or_else(|| title.strip_prefix('\'').and_then(|t| t.strip_suffix('\'')))
        .unwrap_or(title);
    Some((kind, title))
}

fn alert_type(kind: &str) -> Option<AlertType> {
    Some(match kind.to_ascii_lowercase().as_str() {
        "note" | "info" | "abstract" | "summary" | "tldr" | "example" | "quote" | "cite" => {
            AlertType::Note
        }
        "tip" | "hint" | "success" | "check" | "done" => AlertType::Tip,
        "important" | "todo" | "question" | "help" | "faq" => AlertType::Important,
        "warning" | "attention" => AlertType::Warning,
        "caution" | "danger" | "error" | "bug" | "failure" | "fail" | "missing" => {
            AlertType::Caution
        }
        _ => return None,
    })
}

fn default_title(kind: &str) -> String {
    let mut title = kind.to_ascii_lowercase();
    title[0..1].make_ascii_uppercase();
    title
}

#[derive(Clone, Copy, Default)]
struct Origin {
    line: usize,
    after_column: usize,
    column_shift: isize,
    end_column: Option<usize>,
}

impl Origin {
    fn restore(self, position: &mut LineColumn) {
        position.line = self.line;
        if let Some(column) = self.end_column {
            position.column = column;
        } else if position.column > self.after_column {
            position.column = position
                .column
                .saturating_add_signed(self.column_shift)
                .max(self.after_column + 1);
        }
    }
}

struct Replacement {
    at: usize,
    bytes: usize,
    text: String,
}

#[derive(Default)]
struct LineEdit {
    replacement: Option<Replacement>,
    footer: String,
}

fn colon_marker(line: &str) -> Option<(usize, usize, &str)> {
    let unindented = line.trim_start_matches(' ');
    let indent = line.len() - unindented.len();
    let width = unindented.bytes().take_while(|b| *b == b':').count();
    (indent <= 3 && width >= 3).then(|| (indent, width, unindented[width..].trim()))
}

fn set_marker(edit: &mut LineEdit, at: usize, bytes: usize, width: usize) {
    edit.replacement = Some(Replacement {
        at,
        bytes,
        text: ":".repeat(width),
    });
}

fn fenced_blocks(
    lines: &[&str],
    protected: &[bool],
    edits: &mut [LineEdit],
    source_len: usize,
) -> bool {
    let mut stack: Vec<(usize, usize, usize, usize)> = Vec::new();
    let mut added_bytes = 0usize;
    let mut matched = false;
    for (index, line) in lines.iter().enumerate() {
        let Some((indent, width, info)) = colon_marker(line) else {
            continue;
        };
        if protected[index] {
            if info.is_empty() {
                if let Some(open) = stack.last_mut() {
                    open.3 = open.3.max(width + 1);
                }
            }
            continue;
        }
        if info.is_empty() {
            let Some(&(start, open_indent, original, needed)) = stack.last() else {
                continue;
            };
            if width < original {
                continue;
            }
            stack.pop();
            // Comrak can see a closing directive even through an inner code
            // fence. Use a longer marker than any literal colon run inside.
            let normalized = original.max(needed);
            added_bytes = added_bytes.saturating_add(
                normalized.saturating_sub(original) + normalized.saturating_sub(width),
            );
            if added_bytes > source_len {
                return false;
            }
            set_marker(&mut edits[start], open_indent, original, normalized);
            set_marker(&mut edits[index], indent, width, normalized);
            if let Some(parent) = stack.last_mut() {
                parent.3 = parent.3.max(normalized + 1);
            }
            matched = true;
        } else if type_and_title(info)
            .and_then(|(kind, _)| alert_type(kind))
            .is_some()
        {
            while stack.last().is_some_and(|open| width >= open.2) {
                stack.pop();
            }
            stack.push((index, indent, width, 0));
        }
    }
    matched
}

fn indented_blocks<'a>(
    root: &'a AstNode<'a>,
    lines: &[&str],
    protected: &mut [bool],
    edits: &mut [LineEdit],
) -> bool {
    let mut previous_end = 0;
    let mut matched = false;
    for node in root.children() {
        let data = node.data();
        let start = data.sourcepos.start.line.saturating_sub(1);
        if !matches!(data.value, NodeValue::Paragraph) || start < previous_end {
            continue;
        }
        let Some(header) = lines.get(start).and_then(|line| line.strip_prefix("!!! ")) else {
            continue;
        };
        if type_and_title(header.trim())
            .and_then(|(kind, _)| alert_type(kind))
            .is_none()
        {
            continue;
        }
        let mut end = start + 1;
        let mut last_content = end;
        let mut fence = 3;
        while let Some(line) = lines.get(end) {
            if line.trim().is_empty() {
                end += 1;
                continue;
            }
            let Some(body) = line.strip_prefix("    ") else {
                break;
            };
            fence = fence.max(body.trim_start().bytes().take_while(|b| *b == b':').count() + 1);
            end += 1;
            last_content = end;
        }
        if last_content == start + 1 {
            continue;
        }
        set_marker(&mut edits[start], 0, 3, fence);
        for (index, line) in lines.iter().enumerate().take(last_content).skip(start + 1) {
            if line.starts_with("    ") {
                edits[index].replacement = Some(Replacement {
                    at: 0,
                    bytes: 4,
                    text: String::new(),
                });
            }
        }
        edits[last_content - 1].footer = ":".repeat(fence);
        protected[start..last_content].fill(true);
        previous_end = last_content;
        matched = true;
    }
    matched
}

// Parse the original first to identify code, HTML and front matter. Only
// complete, recognized admonitions opt into Comrak's directive parser.
// Restore source positions after any fence changes or MkDocs de-indentation.
pub(super) fn parse<'a>(arena: &'a Arena<'a>, source: &str, options: &Options) -> &'a AstNode<'a> {
    let root = comrak::parse_document(arena, source, options);
    if !source.contains(":::") && !source.contains("!!! ") {
        return root;
    }
    let lines: Vec<_> = source.split_inclusive('\n').collect();
    let mut protected = vec![false; lines.len()];
    for node in root.descendants() {
        let data = node.data();
        if matches!(
            data.value,
            NodeValue::CodeBlock(_) | NodeValue::HtmlBlock(_) | NodeValue::FrontMatter(_)
        ) {
            let start = data.sourcepos.start.line.saturating_sub(1).min(lines.len());
            let end = data.sourcepos.end.line.clamp(start, lines.len());
            protected[start..end].fill(true);
        }
    }
    let mut edits: Vec<_> = (0..lines.len()).map(|_| LineEdit::default()).collect();
    let indented = indented_blocks(root, &lines, &mut protected, &mut edits);
    let fenced = fenced_blocks(&lines, &protected, &mut edits, source.len());
    if !indented && !fenced {
        return root;
    }
    let mut projected = String::with_capacity(source.len());
    let mut origins = vec![Origin::default()];
    for (index, line) in lines.iter().enumerate() {
        let mut origin = Origin {
            line: index + 1,
            ..Origin::default()
        };
        if let Some(replacement) = &edits[index].replacement {
            projected.push_str(&line[..replacement.at]);
            projected.push_str(&replacement.text);
            projected.push_str(&line[replacement.at + replacement.bytes..]);
            origin.after_column = replacement.at;
            origin.column_shift = replacement.bytes as isize - replacement.text.len() as isize;
        } else if let Some((indent, _, _)) = colon_marker(line).filter(|_| !protected[index]) {
            // Don't let an unmatched or unrelated colon run start a container.
            projected.push_str(&line[..indent]);
            projected.push('\\');
            projected.push_str(&line[indent..]);
            origin.after_column = indent;
            origin.column_shift = -1;
        } else {
            projected.push_str(line);
        }
        origins.push(origin);
        if !edits[index].footer.is_empty() {
            if !projected.ends_with('\n') {
                projected.push('\n');
            }
            projected.push_str(&edits[index].footer);
            projected.push('\n');
            origins.push(Origin {
                line: index + 1,
                end_column: Some(line.trim_end_matches(['\r', '\n']).len()),
                ..Origin::default()
            });
        }
    }

    let mut options = options.clone();
    options.extension.block_directive = true;
    let root = comrak::parse_document(arena, &projected, &options);
    let restore = |position: &mut LineColumn| {
        if let Some(origin) = origins.get(position.line) {
            origin.restore(position);
        }
    };
    for node in root.descendants() {
        let mut data = node.data_mut();
        restore(&mut data.sourcepos.start);
        restore(&mut data.sourcepos.end);
        if let NodeValue::TaskItem(item) = &mut data.value {
            restore(&mut item.symbol_sourcepos.start);
            restore(&mut item.symbol_sourcepos.end);
        }
    }
    root
}

pub(super) fn render<'a>(arena: &'a Arena<'a>, root: &'a AstNode<'a>, source: &str) {
    if !source.contains(":::") && !source.contains("!!! ") && !source.contains("[!") {
        return;
    }
    let lines = LineIndex::new(source);
    // Walk postorder so nested quotes become callouts before their parent.
    for edge in root.traverse() {
        let comrak::arena_tree::NodeEdge::End(node) = edge else {
            continue;
        };
        let data = node.data();
        match &data.value {
            NodeValue::BlockDirective(directive) => {
                let Some((kind, title)) = type_and_title(&directive.info) else {
                    continue;
                };
                let Some(alert) = alert_type(kind) else {
                    continue;
                };
                let title = if title.is_empty() {
                    default_title(kind)
                } else {
                    title.to_owned()
                };
                drop(data);
                set_alert(node, alert, title);
            }
            // Comrak parses the five GitHub names before ordinary quotes
            // and trims their titles. Check the source for adjacency so a
            // title like "[!TIP] - Literal dash" stays an ordinary alert.
            NodeValue::Alert(alert) => {
                let Some(title) = alert.title.as_deref() else {
                    continue;
                };
                if !title.starts_with(['+', '-']) {
                    continue;
                }
                let Some(start) = lines.offset(source, data.sourcepos.start) else {
                    continue;
                };
                let header = source[start..].lines().next().unwrap_or_default();
                let Some((_, rest)) = header.split_once(']') else {
                    continue;
                };
                if !rest.starts_with(['+', '-']) {
                    continue;
                }
                let kind = alert.alert_type;
                let title = title[1..].trim();
                let title = if title.is_empty() {
                    kind.default_title()
                } else {
                    title
                }
                .to_owned();
                drop(data);
                set_disclosure(arena, node, kind, &title, rest.starts_with('+'));
            }
            NodeValue::BlockQuote => {
                drop(data);
                render_quote(arena, node, source, &lines);
            }
            _ => {}
        }
    }
}

fn set_alert(node: &AstNode<'_>, alert_type: AlertType, title: String) {
    node.data_mut().value = NodeValue::Alert(Box::new(NodeAlert {
        alert_type,
        title: Some(title),
        multiline: false,
        fence_length: 0,
        fence_offset: 0,
    }));
}

fn render_quote<'a>(arena: &'a Arena<'a>, node: &'a AstNode<'a>, source: &str, lines: &LineIndex) {
    let Some(paragraph) = node.first_child() else {
        return;
    };
    if !matches!(paragraph.data().value, NodeValue::Paragraph) {
        return;
    }
    let Some(offset) = lines.offset(source, paragraph.data().sourcepos.start) else {
        return;
    };
    let Some(header) = source[offset..]
        .lines()
        .next()
        .and_then(|line| line.strip_prefix("[!"))
    else {
        return;
    };
    let Some((kind, rest)) = header.split_once(']') else {
        return;
    };
    if kind.is_empty()
        || !kind
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return;
    }
    let folded = rest.starts_with(['+', '-']);
    let title = if folded { &rest[1..] } else { rest }.trim();
    let title = if title.is_empty() {
        default_title(kind)
    } else {
        title.to_owned()
    };
    let alert = alert_type(kind).unwrap_or(AlertType::Note);
    while let Some(child) = paragraph.first_child() {
        let line_end = matches!(
            child.data().value,
            NodeValue::SoftBreak | NodeValue::LineBreak
        );
        child.detach();
        if line_end {
            break;
        }
    }
    if paragraph.first_child().is_none() {
        paragraph.detach();
    }
    if !folded {
        set_alert(node, alert, title);
        return;
    }

    set_disclosure(arena, node, alert, &title, rest.starts_with('+'));
}

fn set_disclosure<'a>(
    arena: &'a Arena<'a>,
    node: &'a AstNode<'a>,
    alert: AlertType,
    title: &str,
    expanded: bool,
) {
    let position = node.data().sourcepos;
    let class = alert.css_class(AlertStyleType::Specific);
    let open = if expanded { " open" } else { "" };
    let header = format!(
        "<details class=\"markdown-alert {class}\" data-sourcepos=\"{position}\"{open}><summary class=\"markdown-alert-title\">{}</summary>\n",
        escape_html(title),
    );
    node.data_mut().value = NodeValue::Document;
    node.prepend(arena.alloc(NodeValue::Raw(header).into()));
    node.append(arena.alloc(NodeValue::Raw("</details>\n".into()).into()));
}
