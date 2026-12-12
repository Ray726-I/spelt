use super::*;

pub struct Index {
    pub headings: HashSet<String>,
    pub links: Vec<(usize, String, bool)>,
}

pub fn collect(source: &str, include_links: bool) -> Result<Index, String> {
    let limits = &DEFAULT_RENDER_LIMITS;
    preflight(source, limits).map_err(|e| e.to_string())?;
    let arena = Arena::new();
    let root = admonitions::parse(&arena, source, &markdown_options());
    check_node_budget(root, limits).map_err(|e| e.to_string())?;
    let mut ids = comrak::Anchorizer::new();
    let mut headings = HashSet::new();
    let mut links = Vec::new();
    for node in root.descendants() {
        let data = node.data();
        match &data.value {
            NodeValue::Heading(_) => {
                headings.insert(ids.anchorize(&node.collect_text()));
            }
            NodeValue::Link(link) | NodeValue::Image(link) if include_links => {
                links.push((
                    data.sourcepos.start.line,
                    link.url.clone(),
                    matches!(data.value, NodeValue::Image(_)),
                ));
            }
            _ => {}
        }
    }
    Ok(Index { headings, links })
}
