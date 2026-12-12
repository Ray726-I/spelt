#[path = "../src/markdown.rs"]
#[allow(dead_code)]
mod markdown;
fn main() {
    let source = std::fs::read_to_string(std::env::args().nth(1).unwrap()).unwrap();
    let allow_remote = std::env::args().any(|arg| arg == "--allow-remote");
    let base = std::env::args()
        .skip_while(|arg| arg != "--base")
        .nth(1)
        .map(std::path::PathBuf::from);
    if let Some(language) = std::env::args()
        .skip_while(|arg| arg != "--highlight-code")
        .nth(1)
    {
        let html = markdown::highlight_code(&source, Some(&language));
        println!("{}", serde_json::json!({ "html": html }));
        return;
    }
    if std::env::args().any(|arg| arg == "--resolve-image") {
        let resolved =
            markdown::resolve_editor_image_detailed(&source, base.as_deref(), allow_remote);
        println!("{}", serde_json::to_string(&resolved).unwrap());
        return;
    }
    let namespaced = std::env::args().any(|arg| arg == "--companion");
    let rendered = if namespaced {
        markdown::render_companion(&source, base.as_deref(), allow_remote)
    } else {
        markdown::render_with_blocks_checked(
            &source,
            base.as_deref(),
            allow_remote,
            &markdown::DEFAULT_RENDER_LIMITS,
            false,
        )
        .map(|(html, _)| html)
    };
    let html = rendered.unwrap_or_else(|error| markdown::preview_limit_html(&error));
    let blocks = markdown::edit_blocks(&source);
    println!(
        "{}",
        serde_json::json!({ "html": html, "blocks": blocks, "namespacedIds": namespaced })
    );
}
