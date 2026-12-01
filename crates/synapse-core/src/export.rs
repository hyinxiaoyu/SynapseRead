//! Markdown export for a study notebook (#187).
//!
//! Core renders the notebook's card hierarchy and writes the `.md` file (plus
//! any referenced rectangle-capture PNGs in a sibling `<stem>.assets/` folder)
//! strictly to the path chosen in the native save panel (ADR 0001).
//!
//! ## Commit order and failure recovery
//!
//! Standard filesystems do not provide multi-file atomic transactions across a
//! `.md` file and a sibling `.assets/` directory. To protect existing user data
//! when overwriting an earlier export, we use a staged commit sequence:
//! 1. Stage all referenced capture PNGs into a unique sibling directory
//!    (`.synapse-export-assets-<uuid>`).
//! 2. Stage the Markdown document into a unique, exclusively created temp file
//!    (`.synapse-export-md-<uuid>.tmp`, opened with `create_new(true)`).
//! 3. If any staging step fails, only this operation's unique staging artifacts
//!    are removed; any pre-existing `.md` and `<stem>.assets/` are untouched.
//! 4. Publish assets first (moving any pre-existing `<stem>.assets/` aside to a
//!    unique backup directory), then atomically rename the staged Markdown file
//!    into place.
//! 5. If publishing the Markdown file fails, roll back `<stem>.assets/` from
//!    its backup (or remove the newly published directory if none existed).
//! 6. Once the Markdown file is published, remove the backup directory.

use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;
use std::fs::{self, OpenOptions};
use std::io::{self, Write as _};
use std::path::{Path, PathBuf};

use uuid::Uuid;

use crate::CoreResult;
use crate::db::Database;
use crate::domain::{
    Annotation, Document, MarkdownExportResult, MindMapEdge, MindMapNode, NoteCard, NotebookGraph,
};

const MAX_TEMP_CREATE_ATTEMPTS: usize = 32;

/// A capture PNG referenced by an exported Markdown document.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExportedCapture {
    pub annotation_id: String,
    pub source_relative_path: String,
    pub export_file_name: String,
}

/// Output of rendering a notebook to Markdown before writing to disk.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RenderedNotebookMarkdown {
    pub markdown: String,
    pub card_count: usize,
    pub excerpt_count: usize,
    pub captures: Vec<ExportedCapture>,
}

/// Builds a safe default `.md` filename from a notebook title for the native save panel.
pub fn sanitize_export_filename(title: &str) -> String {
    let cleaned: String = title
        .trim()
        .chars()
        .map(|ch| match ch {
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '-',
            c if c.is_control() => ' ',
            c => c,
        })
        .collect();
    let collapsed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    let stem = collapsed.trim_matches(['.', '-', ' ']);
    if stem.is_empty() {
        "notebook.md".to_owned()
    } else {
        format!("{stem}.md")
    }
}

/// Percent-encodes a single relative URI path segment per RFC 3986 unreserved rules
/// so spaces, `#`, `?`, `%`, parentheses, brackets, and non-ASCII UTF-8 bytes are
/// valid Markdown link destinations while the filesystem path stays unencoded.
pub fn encode_uri_path_segment(segment: &str) -> String {
    let mut encoded = String::with_capacity(segment.len());
    for byte in segment.as_bytes() {
        let unreserved = byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~');
        if unreserved {
            encoded.push(char::from(*byte));
        } else {
            let _ = write!(&mut encoded, "%{byte:02X}");
        }
    }
    encoded
}

fn format_relative_markdown_uri(dir_name: &str, file_name: &str) -> String {
    format!(
        "{}/{}",
        encode_uri_path_segment(dir_name),
        encode_uri_path_segment(file_name)
    )
}

/// Preserves raw user Markdown content (including leading indentation for code
/// blocks/lists and trailing two-space hard line breaks), normalizing only
/// CRLF line endings and trailing line breaks so block spacing stays clean.
fn preserve_markdown_block(raw: &str) -> Option<String> {
    if raw.trim().is_empty() {
        return None;
    }
    let normalized = raw.replace("\r\n", "\n");
    Some(normalized.trim_end_matches('\n').to_owned())
}

fn document_display_name(doc: &Document) -> &str {
    doc.display_title
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| doc.title.trim())
}

fn format_citation(
    annotation: &Annotation,
    docs_by_id: &HashMap<&str, &Document>,
) -> Option<String> {
    let title = docs_by_id
        .get(annotation.document_id.as_str())
        .map(|doc| document_display_name(doc))
        .unwrap_or("");
    let location = annotation
        .location_label
        .as_deref()
        .map(str::trim)
        .unwrap_or("");
    match (!title.is_empty(), !location.is_empty()) {
        (true, true) => Some(format!("— {title}, {location}")),
        (true, false) => Some(format!("— {title}")),
        (false, true) => Some(format!("— {location}")),
        (false, false) => None,
    }
}

fn format_blockquote(text: &str, citation: Option<&str>) -> String {
    let mut lines: Vec<String> = text
        .trim()
        .lines()
        .map(|line| {
            let trimmed_end = line.trim_end();
            if trimmed_end.is_empty() {
                ">".to_owned()
            } else {
                format!("> {trimmed_end}")
            }
        })
        .collect();
    if let Some(cite) = citation {
        lines.push(">".to_owned());
        lines.push(format!("> {cite}"));
    }
    lines.join("\n")
}

fn format_tags(tags: &[String]) -> Option<String> {
    let formatted: Vec<String> = tags
        .iter()
        .map(|tag| tag.trim())
        .filter(|tag| !tag.is_empty())
        .map(|tag| {
            if tag.starts_with('#') {
                tag.to_owned()
            } else {
                format!("#{tag}")
            }
        })
        .collect();
    if formatted.is_empty() {
        None
    } else {
        Some(format!("Tags: {}", formatted.join(", ")))
    }
}

fn compare_nodes(
    a: &MindMapNode,
    b: &MindMapNode,
    cards_by_id: &HashMap<&str, &NoteCard>,
) -> std::cmp::Ordering {
    a.pos_y
        .total_cmp(&b.pos_y)
        .then_with(|| a.pos_x.total_cmp(&b.pos_x))
        .then_with(|| {
            let a_created = cards_by_id
                .get(a.card_id.as_str())
                .map(|card| card.created_at.as_str())
                .unwrap_or("");
            let b_created = cards_by_id
                .get(b.card_id.as_str())
                .map(|card| card.created_at.as_str())
                .unwrap_or("");
            a_created.cmp(b_created)
        })
        .then_with(|| a.id.cmp(&b.id))
}

/// Renders a notebook's card hierarchy into Markdown.
///
/// - When `asset_dir_name` is `None` (clipboard / no filesystem assets), image
///   excerpts render as the intentional placeholder `> *[Image excerpt]*`.
/// - When `asset_dir_name` is `Some(dir)`:
///   - If `capture_available(relative_path)` is `true`, the image is linked with
///     a percent-encoded relative URI `![Captured excerpt](<encoded_dir>/<encoded_file>)`
///     and collected in `RenderedNotebookMarkdown::captures`.
///   - If `capture_available(relative_path)` is `false` (source PNG missing on
///     disk), it renders as `> *[Image excerpt missing]*` so no broken image link
///     is emitted.
pub fn render_notebook_markdown<F>(
    graph: &NotebookGraph,
    documents: &[Document],
    asset_dir_name: Option<&str>,
    capture_available: F,
) -> RenderedNotebookMarkdown
where
    F: FnMut(&str) -> bool,
{
    let docs_by_id: HashMap<&str, &Document> =
        documents.iter().map(|doc| (doc.id.as_str(), doc)).collect();
    let annotations_by_id: HashMap<&str, &Annotation> = graph
        .annotations
        .iter()
        .map(|ann| (ann.id.as_str(), ann))
        .collect();
    let cards_by_id: HashMap<&str, &NoteCard> = graph
        .cards
        .iter()
        .map(|card| (card.id.as_str(), card))
        .collect();
    let nodes_by_id: HashMap<&str, &MindMapNode> = graph
        .nodes
        .iter()
        .map(|node| (node.id.as_str(), node))
        .collect();

    let mut children_by_parent: HashMap<&str, Vec<&MindMapNode>> = HashMap::new();
    let mut roots: Vec<&MindMapNode> = Vec::new();
    for node in &graph.nodes {
        match node.parent_node_id.as_deref() {
            Some(parent_id) if parent_id != node.id && nodes_by_id.contains_key(parent_id) => {
                children_by_parent.entry(parent_id).or_default().push(node);
            }
            _ => roots.push(node),
        }
    }
    roots.sort_by(|a, b| compare_nodes(a, b, &cards_by_id));
    for children in children_by_parent.values_mut() {
        children.sort_by(|a, b| compare_nodes(a, b, &cards_by_id));
    }

    let mut outgoing_edges: HashMap<&str, Vec<&MindMapEdge>> = HashMap::new();
    for edge in &graph.edges {
        // Nesting edges are already represented by heading hierarchy.
        let is_nesting = nodes_by_id
            .get(edge.target_node_id.as_str())
            .and_then(|target| target.parent_node_id.as_deref())
            == Some(edge.source_node_id.as_str());
        if !is_nesting {
            outgoing_edges
                .entry(edge.source_node_id.as_str())
                .or_default()
                .push(edge);
        }
    }

    let notebook_title = graph.notebook.title.trim();
    let heading_title = if notebook_title.is_empty() {
        "Notebook"
    } else {
        notebook_title
    };
    let sections = vec![format!("# {heading_title}")];

    struct RenderCtx<'a, F> {
        docs_by_id: HashMap<&'a str, &'a Document>,
        annotations_by_id: HashMap<&'a str, &'a Annotation>,
        cards_by_id: HashMap<&'a str, &'a NoteCard>,
        nodes_by_id: HashMap<&'a str, &'a MindMapNode>,
        children_by_parent: HashMap<&'a str, Vec<&'a MindMapNode>>,
        outgoing_edges: HashMap<&'a str, Vec<&'a MindMapEdge>>,
        asset_dir_name: Option<&'a str>,
        capture_available: F,
        sections: Vec<String>,
        visited_nodes: HashSet<&'a str>,
        visited_cards: HashSet<&'a str>,
        card_count: usize,
        excerpt_count: usize,
        captures: Vec<ExportedCapture>,
        seen_captures: HashSet<String>,
    }

    impl<'a, F: FnMut(&str) -> bool> RenderCtx<'a, F> {
        fn render_card(&mut self, card: &'a NoteCard, node_id: Option<&'a str>, depth: usize) {
            self.card_count += 1;
            let level = (depth + 2).min(6);
            let hashes = "#".repeat(level);
            let title = card.title.trim();
            let display_title = if title.is_empty() {
                "Untitled Card"
            } else {
                title
            };

            let mut blocks: Vec<String> = vec![format!("{hashes} {display_title}")];

            if let Some(tags_line) = format_tags(&card.tags) {
                blocks.push(tags_line);
            }

            if let Some(notes) = preserve_markdown_block(&card.markdown_notes) {
                blocks.push(notes);
            }

            for annotation_id in &card.annotation_ids {
                let Some(annotation) = self.annotations_by_id.get(annotation_id.as_str()) else {
                    continue;
                };
                self.excerpt_count += 1;
                let citation = format_citation(annotation, &self.docs_by_id);

                if let Some(rel_path) = annotation.excerpt_image_path.as_deref() {
                    if let Some(dir_name) = self.asset_dir_name {
                        if (self.capture_available)(rel_path) {
                            let file_name = format!("{}.png", annotation.id);
                            if self.seen_captures.insert(annotation.id.clone()) {
                                self.captures.push(ExportedCapture {
                                    annotation_id: annotation.id.clone(),
                                    source_relative_path: rel_path.to_owned(),
                                    export_file_name: file_name.clone(),
                                });
                            }
                            let destination = format_relative_markdown_uri(dir_name, &file_name);
                            blocks.push(format!("![Captured excerpt]({destination})"));
                            if let Some(cite) = citation {
                                blocks.push(cite);
                            }
                        } else {
                            blocks.push(format_blockquote(
                                "*[Image excerpt missing]*",
                                citation.as_deref(),
                            ));
                        }
                    } else {
                        blocks.push(format_blockquote("*[Image excerpt]*", citation.as_deref()));
                    }
                } else if let Some(text) = annotation
                    .excerpt_text
                    .as_deref()
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                {
                    blocks.push(format_blockquote(text, citation.as_deref()));
                }

                if let Some(note) = annotation.note.as_deref().and_then(preserve_markdown_block) {
                    blocks.push(note);
                }
            }

            if let Some(nid) = node_id
                && let Some(edges) = self.outgoing_edges.get(nid)
            {
                let mut links: Vec<(String, Option<String>, &str)> = edges
                    .iter()
                    .filter_map(|edge| {
                        let target_node = self.nodes_by_id.get(edge.target_node_id.as_str())?;
                        let target_card = self.cards_by_id.get(target_node.card_id.as_str())?;
                        let target_title = target_card.title.trim();
                        let display = if target_title.is_empty() {
                            "Untitled Card"
                        } else {
                            target_title
                        };
                        let label = edge
                            .label
                            .as_deref()
                            .map(str::trim)
                            .filter(|value| !value.is_empty())
                            .map(str::to_owned);
                        Some((display.to_owned(), label, edge.id.as_str()))
                    })
                    .collect();
                links.sort_by(|a, b| {
                    a.0.cmp(&b.0)
                        .then_with(|| a.1.cmp(&b.1))
                        .then_with(|| a.2.cmp(b.2))
                });
                if !links.is_empty() {
                    let list = links
                        .into_iter()
                        .map(|(target_title, label, _)| match label {
                            Some(label) => format!("- {label} → {target_title}"),
                            None => format!("- → {target_title}"),
                        })
                        .collect::<Vec<_>>()
                        .join("\n");
                    blocks.push(format!("Links:\n\n{list}"));
                }
            }

            self.sections.push(blocks.join("\n\n"));
        }

        fn visit_node(&mut self, node: &'a MindMapNode, depth: usize) {
            if !self.visited_nodes.insert(node.id.as_str()) {
                return;
            }
            if let Some(card) = self.cards_by_id.get(node.card_id.as_str()).copied() {
                self.visited_cards.insert(card.id.as_str());
                self.render_card(card, Some(node.id.as_str()), depth);
            }
            if let Some(children) = self.children_by_parent.get(node.id.as_str()).cloned() {
                for child in children {
                    self.visit_node(child, depth + 1);
                }
            }
        }
    }

    let mut ctx = RenderCtx {
        docs_by_id,
        annotations_by_id,
        cards_by_id,
        nodes_by_id,
        children_by_parent,
        outgoing_edges,
        asset_dir_name,
        capture_available,
        sections,
        visited_nodes: HashSet::new(),
        visited_cards: HashSet::new(),
        card_count: 0,
        excerpt_count: 0,
        captures: Vec::new(),
        seen_captures: HashSet::new(),
    };

    for root in roots {
        ctx.visit_node(root, 0);
    }

    // Visit any cyclic nodes that had no root ancestor.
    let mut remaining_nodes: Vec<&MindMapNode> = graph
        .nodes
        .iter()
        .filter(|node| !ctx.visited_nodes.contains(node.id.as_str()))
        .collect();
    remaining_nodes.sort_by(|a, b| compare_nodes(a, b, &ctx.cards_by_id));
    for node in remaining_nodes {
        ctx.visit_node(node, 0);
    }

    // Append any orphan cards not attached to a MindMap node.
    let mut orphan_cards: Vec<&NoteCard> = graph
        .cards
        .iter()
        .filter(|card| !ctx.visited_cards.contains(card.id.as_str()))
        .collect();
    orphan_cards.sort_by(|a, b| {
        a.created_at
            .cmp(&b.created_at)
            .then_with(|| a.id.cmp(&b.id))
    });
    for card in orphan_cards {
        ctx.render_card(card, None, 0);
    }

    let mut markdown = ctx.sections.join("\n\n");
    markdown.push('\n');

    RenderedNotebookMarkdown {
        markdown,
        card_count: ctx.card_count,
        excerpt_count: ctx.excerpt_count,
        captures: ctx.captures,
    }
}

fn asset_dir_name_for(destination: &Path) -> String {
    let stem = destination
        .file_stem()
        .and_then(|value| value.to_str())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("notebook");
    format!("{stem}.assets")
}

/// Removes only its own uniquely named temporary file on drop unless disarmed.
struct TempFileGuard {
    path: Option<PathBuf>,
}

impl TempFileGuard {
    fn new(path: PathBuf) -> Self {
        Self { path: Some(path) }
    }

    fn path(&self) -> &Path {
        self.path.as_deref().unwrap_or_else(|| Path::new(""))
    }

    fn disarm(&mut self) {
        self.path = None;
    }
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        if let Some(path) = self.path.take() {
            let _ = fs::remove_file(path);
        }
    }
}

/// Removes only its own uniquely named temporary directory on drop unless disarmed.
struct TempDirGuard {
    path: Option<PathBuf>,
}

impl TempDirGuard {
    fn new(path: PathBuf) -> Self {
        Self { path: Some(path) }
    }

    fn path(&self) -> &Path {
        self.path.as_deref().unwrap_or_else(|| Path::new(""))
    }

    fn disarm(&mut self) {
        self.path = None;
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        if let Some(path) = self.path.take() {
            let _ = fs::remove_dir_all(path);
        }
    }
}

fn create_unique_temp_file(parent: &Path, prefix: &str) -> io::Result<(TempFileGuard, fs::File)> {
    for _ in 0..MAX_TEMP_CREATE_ATTEMPTS {
        let candidate = parent.join(format!(".{prefix}-{}.tmp", Uuid::new_v4().simple()));
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&candidate)
        {
            Ok(file) => return Ok((TempFileGuard::new(candidate), file)),
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(err),
        }
    }
    Err(io::Error::new(
        io::ErrorKind::AlreadyExists,
        "could not allocate a unique temporary export file",
    ))
}

fn create_unique_temp_dir(parent: &Path, prefix: &str) -> io::Result<TempDirGuard> {
    for _ in 0..MAX_TEMP_CREATE_ATTEMPTS {
        let candidate = parent.join(format!(".{prefix}-{}", Uuid::new_v4().simple()));
        match fs::create_dir(&candidate) {
            Ok(()) => return Ok(TempDirGuard::new(candidate)),
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(err),
        }
    }
    Err(io::Error::new(
        io::ErrorKind::AlreadyExists,
        "could not allocate a unique temporary export directory",
    ))
}

fn allocate_unique_backup_dir_path(parent: &Path, prefix: &str) -> io::Result<PathBuf> {
    for _ in 0..MAX_TEMP_CREATE_ATTEMPTS {
        let candidate = parent.join(format!(".{prefix}-{}", Uuid::new_v4().simple()));
        if !candidate.exists() {
            return Ok(candidate);
        }
    }
    Err(io::Error::new(
        io::ErrorKind::AlreadyExists,
        "could not allocate a unique backup directory path",
    ))
}

impl Database {
    /// Exports a notebook as one Markdown file at `destination`, staging any
    /// referenced rectangle-capture PNGs into a unique sibling directory before
    /// publishing `<stem>.assets/` and then atomically renaming the staged
    /// Markdown file into `destination`.
    pub fn export_notebook_markdown(
        &self,
        notebook_id: &str,
        destination: &Path,
    ) -> CoreResult<MarkdownExportResult> {
        self.export_notebook_markdown_with_copier(notebook_id, destination, |src, dst| {
            fs::copy(src, dst).map(|_| ())
        })
    }

    pub(crate) fn export_notebook_markdown_with_copier<F>(
        &self,
        notebook_id: &str,
        destination: &Path,
        mut copy_capture: F,
    ) -> CoreResult<MarkdownExportResult>
    where
        F: FnMut(&Path, &Path) -> io::Result<()>,
    {
        let graph = self.load_notebook_graph(notebook_id)?;
        let documents = self.list_documents()?;
        let asset_dir_name = asset_dir_name_for(destination);

        let rendered =
            render_notebook_markdown(&graph, &documents, Some(&asset_dir_name), |relative_path| {
                self.captures
                    .as_ref()
                    .is_some_and(|store| store.resolve(relative_path).is_file())
            });

        let parent = destination
            .parent()
            .filter(|dir| !dir.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."));
        fs::create_dir_all(parent)?;

        // 1. Stage all capture PNGs into a unique sibling directory before touching
        //    any pre-existing destination `.md` or `<stem>.assets/` directory.
        let mut capture_count = 0usize;
        let mut staged_assets_guard: Option<TempDirGuard> = None;
        if !rendered.captures.is_empty()
            && let Some(store) = self.captures.as_ref()
        {
            let guard = create_unique_temp_dir(parent, "synapse-export-assets")?;
            for capture in &rendered.captures {
                let source = store.resolve(&capture.source_relative_path);
                let target = guard.path().join(&capture.export_file_name);
                copy_capture(&source, &target)?;
                capture_count += 1;
            }
            staged_assets_guard = Some(guard);
        }

        // 2. Stage the Markdown document into a unique, exclusively created temp file.
        let (mut staged_md_guard, mut staged_md_file) =
            create_unique_temp_file(parent, "synapse-export-md")?;
        staged_md_file.write_all(rendered.markdown.as_bytes())?;
        staged_md_file.flush()?;
        drop(staged_md_file);

        // 3. Publish staged assets before publishing the final Markdown file,
        //    backing up any existing `<stem>.assets/` so overwrite failures restore it.
        let final_assets_dir = parent.join(&asset_dir_name);
        let mut backup_assets_dir: Option<PathBuf> = None;
        let mut published_new_assets = false;

        if let Some(mut assets_guard) = staged_assets_guard {
            if final_assets_dir.exists() {
                let backup = allocate_unique_backup_dir_path(parent, "synapse-export-backup")?;
                fs::rename(&final_assets_dir, &backup)?;
                backup_assets_dir = Some(backup);
            }
            if let Err(err) = fs::rename(assets_guard.path(), &final_assets_dir) {
                if let Some(backup) = backup_assets_dir.take() {
                    let _ = fs::rename(backup, &final_assets_dir);
                }
                return Err(err.into());
            }
            assets_guard.disarm();
            published_new_assets = true;
        }

        // 4. Publish the final Markdown file. If this fails, roll back `<stem>.assets/`.
        if let Err(err) = fs::rename(staged_md_guard.path(), destination) {
            if published_new_assets {
                let _ = fs::remove_dir_all(&final_assets_dir);
                if let Some(backup) = backup_assets_dir.take() {
                    let _ = fs::rename(backup, &final_assets_dir);
                }
            }
            return Err(err.into());
        }
        staged_md_guard.disarm();

        // 5. Best-effort cleanup of any replaced `<stem>.assets/` backup after publish.
        if let Some(backup) = backup_assets_dir {
            let _ = fs::remove_dir_all(backup);
        }

        Ok(MarkdownExportResult {
            card_count: rendered.card_count,
            excerpt_count: rendered.excerpt_count,
            capture_count,
        })
    }
}

#[cfg(test)]
mod tests {
    use base64::Engine;
    use base64::engine::general_purpose::STANDARD;
    use serde::Deserialize;

    use super::*;
    use crate::domain::{
        AnchorLocation, AnnotationStyle, CardOrigin, CardPatch, CreateCardInput,
        CreateExcerptInput, DocumentFormat, NormalizedRect, StudyNotebook, Viewport,
    };

    const TINY_PNG: &[u8] = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR";
    const SECOND_PNG: &[u8] = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIDAT";

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct ParityFixture {
        asset_dir_name: String,
        available_capture_paths: Vec<String>,
        documents: Vec<Document>,
        graph: NotebookGraph,
        expected_clipboard_markdown: String,
        expected_file_markdown: String,
    }

    #[test]
    fn shared_contract_fixture_matches_rust_renderer() {
        let fixture: ParityFixture = serde_json::from_str(include_str!(
            "../../../fixtures/contract/markdown-export.json"
        ))
        .unwrap();

        let clipboard =
            render_notebook_markdown(&fixture.graph, &fixture.documents, None, |_| true);
        assert_eq!(clipboard.markdown, fixture.expected_clipboard_markdown);
        assert!(clipboard.captures.is_empty());

        let available: HashSet<&str> = fixture
            .available_capture_paths
            .iter()
            .map(String::as_str)
            .collect();
        let file = render_notebook_markdown(
            &fixture.graph,
            &fixture.documents,
            Some(&fixture.asset_dir_name),
            |path| available.contains(path),
        );
        assert_eq!(file.markdown, fixture.expected_file_markdown);
        assert_eq!(file.captures.len(), 1);
        assert_eq!(file.captures[0].annotation_id, "ann-img-present");
    }

    #[test]
    fn golden_notebook_markdown_export() {
        let graph = NotebookGraph {
            notebook: StudyNotebook {
                id: "nb-1".to_owned(),
                title: "Literature Review".to_owned(),
                viewport: Some(Viewport {
                    x: 0.0,
                    y: 0.0,
                    zoom: 1.0,
                }),
                created_at: "2026-01-01T00:00:00Z".to_owned(),
            },
            annotations: vec![
                Annotation {
                    id: "ann-1".to_owned(),
                    document_id: "doc-1".to_owned(),
                    notebook_id: "nb-1".to_owned(),
                    anchor: AnchorLocation::Pdf {
                        page_index: 11,
                        rects: vec![],
                        page_spans: None,
                    },
                    excerpt_text: Some(
                        "Good tools disappear into the work.\nThey keep context intact.".to_owned(),
                    ),
                    excerpt_image_path: None,
                    note: None,
                    color: "#fde047".to_owned(),
                    style: AnnotationStyle::Highlight,
                    location_label: Some("Chapter 2 · Page 12".to_owned()),
                    source_file_hash: None,
                    created_at: "2026-01-01T01:00:00Z".to_owned(),
                },
                Annotation {
                    id: "ann-2".to_owned(),
                    document_id: "doc-2".to_owned(),
                    notebook_id: "nb-1".to_owned(),
                    anchor: AnchorLocation::Epub {
                        cfi_range: "epubcfi(/6/4!/4/2)".to_owned(),
                        chapter_href: "ch3.xhtml".to_owned(),
                    },
                    excerpt_text: Some("Local-first software lets you keep your data.".to_owned()),
                    excerpt_image_path: None,
                    note: Some("Key principle for export design.".to_owned()),
                    color: "#93c5fd".to_owned(),
                    style: AnnotationStyle::Highlight,
                    location_label: Some("Chapter 3".to_owned()),
                    source_file_hash: None,
                    created_at: "2026-01-01T02:00:00Z".to_owned(),
                },
                Annotation {
                    id: "ann-3".to_owned(),
                    document_id: "doc-1".to_owned(),
                    notebook_id: "nb-1".to_owned(),
                    anchor: AnchorLocation::Pdf {
                        page_index: 14,
                        rects: vec![],
                        page_spans: None,
                    },
                    excerpt_text: None,
                    excerpt_image_path: Some("captures/ann-3.png".to_owned()),
                    note: None,
                    color: "#fde047".to_owned(),
                    style: AnnotationStyle::Highlight,
                    location_label: Some("Page 15".to_owned()),
                    source_file_hash: None,
                    created_at: "2026-01-01T03:00:00Z".to_owned(),
                },
            ],
            cards: vec![
                NoteCard {
                    id: "card-root".to_owned(),
                    notebook_id: "nb-1".to_owned(),
                    title: "Core Thesis".to_owned(),
                    markdown_notes:
                        "Synthesis needs **durable** references.\n\n- Keep citations\n- Keep hierarchy"
                            .to_owned(),
                    tags: vec!["synthesis".to_owned(), "#local-first".to_owned()],
                    annotation_ids: vec!["ann-1".to_owned()],
                    origin: CardOrigin::Excerpt,
                    created_at: "2026-01-01T01:00:00Z".to_owned(),
                },
                NoteCard {
                    id: "card-child".to_owned(),
                    notebook_id: "nb-1".to_owned(),
                    title: "Ownership & Portability".to_owned(),
                    markdown_notes: String::new(),
                    tags: vec!["portability".to_owned()],
                    annotation_ids: vec!["ann-2".to_owned(), "ann-3".to_owned()],
                    origin: CardOrigin::Excerpt,
                    created_at: "2026-01-01T02:00:00Z".to_owned(),
                },
                NoteCard {
                    id: "card-second".to_owned(),
                    notebook_id: "nb-1".to_owned(),
                    title: "Open Questions".to_owned(),
                    markdown_notes: "How should cross-links render?".to_owned(),
                    tags: vec![],
                    annotation_ids: vec![],
                    origin: CardOrigin::Own,
                    created_at: "2026-01-01T03:00:00Z".to_owned(),
                },
            ],
            nodes: vec![
                MindMapNode {
                    id: "node-root".to_owned(),
                    notebook_id: "nb-1".to_owned(),
                    card_id: "card-root".to_owned(),
                    parent_node_id: None,
                    pos_x: 0.0,
                    pos_y: 0.0,
                    is_collapsed: false,
                    style: None,
                },
                MindMapNode {
                    id: "node-child".to_owned(),
                    notebook_id: "nb-1".to_owned(),
                    card_id: "card-child".to_owned(),
                    parent_node_id: Some("node-root".to_owned()),
                    pos_x: 240.0,
                    pos_y: 40.0,
                    is_collapsed: false,
                    style: None,
                },
                MindMapNode {
                    id: "node-second".to_owned(),
                    notebook_id: "nb-1".to_owned(),
                    card_id: "card-second".to_owned(),
                    parent_node_id: None,
                    pos_x: 0.0,
                    pos_y: 200.0,
                    is_collapsed: false,
                    style: None,
                },
            ],
            edges: vec![
                MindMapEdge {
                    id: "edge-nest".to_owned(),
                    notebook_id: "nb-1".to_owned(),
                    source_node_id: "node-root".to_owned(),
                    target_node_id: "node-child".to_owned(),
                    label: None,
                },
                MindMapEdge {
                    id: "edge-cross".to_owned(),
                    notebook_id: "nb-1".to_owned(),
                    source_node_id: "node-child".to_owned(),
                    target_node_id: "node-second".to_owned(),
                    label: Some("raises".to_owned()),
                },
            ],
        };

        let documents = vec![
            Document {
                id: "doc-1".to_owned(),
                title: "design-of-tools".to_owned(),
                file_path: "/books/design-of-tools.pdf".to_owned(),
                file_hash: "h1".to_owned(),
                format: DocumentFormat::Pdf,
                encoding: "binary".to_owned(),
                last_cursor_anchor: None,
                last_opened_at: None,
                created_at: "2026-01-01T00:00:00Z".to_owned(),
                last_progress: None,
                hidden_from_recent_at: None,
                display_title: Some("The Design of Reading Tools".to_owned()),
            },
            Document {
                id: "doc-2".to_owned(),
                title: "Local-First Software".to_owned(),
                file_path: "/books/local-first.epub".to_owned(),
                file_hash: "h2".to_owned(),
                format: DocumentFormat::Epub,
                encoding: "utf-8".to_owned(),
                last_cursor_anchor: None,
                last_opened_at: None,
                created_at: "2026-01-01T00:00:00Z".to_owned(),
                last_progress: None,
                hidden_from_recent_at: None,
                display_title: None,
            },
        ];

        let rendered =
            render_notebook_markdown(&graph, &documents, Some("review.assets"), |_| true);

        let golden = include_str!("../tests/fixtures/notebook_export.golden.md");
        assert_eq!(rendered.markdown, golden);
        assert_eq!(rendered.card_count, 3);
        assert_eq!(rendered.excerpt_count, 3);
        assert_eq!(rendered.captures.len(), 1);
        assert_eq!(rendered.captures[0].export_file_name, "ann-3.png");
    }

    #[test]
    fn export_encodes_unicode_and_special_uri_while_writing_unencoded_fs_path() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = Database::open(&dir.path().join("synapse.db")).unwrap();
        let book_path = dir.path().join("book.pdf");
        fs::write(&book_path, b"%PDF-1.7\n").unwrap();
        let doc = db.register_document(&book_path).unwrap();
        let nb = db.create_notebook("My Study").unwrap();
        let created = db
            .create_excerpt(&CreateExcerptInput {
                document_id: doc.id.clone(),
                notebook_id: nb.id.clone(),
                anchor: AnchorLocation::Pdf {
                    page_index: 2,
                    rects: vec![NormalizedRect {
                        x: 0.1,
                        y: 0.1,
                        width: 0.4,
                        height: 0.2,
                    }],
                    page_spans: None,
                },
                excerpt_text: None,
                excerpt_image_png: Some(STANDARD.encode(TINY_PNG)),
                color: "#fde047".to_owned(),
                location_label: Some("Page 3".to_owned()),
                expected_file_hash: Some(doc.file_hash.clone()),
                parent_node_id: None,
                pos_x: 0.0,
                pos_y: 120.0,
            })
            .unwrap();

        let export_dir = tempfile::tempdir().unwrap();
        let dest = export_dir.path().join("笔记 (2026) #1%?.md");
        let summary = db.export_notebook_markdown(&nb.id, &dest).unwrap();
        assert_eq!(
            summary,
            MarkdownExportResult {
                card_count: 1,
                excerpt_count: 1,
                capture_count: 1,
            }
        );

        // Filesystem uses raw Unicode/special characters.
        let fs_png = export_dir
            .path()
            .join("笔记 (2026) #1%?.assets")
            .join(format!("{}.png", created.annotation.id));
        assert_eq!(fs::read(&fs_png).unwrap(), TINY_PNG);

        // Markdown link uses RFC 3986 percent-encoded URI segments.
        let content = fs::read_to_string(&dest).unwrap();
        let expected_uri = format!(
            "%E7%AC%94%E8%AE%B0%20%282026%29%20%231%25%3F.assets/{}.png",
            created.annotation.id
        );
        assert!(
            content.contains(&format!("![Captured excerpt]({expected_uri})")),
            "unexpected markdown:\n{content}"
        );
    }

    #[test]
    fn failed_overwrite_preserves_existing_markdown_and_assets_and_cleans_staging() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = Database::open(&dir.path().join("synapse.db")).unwrap();
        let book_path = dir.path().join("book.pdf");
        fs::write(&book_path, b"%PDF-1.7\n").unwrap();
        let doc = db.register_document(&book_path).unwrap();
        let nb = db.create_notebook("Overwrite Study").unwrap();

        let first = db
            .create_excerpt(&CreateExcerptInput {
                document_id: doc.id.clone(),
                notebook_id: nb.id.clone(),
                anchor: AnchorLocation::Pdf {
                    page_index: 0,
                    rects: vec![NormalizedRect {
                        x: 0.1,
                        y: 0.1,
                        width: 0.3,
                        height: 0.2,
                    }],
                    page_spans: None,
                },
                excerpt_text: None,
                excerpt_image_png: Some(STANDARD.encode(TINY_PNG)),
                color: "#fde047".to_owned(),
                location_label: Some("Page 1".to_owned()),
                expected_file_hash: Some(doc.file_hash.clone()),
                parent_node_id: None,
                pos_x: 0.0,
                pos_y: 0.0,
            })
            .unwrap();

        let export_dir = tempfile::tempdir().unwrap();
        let dest = export_dir.path().join("study.md");
        db.export_notebook_markdown(&nb.id, &dest).unwrap();
        let original_md = fs::read_to_string(&dest).unwrap();
        let original_png_path = export_dir
            .path()
            .join("study.assets")
            .join(format!("{}.png", first.annotation.id));
        assert_eq!(fs::read(&original_png_path).unwrap(), TINY_PNG);

        // Add a second capture and update notes so the next export would differ.
        db.create_excerpt(&CreateExcerptInput {
            document_id: doc.id.clone(),
            notebook_id: nb.id.clone(),
            anchor: AnchorLocation::Pdf {
                page_index: 1,
                rects: vec![NormalizedRect {
                    x: 0.1,
                    y: 0.1,
                    width: 0.3,
                    height: 0.2,
                }],
                page_spans: None,
            },
            excerpt_text: None,
            excerpt_image_png: Some(STANDARD.encode(SECOND_PNG)),
            color: "#fde047".to_owned(),
            location_label: Some("Page 2".to_owned()),
            expected_file_hash: Some(doc.file_hash.clone()),
            parent_node_id: None,
            pos_x: 0.0,
            pos_y: 100.0,
        })
        .unwrap();

        // Fail on the second capture copy during overwrite export.
        let mut copies = 0usize;
        let err = db
            .export_notebook_markdown_with_copier(&nb.id, &dest, |src, dst| {
                copies += 1;
                if copies == 2 {
                    return Err(io::Error::new(io::ErrorKind::PermissionDenied, "disk full"));
                }
                fs::copy(src, dst).map(|_| ())
            })
            .unwrap_err();
        assert_eq!(err.code(), "io");

        // Existing `.md` and `<stem>.assets/` must be completely intact.
        assert_eq!(fs::read_to_string(&dest).unwrap(), original_md);
        assert_eq!(fs::read(&original_png_path).unwrap(), TINY_PNG);

        // No leftover `.synapse-export-*` temp files or dirs.
        let entries: Vec<String> = fs::read_dir(export_dir.path())
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert!(
            entries
                .iter()
                .all(|name| !name.starts_with(".synapse-export-")),
            "leftover staging entries: {entries:?}"
        );
    }

    #[test]
    fn missing_source_capture_emits_missing_marker_without_failing_or_creating_assets_dir() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = Database::open(&dir.path().join("synapse.db")).unwrap();
        let book_path = dir.path().join("book.pdf");
        fs::write(&book_path, b"%PDF-1.7\n").unwrap();
        let doc = db.register_document(&book_path).unwrap();
        let nb = db.create_notebook("Missing Capture Study").unwrap();

        let created = db
            .create_excerpt(&CreateExcerptInput {
                document_id: doc.id.clone(),
                notebook_id: nb.id.clone(),
                anchor: AnchorLocation::Pdf {
                    page_index: 0,
                    rects: vec![NormalizedRect {
                        x: 0.1,
                        y: 0.1,
                        width: 0.3,
                        height: 0.2,
                    }],
                    page_spans: None,
                },
                excerpt_text: None,
                excerpt_image_png: Some(STANDARD.encode(TINY_PNG)),
                color: "#fde047".to_owned(),
                location_label: Some("Page 1".to_owned()),
                expected_file_hash: Some(doc.file_hash.clone()),
                parent_node_id: None,
                pos_x: 0.0,
                pos_y: 0.0,
            })
            .unwrap();

        // Simulate the capture PNG disappearing from disk after creation.
        let capture_disk_path = db.capture_path(&created.annotation.id).unwrap().unwrap();
        fs::remove_file(&capture_disk_path).unwrap();

        let export_dir = tempfile::tempdir().unwrap();
        let dest = export_dir.path().join("missing.md");
        let summary = db.export_notebook_markdown(&nb.id, &dest).unwrap();
        assert_eq!(
            summary,
            MarkdownExportResult {
                card_count: 1,
                excerpt_count: 1,
                capture_count: 0,
            }
        );
        assert!(!export_dir.path().join("missing.assets").exists());
        let content = fs::read_to_string(&dest).unwrap();
        assert!(content.contains("> *[Image excerpt missing]*"));
        assert!(!content.contains("![Captured excerpt]"));
    }

    #[test]
    fn publish_failure_rolls_back_replaced_assets_directory() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = Database::open(&dir.path().join("synapse.db")).unwrap();
        let book_path = dir.path().join("book.pdf");
        fs::write(&book_path, b"%PDF-1.7\n").unwrap();
        let doc = db.register_document(&book_path).unwrap();
        let nb = db.create_notebook("Rollback Study").unwrap();
        let plain = db
            .create_card(&CreateCardInput {
                notebook_id: nb.id.clone(),
                title: "Card".to_owned(),
                parent_node_id: None,
                pos_x: 0.0,
                pos_y: 0.0,
            })
            .unwrap();
        db.update_card(
            &plain.card.id,
            &CardPatch {
                title: None,
                markdown_notes: Some("    indented code  ".to_owned()),
                tags: None,
            },
        )
        .unwrap();
        db.create_excerpt(&CreateExcerptInput {
            document_id: doc.id.clone(),
            notebook_id: nb.id.clone(),
            anchor: AnchorLocation::Pdf {
                page_index: 0,
                rects: vec![NormalizedRect {
                    x: 0.1,
                    y: 0.1,
                    width: 0.3,
                    height: 0.2,
                }],
                page_spans: None,
            },
            excerpt_text: None,
            excerpt_image_png: Some(STANDARD.encode(TINY_PNG)),
            color: "#fde047".to_owned(),
            location_label: Some("Page 1".to_owned()),
            expected_file_hash: Some(doc.file_hash.clone()),
            parent_node_id: None,
            pos_x: 0.0,
            pos_y: 100.0,
        })
        .unwrap();

        // Make `destination` a pre-existing directory so renaming staged `.md` onto it fails,
        // and seed an existing `blocked.assets/existing.png` that must be restored on rollback.
        let export_dir = tempfile::tempdir().unwrap();
        let dest = export_dir.path().join("blocked.md");
        fs::create_dir(&dest).unwrap();
        let existing_assets = export_dir.path().join("blocked.assets");
        fs::create_dir(&existing_assets).unwrap();
        let sentinel = existing_assets.join("existing.png");
        fs::write(&sentinel, b"sentinel").unwrap();

        let err = db.export_notebook_markdown(&nb.id, &dest).unwrap_err();
        assert_eq!(err.code(), "io");
        assert_eq!(fs::read(&sentinel).unwrap(), b"sentinel");
        assert!(dest.is_dir());
    }

    #[test]
    fn sanitize_export_filename_handles_invalid_and_empty_titles() {
        assert_eq!(
            sanitize_export_filename("Literature Review"),
            "Literature Review.md"
        );
        assert_eq!(sanitize_export_filename("A/B: Test?"), "A-B- Test.md");
        assert_eq!(sanitize_export_filename("   "), "notebook.md");
    }
}
