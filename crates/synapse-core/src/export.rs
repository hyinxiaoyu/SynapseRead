//! Markdown export for a study notebook (#187).
//!
//! Core renders the notebook's card hierarchy and writes the `.md` file (plus
//! any referenced rectangle-capture PNGs in a sibling `<stem>.assets/` folder)
//! strictly to the path chosen in the native save panel (ADR 0001).
//!
//! ## Commit order and non-destructive failure recovery
//!
//! Standard filesystems do not provide multi-file atomic transactions across a
//! `.md` file and a sibling `<stem>.assets/` directory. To protect existing user
//! data (including user-added files or nested folders inside `<stem>.assets/`)
//! on both successful overwrites and failed exports, we use a non-destructive
//! staged commit sequence:
//! 1. When capture PNGs will be exported, acquire an exclusive OS file lock
//!    (`std::fs::File::lock`) on a single stable short lock file in the target
//!    directory (`<parent>/.synapse-assets.lock`, never unlinked on release so
//!    concurrent exporters never race across unlinked/recreated inodes). Using a
//!    single fixed short filename on the target filesystem guarantees separate
//!    processes, case-insensitive aliases (`shared.md` vs `Shared.md`), and
//!    Unicode normalization aliases (NFC `é` vs NFD `e\u{0301}` of any length)
//!    all serialize on the exact same lock from pre-flight through Markdown
//!    commit or rollback. Exports without capture PNGs skip creating a lock file.
//! 2. Pre-flight check `<stem>.assets/` via `symlink_metadata`: refuse symbolic
//!    links or non-directory entries before writing anything.
//! 3. Stage all referenced capture PNGs into a unique sibling directory
//!    (`.synapse-export-assets-<uuid>`). For any capture whose target filename
//!    already exists in `<stem>.assets/`, compare bytes: identical bytes are
//!    reused idempotently without overwriting; different bytes (or a symlink /
//!    non-file) abort the export before touching any existing file.
//! 4. Stage the Markdown document into a unique, exclusively created temp file
//!    (`.synapse-export-md-<uuid>.tmp`, opened with `create_new(true)`).
//! 5. Publish newly staged assets into `<stem>.assets/` one by one using atomic
//!    no-clobber installation (creating `<stem>.assets/` only if it did not exist;
//!    never moving, wiping, or recursively deleting pre-existing user directories).
//! 6. Publish the final Markdown file by renaming the staged `.md` into place.
//! 7. If step 5 or step 6 fails, roll back only the files newly installed by
//!    this export (and non-recursively remove `<stem>.assets/` only if this
//!    export created it). Rollback errors are never silently ignored: the
//!    returned error distinguishes the original publish error from the rollback
//!    error without leaking host filesystem paths (ADR 0001).
//! 8. Normal staging temp file/directory cleanup remains best-effort via RAII
//!    guards scoped strictly to this export's unique UUID names, and the lock
//!    file is unlocked only after commit or rollback completes.

use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;
use std::fs::{self, OpenOptions};
use std::io::{self, Write as _};
use std::path::{Path, PathBuf};

use uuid::Uuid;

use crate::CoreResult;
use crate::db::Database;
use crate::domain::{
    AnchorLocation, Annotation, Document, MarkdownExportResult, MindMapEdge, MindMapNode, NoteCard,
    NotebookGraph,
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

/// Normalizes a note for card/excerpt deduplication (#202): unify line endings
/// (`\r\n` and `\r` -> `\n`) and trim leading/trailing Unicode `White_Space`
/// (`char::is_whitespace`, matching `/\p{White_Space}/u` in TypeScript).
fn normalize_note_for_dedup(raw: &str) -> String {
    raw.replace("\r\n", "\n")
        .replace('\r', "\n")
        .trim_matches(char::is_whitespace)
        .to_owned()
}

fn document_display_name(doc: &Document) -> &str {
    doc.display_title
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| doc.title.trim())
}

fn format_anchor_fallback(anchor: &AnchorLocation) -> Option<String> {
    match anchor {
        AnchorLocation::Pdf {
            page_index,
            page_spans,
            ..
        } => {
            if let Some(spans) = page_spans
                && spans.len() > 1
                && let (Some(first), Some(last)) = (spans.first(), spans.last())
                && first.page_index != last.page_index
            {
                return Some(format!(
                    "Pages {}\u{2013}{}",
                    u64::from(first.page_index) + 1,
                    u64::from(last.page_index) + 1,
                ));
            }
            Some(format!("Page {}", u64::from(*page_index) + 1))
        }
        AnchorLocation::Txt { line_index, .. } => {
            Some(format!("Line {}", line_index.saturating_add(1)))
        }
        AnchorLocation::Epub { chapter_href, .. } => {
            let trimmed = chapter_href.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_owned())
            }
        }
        AnchorLocation::Md { ast_node_id, .. } => {
            let trimmed = ast_node_id.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_owned())
            }
        }
    }
}

fn is_annotation_needs_review(annotation: &Annotation, doc: Option<&Document>) -> bool {
    let Some(document) = doc else {
        return false;
    };
    if let Some(hash) = annotation.source_file_hash.as_deref() {
        return hash != document.file_hash;
    }
    // Pre-v21 image/area captures carry neither a source hash nor excerpt text to
    // verify against the current document, matching `isAnnotationNeedsReview` in
    // `apps/desktop/src/stores/useStudySyncStore.ts` (#181, #187).
    annotation
        .excerpt_text
        .as_deref()
        .map(str::trim)
        .unwrap_or("")
        .is_empty()
}

fn format_citation(
    annotation: &Annotation,
    docs_by_id: &HashMap<&str, &Document>,
) -> Option<String> {
    let doc = docs_by_id.get(annotation.document_id.as_str()).copied();
    let title = doc.map(document_display_name).unwrap_or("");
    let stored_location = annotation
        .location_label
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let location = if is_annotation_needs_review(annotation, doc) {
        match stored_location {
            Some(label) => Some(format!("{label} (location unconfirmed)")),
            None => Some("location unconfirmed".to_owned()),
        }
    } else {
        stored_location
            .map(str::to_owned)
            .or_else(|| format_anchor_fallback(&annotation.anchor))
    };
    match (!title.is_empty(), location) {
        (true, Some(loc)) => Some(format!("— {title}, {loc}")),
        (true, None) => Some(format!("— {title}")),
        (false, Some(loc)) => Some(format!("— {loc}")),
        (false, None) => None,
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

            let card_notes = preserve_markdown_block(&card.markdown_notes);
            let normalized_card_notes = card_notes.as_deref().map(normalize_note_for_dedup);
            if let Some(notes) = card_notes {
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
                    let is_duplicate_of_card_notes = normalized_card_notes
                        .as_deref()
                        .is_some_and(|card_norm| normalize_note_for_dedup(&note) == card_norm);
                    if !is_duplicate_of_card_notes {
                        blocks.push(note);
                    }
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

/// Removes only its own uniquely named temporary directory on drop.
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

pub(crate) trait ExportFsOps {
    fn copy_capture(&mut self, src: &Path, dst: &Path) -> io::Result<()>;
    /// Atomically publishes a staged PNG into `target` without ever overwriting
    /// an existing entry; must return `ErrorKind::AlreadyExists` on collision.
    fn publish_asset_no_clobber(&mut self, staged: &Path, target: &Path) -> io::Result<()>;
    fn rename(&mut self, from: &Path, to: &Path) -> io::Result<()>;
    fn remove_file(&mut self, path: &Path) -> io::Result<()>;
    fn remove_dir(&mut self, path: &Path) -> io::Result<()>;
}

struct RealExportFsOps;

impl ExportFsOps for RealExportFsOps {
    fn copy_capture(&mut self, src: &Path, dst: &Path) -> io::Result<()> {
        fs::copy(src, dst).map(|_| ())
    }

    fn publish_asset_no_clobber(&mut self, staged: &Path, target: &Path) -> io::Result<()> {
        match fs::hard_link(staged, target) {
            Ok(()) => Ok(()),
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists => Err(err),
            Err(err) if err.kind() == io::ErrorKind::Unsupported => {
                // Fallback for filesystems without hard links (e.g. FAT32/exFAT):
                // `create_new(true)` is still atomic (`O_CREAT | O_EXCL`) and never clobbers.
                let bytes = fs::read(staged)?;
                let mut file = OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .open(target)?;
                if let Err(write_err) = file.write_all(&bytes).and_then(|()| file.flush()) {
                    drop(file);
                    let _ = fs::remove_file(target);
                    return Err(write_err);
                }
                Ok(())
            }
            Err(err) => Err(err),
        }
    }

    fn rename(&mut self, from: &Path, to: &Path) -> io::Result<()> {
        fs::rename(from, to)
    }

    fn remove_file(&mut self, path: &Path) -> io::Result<()> {
        fs::remove_file(path)
    }

    fn remove_dir(&mut self, path: &Path) -> io::Result<()> {
        fs::remove_dir(path)
    }
}

enum StagedAsset {
    InstallNew { staged: PathBuf, target: PathBuf },
    AlreadyIdentical,
}

fn inspect_assets_dir(assets_dir: &Path) -> io::Result<bool> {
    match fs::symlink_metadata(assets_dir) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "export assets path is a symbolic link",
                ));
            }
            if !meta.file_type().is_dir() {
                return Err(io::Error::new(
                    io::ErrorKind::AlreadyExists,
                    "export assets path is occupied by a non-directory entry",
                ));
            }
            Ok(true)
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(err) => Err(err),
    }
}

fn rollback_newly_published_assets<Ops: ExportFsOps>(
    ops: &mut Ops,
    published_files: &[PathBuf],
    created_assets_dir: Option<&Path>,
) -> Option<io::Error> {
    let mut first_err: Option<io::Error> = None;
    for file in published_files.iter().rev() {
        if let Err(err) = ops.remove_file(file)
            && err.kind() != io::ErrorKind::NotFound
            && first_err.is_none()
        {
            first_err = Some(err);
        }
    }
    if let Some(dir) = created_assets_dir
        && let Err(err) = ops.remove_dir(dir)
        && err.kind() != io::ErrorKind::NotFound
        && first_err.is_none()
    {
        first_err = Some(err);
    }
    first_err
}

fn format_publish_error(
    phase: &str,
    publish_err: io::Error,
    rollback_err: Option<io::Error>,
) -> crate::CoreError {
    match rollback_err {
        None => crate::CoreError::Io(io::Error::new(
            publish_err.kind(),
            format!("{phase} failed ({:?})", publish_err.kind()),
        )),
        Some(rb_err) => crate::CoreError::Io(io::Error::new(
            publish_err.kind(),
            format!(
                "{phase} failed ({:?}); rollback of newly written export assets also failed ({:?})",
                publish_err.kind(),
                rb_err.kind()
            ),
        )),
    }
}

/// Single uniform short lock filename in the target export directory.
/// Avoiding per-stem length thresholds ensures case aliases and Unicode
/// normalization aliases (e.g., NFC vs NFD near NAME_MAX) always map to the
/// exact same lock file on the target filesystem.
const ASSETS_LOCK_FILE_NAME: &str = ".synapse-assets.lock";

/// Exclusive OS-level lock bound to a stable lock file on the target filesystem.
/// The lock file is intentionally never unlinked on drop so concurrent exporters
/// always lock the exact same inode and cannot race across delete/recreate.
struct AssetsDirLock {
    file: fs::File,
}

impl Drop for AssetsDirLock {
    fn drop(&mut self) {
        let _ = self.file.unlock();
    }
}

fn acquire_assets_dir_lock(parent: &Path) -> io::Result<AssetsDirLock> {
    let lock_path = parent.join(ASSETS_LOCK_FILE_NAME);
    if let Ok(meta) = fs::symlink_metadata(&lock_path)
        && (meta.file_type().is_symlink() || !meta.file_type().is_file())
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "export lock path is not a regular file",
        ));
    }
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(&lock_path)?;
    let post_meta = fs::symlink_metadata(&lock_path)?;
    if post_meta.file_type().is_symlink() || !file.metadata()?.file_type().is_file() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "export lock path is not a regular file",
        ));
    }
    file.lock()?;
    Ok(AssetsDirLock { file })
}

impl Database {
    /// Exports a notebook as one Markdown file at `destination`, staging any
    /// referenced rectangle-capture PNGs into a unique sibling directory before
    /// non-destructively publishing them into `<stem>.assets/` and renaming the
    /// staged Markdown file into `destination`.
    pub fn export_notebook_markdown(
        &self,
        notebook_id: &str,
        destination: &Path,
    ) -> CoreResult<MarkdownExportResult> {
        let mut ops = RealExportFsOps;
        self.export_notebook_markdown_with_ops(notebook_id, destination, &mut ops)
    }

    pub(crate) fn export_notebook_markdown_with_ops<Ops: ExportFsOps>(
        &self,
        notebook_id: &str,
        destination: &Path,
        ops: &mut Ops,
    ) -> CoreResult<MarkdownExportResult> {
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

        let has_captures_to_export = !rendered.captures.is_empty() && self.captures.is_some();

        // Only create/acquire the assets lock file when this export will actually
        // pre-flight or publish capture PNGs, so text-only and missing-capture
        // exports leave only the user's chosen Markdown file (#187).
        let _assets_lock = if has_captures_to_export {
            Some(acquire_assets_dir_lock(parent).map_err(|err| {
                crate::CoreError::Io(io::Error::new(
                    err.kind(),
                    format!("acquiring export lock failed ({:?})", err.kind()),
                ))
            })?)
        } else {
            None
        };

        let final_assets_dir = parent.join(&asset_dir_name);
        let mut assets_dir_existed = false;

        // 1. Pre-flight validate `<stem>.assets/` (no symlinks, no regular-file collision)
        //    and stage all capture PNGs into a unique sibling directory before touching
        //    any pre-existing destination `.md` or `<stem>.assets/` entry.
        let mut capture_count = 0usize;
        let _staged_assets_guard: Option<TempDirGuard>;
        let mut staged_assets: Vec<StagedAsset> = Vec::new();

        if has_captures_to_export && let Some(store) = self.captures.as_ref() {
            assets_dir_existed = inspect_assets_dir(&final_assets_dir)?;
            let guard = create_unique_temp_dir(parent, "synapse-export-assets")?;
            for capture in &rendered.captures {
                let source = store.resolve(&capture.source_relative_path);
                let staged_path = guard.path().join(&capture.export_file_name);
                ops.copy_capture(&source, &staged_path)?;

                let target_path = final_assets_dir.join(&capture.export_file_name);
                if assets_dir_existed {
                    match fs::symlink_metadata(&target_path) {
                        Ok(meta) => {
                            if meta.file_type().is_symlink() || !meta.file_type().is_file() {
                                return Err(crate::CoreError::Io(io::Error::new(
                                    io::ErrorKind::AlreadyExists,
                                    "export assets directory contains a conflicting non-file entry",
                                )));
                            }
                            let existing_bytes = fs::read(&target_path)?;
                            let staged_bytes = fs::read(&staged_path)?;
                            if existing_bytes == staged_bytes {
                                staged_assets.push(StagedAsset::AlreadyIdentical);
                                capture_count += 1;
                                continue;
                            }
                            return Err(crate::CoreError::Io(io::Error::new(
                                io::ErrorKind::AlreadyExists,
                                "export assets directory already contains a different file with the same name",
                            )));
                        }
                        Err(err) if err.kind() == io::ErrorKind::NotFound => {}
                        Err(err) => return Err(err.into()),
                    }
                }
                staged_assets.push(StagedAsset::InstallNew {
                    staged: staged_path,
                    target: target_path,
                });
                capture_count += 1;
            }
            _staged_assets_guard = Some(guard);
        } else {
            _staged_assets_guard = None;
        }

        // 2. Stage the Markdown document into a unique, exclusively created temp file.
        let (mut staged_md_guard, mut staged_md_file) =
            create_unique_temp_file(parent, "synapse-export-md")?;
        staged_md_file.write_all(rendered.markdown.as_bytes())?;
        staged_md_file.flush()?;
        drop(staged_md_file);

        // 3. Publish newly staged assets non-destructively into `<stem>.assets/`.
        //    Existing user files and nested folders inside `<stem>.assets/` are never
        //    moved, overwritten, or deleted.
        let needs_new_files = staged_assets
            .iter()
            .any(|asset| matches!(asset, StagedAsset::InstallNew { .. }));
        let mut created_assets_dir = false;
        let mut published_files: Vec<PathBuf> = Vec::new();

        if needs_new_files {
            if !assets_dir_existed {
                fs::create_dir(&final_assets_dir)?;
                created_assets_dir = true;
            } else {
                // Re-verify immediately before publishing that `<stem>.assets/` is still a real dir.
                inspect_assets_dir(&final_assets_dir)?;
            }

            for asset in staged_assets {
                let StagedAsset::InstallNew { staged, target } = asset else {
                    continue;
                };
                match ops.publish_asset_no_clobber(&staged, &target) {
                    Ok(()) => {
                        published_files.push(target);
                    }
                    Err(err) if err.kind() == io::ErrorKind::AlreadyExists => {
                        // A concurrent writer created `target` after pre-flight.
                        // Reuse only when it is a regular file with identical bytes;
                        // never add it to `published_files` so rollback cannot delete it.
                        let identical = match fs::symlink_metadata(&target) {
                            Ok(meta)
                                if !meta.file_type().is_symlink() && meta.file_type().is_file() =>
                            {
                                match (fs::read(&target), fs::read(&staged)) {
                                    (Ok(existing), Ok(expected)) => existing == expected,
                                    _ => false,
                                }
                            }
                            _ => false,
                        };
                        if !identical {
                            let conflict = io::Error::new(
                                io::ErrorKind::AlreadyExists,
                                "export assets directory already contains a different file with the same name",
                            );
                            let rb_err = rollback_newly_published_assets(
                                ops,
                                &published_files,
                                created_assets_dir.then_some(final_assets_dir.as_path()),
                            );
                            return Err(format_publish_error(
                                "publishing export assets",
                                conflict,
                                rb_err,
                            ));
                        }
                    }
                    Err(err) => {
                        let rb_err = rollback_newly_published_assets(
                            ops,
                            &published_files,
                            created_assets_dir.then_some(final_assets_dir.as_path()),
                        );
                        return Err(format_publish_error(
                            "publishing export assets",
                            err,
                            rb_err,
                        ));
                    }
                }
            }
        }

        // 4. Publish the final Markdown file. On failure, roll back only the files
        //    newly added by this export and surface any rollback error explicitly.
        if let Err(err) = ops.rename(staged_md_guard.path(), destination) {
            let rb_err = rollback_newly_published_assets(
                ops,
                &published_files,
                created_assets_dir.then_some(final_assets_dir.as_path()),
            );
            return Err(format_publish_error(
                "publishing Markdown export",
                err,
                rb_err,
            ));
        }
        staged_md_guard.disarm();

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
        AnchorLocation, AnnotationStyle, CardOrigin, CardPatch, CreateAnnotationInput,
        CreateCardForAnnotationInput, CreateCardInput, CreateExcerptInput, DocumentFormat,
        NormalizedRect, StudyNotebook, Viewport,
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
        assert_eq!(file.captures.len(), 3);
        assert_eq!(
            file.captures
                .iter()
                .map(|c| c.annotation_id.as_str())
                .collect::<Vec<_>>(),
            vec![
                "ann-img-present",
                "ann-legacy-img-no-label",
                "ann-legacy-img-with-label"
            ]
        );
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
                    source_file_hash: Some("h1".to_owned()),
                    created_at: "2026-01-01T03:00:00Z".to_owned(),
                },
                Annotation {
                    id: "ann-4".to_owned(),
                    document_id: "doc-2".to_owned(),
                    notebook_id: "nb-1".to_owned(),
                    anchor: AnchorLocation::Epub {
                        cfi_range: "epubcfi(/6/6!/4/2)".to_owned(),
                        chapter_href: "ch4.xhtml".to_owned(),
                    },
                    excerpt_text: Some("Notes should travel with their citations.".to_owned()),
                    excerpt_image_path: None,
                    note: Some("  Key insight:\r\ndon't duplicate on export.  \r\n".to_owned()),
                    color: "#93c5fd".to_owned(),
                    style: AnnotationStyle::Highlight,
                    location_label: Some("Chapter 4".to_owned()),
                    source_file_hash: None,
                    created_at: "2026-01-01T04:00:00Z".to_owned(),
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
                NoteCard {
                    id: "card-seeded".to_owned(),
                    notebook_id: "nb-1".to_owned(),
                    title: "Seeded Highlight Note".to_owned(),
                    markdown_notes: "Key insight:\ndon't duplicate on export.".to_owned(),
                    tags: vec![],
                    annotation_ids: vec!["ann-4".to_owned()],
                    origin: CardOrigin::Excerpt,
                    created_at: "2026-01-01T04:00:00Z".to_owned(),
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
                MindMapNode {
                    id: "node-seeded".to_owned(),
                    notebook_id: "nb-1".to_owned(),
                    card_id: "card-seeded".to_owned(),
                    parent_node_id: None,
                    pos_x: 0.0,
                    pos_y: 300.0,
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
                path_detached_at: None,
                display_title: Some("The Design of Reading Tools".to_owned()),
                epub_bilingual_swapped: false,
                is_managed_copy: false,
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
                path_detached_at: None,
                display_title: None,
                epub_bilingual_swapped: false,
                is_managed_copy: false,
            },
        ];

        let rendered =
            render_notebook_markdown(&graph, &documents, Some("review.assets"), |_| true);

        let golden = include_str!("../tests/fixtures/notebook_export.golden.md");
        assert_eq!(rendered.markdown, golden);
        assert_eq!(rendered.card_count, 4);
        assert_eq!(rendered.excerpt_count, 4);
        assert_eq!(rendered.captures.len(), 1);
        assert_eq!(rendered.captures[0].export_file_name, "ann-3.png");
    }

    #[test]
    fn export_notebook_deduplicates_seeded_highlight_note_and_keeps_edited_notes() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = Database::open(&dir.path().join("synapse.db")).unwrap();
        let txt_path = dir.path().join("sample.txt");
        fs::write(&txt_path, b"The quick brown fox jumps over the lazy dog.\n").unwrap();
        let doc = db.register_document(&txt_path).unwrap();
        let nb = db.create_notebook("Dedup Study").unwrap();

        let ann_same = db
            .create_annotation(&CreateAnnotationInput {
                document_id: doc.id.clone(),
                notebook_id: nb.id.clone(),
                anchor: AnchorLocation::Txt {
                    start_byte_offset: 4,
                    end_byte_offset: 19,
                    line_index: 0,
                },
                excerpt_text: Some("quick brown fox".to_owned()),
                excerpt_image_png: None,
                note: Some("  My own thought:\r\nspeed vs. laziness.  \r\n".to_owned()),
                color: "#fde047".to_owned(),
                style: AnnotationStyle::Highlight,
                location_label: Some("Line 1".to_owned()),
                expected_file_hash: Some(doc.file_hash.clone()),
            })
            .unwrap();
        let seeded = db
            .create_card_for_annotation(&CreateCardForAnnotationInput {
                annotation_id: ann_same.id.clone(),
                notebook_id: nb.id.clone(),
                parent_node_id: None,
                pos_x: 0.0,
                pos_y: 0.0,
            })
            .unwrap();

        let ann_cr = db
            .create_annotation(&CreateAnnotationInput {
                document_id: doc.id.clone(),
                notebook_id: nb.id.clone(),
                anchor: AnchorLocation::Txt {
                    start_byte_offset: 35,
                    end_byte_offset: 43,
                    line_index: 0,
                },
                excerpt_text: Some("lazy dog".to_owned()),
                excerpt_image_png: None,
                note: Some("Line A\rLine B".to_owned()),
                color: "#fde047".to_owned(),
                style: AnnotationStyle::Highlight,
                location_label: Some("Line 1".to_owned()),
                expected_file_hash: Some(doc.file_hash.clone()),
            })
            .unwrap();
        let cr_card = db
            .create_card_for_annotation(&CreateCardForAnnotationInput {
                annotation_id: ann_cr.id.clone(),
                notebook_id: nb.id.clone(),
                parent_node_id: None,
                pos_x: 0.0,
                pos_y: 100.0,
            })
            .unwrap();
        db.update_card(
            &cr_card.card.id,
            &CardPatch {
                title: None,
                markdown_notes: Some("  Line A\nLine B  ".to_owned()),
                tags: None,
            },
        )
        .unwrap();

        let export_dir = tempfile::tempdir().unwrap();
        let dest = export_dir.path().join("dedup.md");
        let summary = db.export_notebook_markdown(&nb.id, &dest).unwrap();
        assert_eq!(summary.card_count, 2);
        assert_eq!(summary.excerpt_count, 2);

        let exported = fs::read_to_string(&dest).unwrap();
        assert_eq!(
            exported
                .matches("My own thought:\nspeed vs. laziness.")
                .count(),
            1,
            "seeded highlight note must appear once:\n{exported}"
        );
        assert_eq!(
            exported.matches("Line A").count(),
            1,
            "CR vs LF note with surrounding whitespace must deduplicate:\n{exported}"
        );

        // Editing the card's notes so it contains the original note plus extra content
        // makes the normalized texts differ, so both card notes and excerpt note must appear.
        db.update_card(
            &seeded.card.id,
            &CardPatch {
                title: None,
                markdown_notes: Some(
                    "My own thought:\nspeed vs. laziness.\n\nFollow-up synthesis.".to_owned(),
                ),
                tags: None,
            },
        )
        .unwrap();
        db.export_notebook_markdown(&nb.id, &dest).unwrap();
        let exported_after_edit = fs::read_to_string(&dest).unwrap();
        assert_eq!(
            exported_after_edit
                .matches("My own thought:\nspeed vs. laziness.")
                .count(),
            2,
            "edited card note and original highlight note must both appear:\n{exported_after_edit}"
        );
        assert!(exported_after_edit.contains("Follow-up synthesis."));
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
        // Keep the filesystem fixture valid on Windows (no `?`); `?` -> `%3F` is
        // verified directly in `encode_uri_path_segment_encodes_question_mark_and_special_characters`.
        let dest = export_dir.path().join("笔记 (2026) #1%.md");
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
            .join("笔记 (2026) #1%.assets")
            .join(format!("{}.png", created.annotation.id));
        assert_eq!(fs::read(&fs_png).unwrap(), TINY_PNG);

        // Markdown link uses RFC 3986 percent-encoded URI segments.
        let content = fs::read_to_string(&dest).unwrap();
        let expected_uri = format!(
            "%E7%AC%94%E8%AE%B0%20%282026%29%20%231%25.assets/{}.png",
            created.annotation.id
        );
        assert!(
            content.contains(&format!("![Captured excerpt]({expected_uri})")),
            "unexpected markdown:\n{content}"
        );
    }

    #[test]
    fn encode_uri_path_segment_encodes_question_mark_and_special_characters() {
        assert_eq!(
            encode_uri_path_segment("笔记 (2026) #1%?.assets"),
            "%E7%AC%94%E8%AE%B0%20%282026%29%20%231%25%3F.assets"
        );
        assert_eq!(
            encode_uri_path_segment("a?b#c%d [e](f)"),
            "a%3Fb%23c%25d%20%5Be%5D%28f%29"
        );
        assert_eq!(encode_uri_path_segment("AZaz09-._~"), "AZaz09-._~");
        assert_eq!(
            format_relative_markdown_uri("notes?.assets", "ann-1.png"),
            "notes%3F.assets/ann-1.png"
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
        struct FailOnSecondCopy {
            copies: usize,
        }
        impl ExportFsOps for FailOnSecondCopy {
            fn copy_capture(&mut self, src: &Path, dst: &Path) -> io::Result<()> {
                self.copies += 1;
                if self.copies == 2 {
                    return Err(io::Error::new(io::ErrorKind::PermissionDenied, "disk full"));
                }
                fs::copy(src, dst).map(|_| ())
            }
            fn publish_asset_no_clobber(&mut self, staged: &Path, target: &Path) -> io::Result<()> {
                RealExportFsOps.publish_asset_no_clobber(staged, target)
            }
            fn rename(&mut self, from: &Path, to: &Path) -> io::Result<()> {
                fs::rename(from, to)
            }
            fn remove_file(&mut self, path: &Path) -> io::Result<()> {
                fs::remove_file(path)
            }
            fn remove_dir(&mut self, path: &Path) -> io::Result<()> {
                fs::remove_dir(path)
            }
        }
        let mut ops = FailOnSecondCopy { copies: 0 };
        let err = db
            .export_notebook_markdown_with_ops(&nb.id, &dest, &mut ops)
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
                pos_y: 100.0,
            })
            .unwrap();

        // Make `destination` a pre-existing directory so renaming staged `.md` onto it fails,
        // and seed an existing `blocked.assets/existing.png` that must survive while the newly
        // published capture PNG is rolled back.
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
        assert!(
            !existing_assets
                .join(format!("{}.png", created.annotation.id))
                .exists()
        );
        assert!(dest.is_dir());
    }

    #[test]
    fn overwrite_export_preserves_existing_user_files_and_nested_directories_in_assets() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = Database::open(&dir.path().join("synapse.db")).unwrap();
        let book_path = dir.path().join("book.pdf");
        fs::write(&book_path, b"%PDF-1.7\n").unwrap();
        let doc = db.register_document(&book_path).unwrap();
        let nb = db.create_notebook("User Assets Study").unwrap();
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

        let export_dir = tempfile::tempdir().unwrap();
        let dest = export_dir.path().join("notes.md");
        fs::write(&dest, "old markdown").unwrap();
        let assets_dir = export_dir.path().join("notes.assets");
        let nested_dir = assets_dir.join("diagrams").join("2026");
        fs::create_dir_all(&nested_dir).unwrap();
        let user_file = assets_dir.join("user-sketch.png");
        let nested_file = nested_dir.join("architecture.svg");
        fs::write(&user_file, b"my own diagram").unwrap();
        fs::write(&nested_file, b"<svg/>").unwrap();

        let summary = db.export_notebook_markdown(&nb.id, &dest).unwrap();
        assert_eq!(summary.capture_count, 1);

        // New capture is published, while user files and nested folders remain untouched.
        assert_eq!(
            fs::read(assets_dir.join(format!("{}.png", created.annotation.id))).unwrap(),
            TINY_PNG
        );
        assert_eq!(fs::read(&user_file).unwrap(), b"my own diagram");
        assert_eq!(fs::read(&nested_file).unwrap(), b"<svg/>");

        // Re-exporting the same notebook is idempotent and keeps all user files intact.
        let summary_again = db.export_notebook_markdown(&nb.id, &dest).unwrap();
        assert_eq!(summary_again.capture_count, 1);
        assert_eq!(fs::read(&user_file).unwrap(), b"my own diagram");
        assert_eq!(fs::read(&nested_file).unwrap(), b"<svg/>");
    }

    #[test]
    fn export_fails_safely_when_assets_path_is_a_regular_file() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = Database::open(&dir.path().join("synapse.db")).unwrap();
        let book_path = dir.path().join("book.pdf");
        fs::write(&book_path, b"%PDF-1.7\n").unwrap();
        let doc = db.register_document(&book_path).unwrap();
        let nb = db.create_notebook("File Collision Study").unwrap();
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
            pos_y: 0.0,
        })
        .unwrap();

        let export_dir = tempfile::tempdir().unwrap();
        let dest = export_dir.path().join("report.md");
        fs::write(&dest, "existing report").unwrap();
        let assets_path = export_dir.path().join("report.assets");
        fs::write(&assets_path, b"user regular file").unwrap();

        let err = db.export_notebook_markdown(&nb.id, &dest).unwrap_err();
        assert_eq!(err.code(), "io");
        assert!(
            !err.to_string()
                .contains(&export_dir.path().to_string_lossy().to_string())
        );
        assert_eq!(fs::read(&assets_path).unwrap(), b"user regular file");
        assert_eq!(fs::read_to_string(&dest).unwrap(), "existing report");
    }

    #[cfg(unix)]
    #[test]
    fn export_refuses_symlinked_assets_directory_without_modifying_target() {
        use std::os::unix::fs::symlink;

        let dir = tempfile::tempdir().unwrap();
        let mut db = Database::open(&dir.path().join("synapse.db")).unwrap();
        let book_path = dir.path().join("book.pdf");
        fs::write(&book_path, b"%PDF-1.7\n").unwrap();
        let doc = db.register_document(&book_path).unwrap();
        let nb = db.create_notebook("Symlink Study").unwrap();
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
            pos_y: 0.0,
        })
        .unwrap();

        let external_dir = tempfile::tempdir().unwrap();
        let external_file = external_dir.path().join("do-not-touch.txt");
        fs::write(&external_file, b"important").unwrap();

        let export_dir = tempfile::tempdir().unwrap();
        let dest = export_dir.path().join("linked.md");
        fs::write(&dest, "original markdown").unwrap();
        symlink(external_dir.path(), export_dir.path().join("linked.assets")).unwrap();

        let err = db.export_notebook_markdown(&nb.id, &dest).unwrap_err();
        assert_eq!(err.code(), "io");
        assert!(
            !err.to_string()
                .contains(&export_dir.path().to_string_lossy().to_string())
        );
        assert_eq!(fs::read(&external_file).unwrap(), b"important");
        assert_eq!(fs::read_dir(external_dir.path()).unwrap().count(), 1);
        assert_eq!(fs::read_to_string(&dest).unwrap(), "original markdown");
    }

    #[test]
    fn export_refuses_to_silently_overwrite_conflicting_file_with_same_asset_name() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = Database::open(&dir.path().join("synapse.db")).unwrap();
        let book_path = dir.path().join("book.pdf");
        fs::write(&book_path, b"%PDF-1.7\n").unwrap();
        let doc = db.register_document(&book_path).unwrap();
        let nb = db.create_notebook("Name Conflict Study").unwrap();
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

        let export_dir = tempfile::tempdir().unwrap();
        let dest = export_dir.path().join("conflict.md");
        fs::write(&dest, "original markdown").unwrap();
        let assets_dir = export_dir.path().join("conflict.assets");
        fs::create_dir(&assets_dir).unwrap();
        let conflicting = assets_dir.join(format!("{}.png", created.annotation.id));
        fs::write(&conflicting, b"user modified image").unwrap();

        let err = db.export_notebook_markdown(&nb.id, &dest).unwrap_err();
        assert_eq!(err.code(), "io");
        assert!(
            !err.to_string()
                .contains(&export_dir.path().to_string_lossy().to_string())
        );
        assert_eq!(fs::read(&conflicting).unwrap(), b"user modified image");
        assert_eq!(fs::read_to_string(&dest).unwrap(), "original markdown");
    }

    #[test]
    fn rollback_failure_distinguishes_publish_and_rollback_errors_without_leaking_paths() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = Database::open(&dir.path().join("synapse.db")).unwrap();
        let book_path = dir.path().join("book.pdf");
        fs::write(&book_path, b"%PDF-1.7\n").unwrap();
        let doc = db.register_document(&book_path).unwrap();
        let nb = db.create_notebook("Rollback Error Study").unwrap();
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
            pos_y: 0.0,
        })
        .unwrap();

        let export_dir = tempfile::tempdir().unwrap();
        let dest = export_dir.path().join("study.md");
        fs::write(&dest, "existing markdown").unwrap();
        let assets_dir = export_dir.path().join("study.assets");
        fs::create_dir(&assets_dir).unwrap();
        let existing_user = assets_dir.join("keep.txt");
        fs::write(&existing_user, b"keep me").unwrap();

        struct FailMdPublishAndRollback {
            dest: PathBuf,
        }
        impl ExportFsOps for FailMdPublishAndRollback {
            fn copy_capture(&mut self, src: &Path, dst: &Path) -> io::Result<()> {
                fs::copy(src, dst).map(|_| ())
            }
            fn publish_asset_no_clobber(&mut self, staged: &Path, target: &Path) -> io::Result<()> {
                RealExportFsOps.publish_asset_no_clobber(staged, target)
            }
            fn rename(&mut self, from: &Path, to: &Path) -> io::Result<()> {
                if to == self.dest {
                    return Err(io::Error::new(io::ErrorKind::ReadOnlyFilesystem, "ro"));
                }
                fs::rename(from, to)
            }
            fn remove_file(&mut self, _path: &Path) -> io::Result<()> {
                Err(io::Error::new(io::ErrorKind::PermissionDenied, "locked"))
            }
            fn remove_dir(&mut self, path: &Path) -> io::Result<()> {
                fs::remove_dir(path)
            }
        }

        let mut ops = FailMdPublishAndRollback { dest: dest.clone() };
        let err = db
            .export_notebook_markdown_with_ops(&nb.id, &dest, &mut ops)
            .unwrap_err();
        assert_eq!(err.code(), "io");
        let message = err.to_string();
        assert!(
            message.contains("publishing Markdown export failed (ReadOnlyFilesystem)"),
            "missing original publish error in: {message}"
        );
        assert!(
            message
                .contains("rollback of newly written export assets also failed (PermissionDenied)"),
            "missing rollback error in: {message}"
        );
        assert!(
            !message.contains(&export_dir.path().to_string_lossy().to_string()),
            "host path leaked in error: {message}"
        );
        // Existing markdown and existing user asset remain completely intact.
        assert_eq!(fs::read_to_string(&dest).unwrap(), "existing markdown");
        assert_eq!(fs::read(&existing_user).unwrap(), b"keep me");
    }

    #[test]
    fn concurrent_conflicting_asset_during_publish_is_not_clobbered_and_rolls_back_only_new_files()
    {
        let dir = tempfile::tempdir().unwrap();
        let mut db = Database::open(&dir.path().join("synapse.db")).unwrap();
        let book_path = dir.path().join("book.pdf");
        fs::write(&book_path, b"%PDF-1.7\n").unwrap();
        let doc = db.register_document(&book_path).unwrap();
        let nb = db.create_notebook("TOCTOU Study").unwrap();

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
        let second = db
            .create_excerpt(&CreateExcerptInput {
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

        let export_dir = tempfile::tempdir().unwrap();
        let dest = export_dir.path().join("toctou.md");
        fs::write(&dest, "original markdown").unwrap();
        let assets_dir = export_dir.path().join("toctou.assets");
        let first_target = assets_dir.join(format!("{}.png", first.annotation.id));
        let second_target = assets_dir.join(format!("{}.png", second.annotation.id));

        // Simulate a concurrent process creating a conflicting file at the second
        // target right before atomic no-clobber publish runs.
        struct RaceConflictOnSecondPublish {
            publishes: usize,
        }
        impl ExportFsOps for RaceConflictOnSecondPublish {
            fn copy_capture(&mut self, src: &Path, dst: &Path) -> io::Result<()> {
                fs::copy(src, dst).map(|_| ())
            }
            fn publish_asset_no_clobber(&mut self, staged: &Path, target: &Path) -> io::Result<()> {
                self.publishes += 1;
                if self.publishes == 2 {
                    fs::write(target, b"concurrently created user image")?;
                }
                RealExportFsOps.publish_asset_no_clobber(staged, target)
            }
            fn rename(&mut self, from: &Path, to: &Path) -> io::Result<()> {
                fs::rename(from, to)
            }
            fn remove_file(&mut self, path: &Path) -> io::Result<()> {
                fs::remove_file(path)
            }
            fn remove_dir(&mut self, path: &Path) -> io::Result<()> {
                fs::remove_dir(path)
            }
        }

        let mut ops = RaceConflictOnSecondPublish { publishes: 0 };
        let err = db
            .export_notebook_markdown_with_ops(&nb.id, &dest, &mut ops)
            .unwrap_err();
        assert_eq!(err.code(), "io");
        assert!(
            !err.to_string()
                .contains(&export_dir.path().to_string_lossy().to_string())
        );

        // The concurrently created file and original Markdown are untouched,
        // while the first capture written by this export was rolled back.
        assert_eq!(
            fs::read(&second_target).unwrap(),
            b"concurrently created user image"
        );
        assert!(!first_target.exists());
        assert_eq!(fs::read_to_string(&dest).unwrap(), "original markdown");
    }

    struct PauseAfterPublishThenFailMd {
        dest: PathBuf,
        published_tx: Option<std::sync::mpsc::Sender<()>>,
        release_rx: Option<std::sync::mpsc::Receiver<()>>,
    }
    impl ExportFsOps for PauseAfterPublishThenFailMd {
        fn copy_capture(&mut self, src: &Path, dst: &Path) -> io::Result<()> {
            fs::copy(src, dst).map(|_| ())
        }
        fn publish_asset_no_clobber(&mut self, staged: &Path, target: &Path) -> io::Result<()> {
            RealExportFsOps.publish_asset_no_clobber(staged, target)?;
            if let Some(tx) = self.published_tx.take() {
                let _ = tx.send(());
            }
            if let Some(rx) = self.release_rx.take() {
                let _ = rx.recv();
            }
            Ok(())
        }
        fn rename(&mut self, from: &Path, to: &Path) -> io::Result<()> {
            if to == self.dest {
                return Err(io::Error::new(
                    io::ErrorKind::ReadOnlyFilesystem,
                    "simulated md publish failure",
                ));
            }
            fs::rename(from, to)
        }
        fn remove_file(&mut self, path: &Path) -> io::Result<()> {
            fs::remove_file(path)
        }
        fn remove_dir(&mut self, path: &Path) -> io::Result<()> {
            fs::remove_dir(path)
        }
    }

    fn setup_single_capture_db(dir: &Path) -> (PathBuf, Database, String, String) {
        let db_path = dir.join("synapse.db");
        let mut db = Database::open(&db_path).unwrap();
        let book_path = dir.join("book.pdf");
        fs::write(&book_path, b"%PDF-1.7\n").unwrap();
        let doc = db.register_document(&book_path).unwrap();
        let nb = db.create_notebook("Concurrent Export Study").unwrap();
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
        (db_path, db, nb.id, created.annotation.id)
    }

    fn assert_markdown_image_refs_valid(
        export_dir: &Path,
        md_path: &Path,
        expected_rel: &str,
        expected_bytes: &[u8],
    ) {
        let md = fs::read_to_string(md_path).unwrap();
        let image_links: Vec<&str> = md
            .lines()
            .filter_map(|line| {
                line.strip_prefix("![Captured excerpt](")
                    .and_then(|rest| rest.strip_suffix(')'))
            })
            .collect();
        assert_eq!(image_links, vec![expected_rel]);
        for rel in image_links {
            let referenced = export_dir.join(rel);
            assert!(
                referenced.is_file(),
                "referenced PNG missing after concurrent rollback: {rel}"
            );
            assert_eq!(fs::read(&referenced).unwrap(), expected_bytes);
        }
    }

    #[test]
    fn failed_concurrent_export_rollback_cannot_delete_png_referenced_by_successful_export() {
        let dir = tempfile::tempdir().unwrap();
        let (db_path, db_a, nb_id, annotation_id) = setup_single_capture_db(dir.path());
        let db_b = Database::open(&db_path).unwrap();

        let export_dir = tempfile::tempdir().unwrap();
        let dest = export_dir.path().join("shared.md");

        let (a_published_tx, a_published_rx) = std::sync::mpsc::channel::<()>();
        let (release_a_tx, release_a_rx) = std::sync::mpsc::channel::<()>();

        let nb_id_a = nb_id.clone();
        let dest_a = dest.clone();
        let handle_a = std::thread::spawn(move || {
            let mut ops = PauseAfterPublishThenFailMd {
                dest: dest_a.clone(),
                published_tx: Some(a_published_tx),
                release_rx: Some(release_a_rx),
            };
            db_a.export_notebook_markdown_with_ops(&nb_id_a, &dest_a, &mut ops)
        });

        // Wait until Export A has published the PNG and is paused before MD publish.
        a_published_rx
            .recv_timeout(std::time::Duration::from_secs(5))
            .expect("Export A should publish PNG");

        // Start Export B to the exact same destination; serialization must hold B until
        // Export A finishes its failure rollback so A can never delete B's referenced PNG.
        let nb_id_b = nb_id.clone();
        let dest_b = dest.clone();
        let (b_done_tx, b_done_rx) = std::sync::mpsc::channel::<()>();
        let handle_b = std::thread::spawn(move || {
            let result = db_b.export_notebook_markdown(&nb_id_b, &dest_b);
            let _ = b_done_tx.send(());
            result
        });

        // Export B must wait while Export A holds the shared assets-dir lock.
        assert!(
            b_done_rx
                .recv_timeout(std::time::Duration::from_millis(40))
                .is_err(),
            "Export B should serialize behind Export A for the same assets directory"
        );

        // Release Export A so its Markdown publish fails and rolls back its PNG.
        release_a_tx.send(()).unwrap();

        let err_a = handle_a.join().unwrap().unwrap_err();
        assert_eq!(err_a.code(), "io");

        let summary_b = handle_b.join().unwrap().unwrap();
        assert_eq!(summary_b.capture_count, 1);

        assert_markdown_image_refs_valid(
            export_dir.path(),
            &dest,
            &format!("shared.assets/{annotation_id}.png"),
            TINY_PNG,
        );
    }

    #[test]
    fn failed_case_alias_export_rollback_cannot_delete_png_referenced_by_successful_export() {
        let dir = tempfile::tempdir().unwrap();
        let (db_path, db_a, nb_id, annotation_id) = setup_single_capture_db(dir.path());
        let db_b = Database::open(&db_path).unwrap();

        let export_dir = tempfile::tempdir().unwrap();
        // Probe whether the target filesystem treats case variants as aliases
        // (true on default macOS APFS/HFS+ and Windows NTFS).
        let probe_lower = export_dir.path().join("case-alias-probe");
        let probe_upper = export_dir.path().join("CASE-ALIAS-PROBE");
        fs::write(&probe_lower, b"probe").unwrap();
        let fs_is_case_insensitive = probe_upper.exists();
        fs::remove_file(&probe_lower).unwrap();

        let dest_a = export_dir.path().join("shared.md");
        let dest_b = export_dir.path().join("Shared.md");

        let (a_published_tx, a_published_rx) = std::sync::mpsc::channel::<()>();
        let (release_a_tx, release_a_rx) = std::sync::mpsc::channel::<()>();

        let nb_id_a = nb_id.clone();
        let dest_a_thread = dest_a.clone();
        let handle_a = std::thread::spawn(move || {
            let mut ops = PauseAfterPublishThenFailMd {
                dest: dest_a_thread.clone(),
                published_tx: Some(a_published_tx),
                release_rx: Some(release_a_rx),
            };
            db_a.export_notebook_markdown_with_ops(&nb_id_a, &dest_a_thread, &mut ops)
        });

        a_published_rx
            .recv_timeout(std::time::Duration::from_secs(5))
            .expect("Export A should publish PNG");

        let nb_id_b = nb_id.clone();
        let dest_b_thread = dest_b.clone();
        let (b_done_tx, b_done_rx) = std::sync::mpsc::channel::<()>();
        let handle_b = std::thread::spawn(move || {
            let result = db_b.export_notebook_markdown(&nb_id_b, &dest_b_thread);
            let _ = b_done_tx.send(());
            result
        });

        if fs_is_case_insensitive {
            assert!(
                b_done_rx
                    .recv_timeout(std::time::Duration::from_millis(50))
                    .is_err(),
                "Export B (Shared.md) should serialize behind Export A (shared.md) on case-insensitive FS"
            );
        }

        release_a_tx.send(()).unwrap();

        let err_a = handle_a.join().unwrap().unwrap_err();
        assert_eq!(err_a.code(), "io");

        let summary_b = handle_b.join().unwrap().unwrap();
        assert_eq!(summary_b.capture_count, 1);

        assert_markdown_image_refs_valid(
            export_dir.path(),
            &dest_b,
            &format!("Shared.assets/{annotation_id}.png"),
            TINY_PNG,
        );
    }

    const SUBPROCESS_DB_ENV: &str = "SYNAPSE_TEST_EXPORT_SUBPROCESS_DB";
    const SUBPROCESS_NB_ENV: &str = "SYNAPSE_TEST_EXPORT_SUBPROCESS_NB";
    const SUBPROCESS_DEST_ENV: &str = "SYNAPSE_TEST_EXPORT_SUBPROCESS_DEST";
    const SUBPROCESS_READY_ENV: &str = "SYNAPSE_TEST_EXPORT_SUBPROCESS_READY";

    #[test]
    fn subprocess_export_helper() {
        let Some(db_path) = std::env::var_os(SUBPROCESS_DB_ENV) else {
            return;
        };
        let nb_id = std::env::var(SUBPROCESS_NB_ENV).expect("missing notebook id env");
        let dest = PathBuf::from(std::env::var_os(SUBPROCESS_DEST_ENV).expect("missing dest env"));
        let ready =
            PathBuf::from(std::env::var_os(SUBPROCESS_READY_ENV).expect("missing ready env"));

        let db = Database::open(Path::new(&db_path)).expect("open db in subprocess");
        fs::write(&ready, b"ready").expect("write ready marker");
        let summary = db
            .export_notebook_markdown(&nb_id, &dest)
            .expect("subprocess export should succeed");
        assert_eq!(summary.capture_count, 1);
    }

    #[test]
    fn failed_export_in_parent_process_cannot_delete_png_referenced_by_subprocess_export() {
        let dir = tempfile::tempdir().unwrap();
        let (db_path, db_a, nb_id, annotation_id) = setup_single_capture_db(dir.path());

        let export_dir = tempfile::tempdir().unwrap();
        let dest = export_dir.path().join("shared.md");
        let ready_marker = dir.path().join("subprocess-ready");

        let (a_published_tx, a_published_rx) = std::sync::mpsc::channel::<()>();
        let (release_a_tx, release_a_rx) = std::sync::mpsc::channel::<()>();

        let nb_id_a = nb_id.clone();
        let dest_a = dest.clone();
        let handle_a = std::thread::spawn(move || {
            let mut ops = PauseAfterPublishThenFailMd {
                dest: dest_a.clone(),
                published_tx: Some(a_published_tx),
                release_rx: Some(release_a_rx),
            };
            db_a.export_notebook_markdown_with_ops(&nb_id_a, &dest_a, &mut ops)
        });

        a_published_rx
            .recv_timeout(std::time::Duration::from_secs(5))
            .expect("Export A should publish PNG");

        // Spawn a genuinely separate OS process exporting to the exact same destination.
        let current_exe = std::env::current_exe().unwrap();
        let mut child = std::process::Command::new(current_exe)
            .args([
                "--exact",
                "export::tests::subprocess_export_helper",
                "--nocapture",
            ])
            .env(SUBPROCESS_DB_ENV, &db_path)
            .env(SUBPROCESS_NB_ENV, &nb_id)
            .env(SUBPROCESS_DEST_ENV, &dest)
            .env(SUBPROCESS_READY_ENV, &ready_marker)
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn()
            .expect("spawn subprocess export");

        // Wait until the subprocess has opened the DB and is about to acquire the lock.
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while !ready_marker.exists() {
            if let Some(status) = child.try_wait().unwrap() {
                panic!("subprocess exited before ready marker with status: {status}");
            }
            assert!(
                std::time::Instant::now() < deadline,
                "timed out waiting for subprocess ready marker"
            );
            std::thread::sleep(std::time::Duration::from_millis(5));
        }

        // Subprocess B must stay blocked on the OS filesystem lock while Process A holds it.
        std::thread::sleep(std::time::Duration::from_millis(60));
        assert!(
            child.try_wait().unwrap().is_none(),
            "subprocess Export B should serialize behind Process A via the OS lock file"
        );

        // Release Process A so its Markdown publish fails and rolls back its PNG.
        release_a_tx.send(()).unwrap();

        let err_a = handle_a.join().unwrap().unwrap_err();
        assert_eq!(err_a.code(), "io");

        let output = child.wait_with_output().unwrap();
        assert!(
            output.status.success(),
            "subprocess export failed:\nstdout:\n{}\nstderr:\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );

        assert_markdown_image_refs_valid(
            export_dir.path(),
            &dest,
            &format!("shared.assets/{annotation_id}.png"),
            TINY_PNG,
        );
    }

    fn percent_decode_utf8(input: &str) -> String {
        let bytes = input.as_bytes();
        let mut decoded = Vec::with_capacity(bytes.len());
        let mut i = 0;
        while i < bytes.len() {
            if bytes[i] == b'%' && i + 2 < bytes.len() {
                let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).unwrap();
                decoded.push(u8::from_str_radix(hex, 16).unwrap());
                i += 3;
            } else {
                decoded.push(bytes[i]);
                i += 1;
            }
        }
        String::from_utf8(decoded).unwrap()
    }

    #[test]
    fn failed_unicode_alias_export_rollback_cannot_delete_png_referenced_by_successful_export() {
        let dir = tempfile::tempdir().unwrap();
        let (db_path, db_a, nb_id, annotation_id) = setup_single_capture_db(dir.path());
        let db_b = Database::open(&db_path).unwrap();

        let export_dir = tempfile::tempdir().unwrap();
        // Precomposed (NFC) `é` vs decomposed (NFD) `e + U+0301` whose old
        // per-stem lock candidates measured 247 vs 252 bytes across the 250-byte
        // threshold. Both must serialize on the exact same short lock file.
        let nfc_stem = format!("{}{}", "a".repeat(216), "\u{00E9}".repeat(5));
        let nfd_stem = format!("{}{}", "a".repeat(216), "e\u{0301}".repeat(5));
        assert_eq!(format!(".{nfc_stem}.assets.synapse-lock").len(), 247);
        assert_eq!(format!(".{nfd_stem}.assets.synapse-lock").len(), 252);

        let dest_a = export_dir.path().join(format!("{nfc_stem}.md"));
        let dest_b = export_dir.path().join(format!("{nfd_stem}.md"));

        let (a_published_tx, a_published_rx) = std::sync::mpsc::channel::<()>();
        let (release_a_tx, release_a_rx) = std::sync::mpsc::channel::<()>();

        let nb_id_a = nb_id.clone();
        let dest_a_thread = dest_a.clone();
        let handle_a = std::thread::spawn(move || {
            let mut ops = PauseAfterPublishThenFailMd {
                dest: dest_a_thread.clone(),
                published_tx: Some(a_published_tx),
                release_rx: Some(release_a_rx),
            };
            db_a.export_notebook_markdown_with_ops(&nb_id_a, &dest_a_thread, &mut ops)
        });

        a_published_rx
            .recv_timeout(std::time::Duration::from_secs(5))
            .expect("Export A should publish PNG");

        let nb_id_b = nb_id.clone();
        let dest_b_thread = dest_b.clone();
        let (b_done_tx, b_done_rx) = std::sync::mpsc::channel::<()>();
        let handle_b = std::thread::spawn(move || {
            let result = db_b.export_notebook_markdown(&nb_id_b, &dest_b_thread);
            let _ = b_done_tx.send(());
            result
        });

        assert!(
            b_done_rx
                .recv_timeout(std::time::Duration::from_millis(50))
                .is_err(),
            "Export B (NFD alias) should serialize behind Export A (NFC alias)"
        );

        release_a_tx.send(()).unwrap();

        let err_a = handle_a.join().unwrap().unwrap_err();
        assert_eq!(err_a.code(), "io");

        let summary_b = handle_b.join().unwrap().unwrap();
        assert_eq!(summary_b.capture_count, 1);

        let md = fs::read_to_string(&dest_b).unwrap();
        let encoded_links: Vec<&str> = md
            .lines()
            .filter_map(|line| {
                line.strip_prefix("![Captured excerpt](")
                    .and_then(|rest| rest.strip_suffix(')'))
            })
            .collect();
        let expected_encoded = format!(
            "{}/{}.png",
            encode_uri_path_segment(&format!("{nfd_stem}.assets")),
            encode_uri_path_segment(&annotation_id)
        );
        assert_eq!(encoded_links, vec![expected_encoded.as_str()]);

        for encoded_rel in encoded_links {
            let mut referenced = export_dir.path().to_path_buf();
            for segment in encoded_rel.split('/') {
                referenced.push(percent_decode_utf8(segment));
            }
            assert!(
                referenced.is_file(),
                "referenced PNG missing after NFC/NFD concurrent rollback"
            );
            assert_eq!(fs::read(&referenced).unwrap(), TINY_PNG);
        }
    }

    #[test]
    fn no_capture_and_missing_capture_exports_leave_only_markdown_file() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = Database::open(&dir.path().join("synapse.db")).unwrap();
        let book_path = dir.path().join("book.pdf");
        fs::write(&book_path, b"%PDF-1.7\n").unwrap();
        let doc = db.register_document(&book_path).unwrap();

        // 1. Pure text notebook (cards + text excerpt, no captures).
        let text_nb = db.create_notebook("Text Only Study").unwrap();
        db.create_excerpt(&CreateExcerptInput {
            document_id: doc.id.clone(),
            notebook_id: text_nb.id.clone(),
            anchor: AnchorLocation::Pdf {
                page_index: 0,
                rects: vec![NormalizedRect {
                    x: 0.1,
                    y: 0.1,
                    width: 0.4,
                    height: 0.05,
                }],
                page_spans: None,
            },
            excerpt_text: Some("Pure text excerpt.".to_owned()),
            excerpt_image_png: None,
            color: "#fde047".to_owned(),
            location_label: Some("Page 1".to_owned()),
            expected_file_hash: Some(doc.file_hash.clone()),
            parent_node_id: None,
            pos_x: 0.0,
            pos_y: 0.0,
        })
        .unwrap();

        let text_export_dir = tempfile::tempdir().unwrap();
        let text_dest = text_export_dir.path().join("notes.md");
        let text_summary = db
            .export_notebook_markdown(&text_nb.id, &text_dest)
            .unwrap();
        assert_eq!(text_summary.capture_count, 0);
        let text_entries: Vec<String> = fs::read_dir(text_export_dir.path())
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(text_entries, vec!["notes.md"]);

        // 2. Notebook whose only capture PNG is missing on disk (emits placeholder only).
        let missing_nb = db.create_notebook("Missing Only Study").unwrap();
        let created = db
            .create_excerpt(&CreateExcerptInput {
                document_id: doc.id.clone(),
                notebook_id: missing_nb.id.clone(),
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
        let capture_disk_path = db.capture_path(&created.annotation.id).unwrap().unwrap();
        fs::remove_file(&capture_disk_path).unwrap();

        let missing_export_dir = tempfile::tempdir().unwrap();
        let missing_dest = missing_export_dir.path().join("missing.md");
        let missing_summary = db
            .export_notebook_markdown(&missing_nb.id, &missing_dest)
            .unwrap();
        assert_eq!(missing_summary.capture_count, 0);
        let missing_entries: Vec<String> = fs::read_dir(missing_export_dir.path())
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(missing_entries, vec!["missing.md"]);
        assert!(
            fs::read_to_string(&missing_dest)
                .unwrap()
                .contains("> *[Image excerpt missing]*")
        );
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
