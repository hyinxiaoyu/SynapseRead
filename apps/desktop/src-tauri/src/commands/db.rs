//! Persistence commands. Each one is a thin adapter over `synapse_core::db`.

use std::path::{Path, PathBuf};
#[cfg(test)]
use synapse_core::CoreResult;
use synapse_core::db::verify_document_file_cached;
#[cfg(test)]
use synapse_core::db::verify_document_file_cached_with_hasher;
use synapse_core::domain::DocumentFormat;

use synapse_core::domain::{
    AnchorLocation, Annotation, AnnotationPatch, Bookmark, CardPatch, CreateAnnotationInput,
    CreateBookmarkInput, CreateCardForAnnotationInput, CreateCardInput, CreateExcerptInput,
    CreatedCard, CreatedExcerpt, DeleteManagedCopyResult, DeletedCard, DeletedEdge, Document,
    DocumentSourceStatus, DuplicatePdfLayoutResolution, MarkdownExportResult, MindMapEdge,
    NodeLayoutPatch, NoteCard, NotebookGraph, OpenAsNewDocumentResult, PdfLayout,
    PickDocumentResult, ReadingPreferences, ReanchorAnnotationInput, RelinkDocumentResult,
    RestoredAnnotation, RestoredCard, RestoredEdge, StudyNotebook, Viewport, WorkspaceSession,
};
use synapse_core::export::sanitize_export_filename;
use tauri::{AppHandle, Manager, Runtime, State};
use tauri_plugin_dialog::DialogExt;

use crate::access::{
    confirm_relink_in_place_and_grant, open_as_new_document_and_grant,
    register_and_grant_with_detached, relink_and_grant_with_layout_resolution,
};
use crate::error::{IpcError, IpcResult};
use crate::state::AppState;

/// Shows the native picker and registers the chosen file, resolving to `None`
/// on cancel. The webview cannot name a path: see `docs/adr/0001-path-scope.md`.
///
/// The dialog blocks and hashing a large file is slow, so neither may run on
/// the main thread or a runtime worker.
#[tauri::command]
pub async fn pick_document<R: Runtime>(app: AppHandle<R>) -> IpcResult<Option<PickDocumentResult>> {
    tauri::async_runtime::spawn_blocking(move || {
        let picked = app
            .dialog()
            .file()
            .add_filter("Documents", DocumentFormat::EXTENSIONS)
            .blocking_pick_file();
        let Some(picked) = picked else {
            return Ok(None);
        };
        let path = picked
            .into_path()
            .map_err(|error| IpcError::internal(error.to_string()))?;
        register_and_grant_with_detached(&app, &path).map(Some)
    })
    .await
    .map_err(|error| IpcError::internal(error.to_string()))?
}

#[tauri::command]
pub fn list_documents(state: State<'_, AppState>) -> IpcResult<Vec<Document>> {
    Ok(state.database()?.list_documents()?)
}

#[tauri::command]
pub fn update_document_cursor(
    document_id: String,
    anchor: AnchorLocation,
    progress: Option<f64>,
    state: State<'_, AppState>,
) -> IpcResult<()> {
    Ok(state
        .database()?
        .update_document_cursor(&document_id, &anchor, progress)?)
}

#[tauri::command]
pub fn create_notebook(title: String, state: State<'_, AppState>) -> IpcResult<StudyNotebook> {
    Ok(state.database()?.create_notebook(&title)?)
}

#[tauri::command]
pub fn list_notebooks(state: State<'_, AppState>) -> IpcResult<Vec<StudyNotebook>> {
    Ok(state.database()?.list_notebooks()?)
}

#[tauri::command]
pub fn save_notebook_viewport(
    notebook_id: String,
    viewport: Viewport,
    state: State<'_, AppState>,
) -> IpcResult<()> {
    Ok(state
        .database()?
        .save_notebook_viewport(&notebook_id, &viewport)?)
}

#[tauri::command]
pub fn load_notebook_graph(
    notebook_id: String,
    state: State<'_, AppState>,
) -> IpcResult<NotebookGraph> {
    Ok(state.database()?.load_notebook_graph(&notebook_id)?)
}

#[tauri::command]
pub fn create_excerpt(
    input: CreateExcerptInput,
    state: State<'_, AppState>,
) -> IpcResult<CreatedExcerpt> {
    Ok(state.database()?.create_excerpt(&input)?)
}

#[tauri::command]
pub fn create_card(input: CreateCardInput, state: State<'_, AppState>) -> IpcResult<CreatedCard> {
    Ok(state.database()?.create_card(&input)?)
}

#[tauri::command]
pub fn create_card_for_annotation(
    input: CreateCardForAnnotationInput,
    state: State<'_, AppState>,
) -> IpcResult<CreatedCard> {
    Ok(state.database()?.create_card_for_annotation(&input)?)
}

#[tauri::command]
pub fn create_annotation(
    input: CreateAnnotationInput,
    state: State<'_, AppState>,
) -> IpcResult<Annotation> {
    Ok(state.database()?.create_annotation(&input)?)
}

#[tauri::command]
pub fn update_annotation(
    annotation_id: String,
    patch: AnnotationPatch,
    state: State<'_, AppState>,
) -> IpcResult<Annotation> {
    Ok(state
        .database()?
        .update_annotation(&annotation_id, &patch)?)
}

#[tauri::command]
pub fn reanchor_annotation(
    input: ReanchorAnnotationInput,
    state: State<'_, AppState>,
) -> IpcResult<Annotation> {
    Ok(state.database()?.reanchor_annotation(&input)?)
}

#[tauri::command]
pub fn delete_annotation(annotation_id: String, state: State<'_, AppState>) -> IpcResult<()> {
    Ok(state.database()?.delete_annotation(&annotation_id)?)
}

#[tauri::command]
pub fn restore_annotation(
    annotation_id: String,
    state: State<'_, AppState>,
) -> IpcResult<RestoredAnnotation> {
    Ok(state.database()?.restore_annotation(&annotation_id)?)
}

/// Where an annotation's capture lives, for the asset protocol to load.
#[tauri::command]
pub fn capture_path(
    annotation_id: String,
    state: State<'_, AppState>,
) -> IpcResult<Option<PathBuf>> {
    Ok(state.database()?.capture_path(&annotation_id)?)
}

#[tauri::command]
pub fn update_card(
    card_id: String,
    patch: CardPatch,
    state: State<'_, AppState>,
) -> IpcResult<NoteCard> {
    Ok(state.database()?.update_card(&card_id, &patch)?)
}

#[tauri::command]
pub fn delete_card(card_id: String, state: State<'_, AppState>) -> IpcResult<DeletedCard> {
    Ok(state.database()?.delete_card(&card_id)?)
}

#[tauri::command]
pub fn restore_card(card_id: String, state: State<'_, AppState>) -> IpcResult<RestoredCard> {
    Ok(state.database()?.restore_card(&card_id)?)
}

#[tauri::command]
pub fn update_node_layout(
    node_id: String,
    patch: NodeLayoutPatch,
    state: State<'_, AppState>,
) -> IpcResult<()> {
    Ok(state.database()?.update_node_layout(&node_id, &patch)?)
}

#[tauri::command]
pub fn create_edge(
    notebook_id: String,
    source_node_id: String,
    target_node_id: String,
    label: Option<String>,
    state: State<'_, AppState>,
) -> IpcResult<MindMapEdge> {
    Ok(state.database()?.create_edge(
        &notebook_id,
        &source_node_id,
        &target_node_id,
        label.as_deref(),
    )?)
}

#[tauri::command]
pub fn delete_edge(edge_id: String, state: State<'_, AppState>) -> IpcResult<DeletedEdge> {
    Ok(state.database()?.delete_edge(&edge_id)?)
}

#[tauri::command]
pub fn restore_edge(edge_id: String, state: State<'_, AppState>) -> IpcResult<RestoredEdge> {
    Ok(state.database()?.restore_edge(&edge_id)?)
}

#[tauri::command]
pub fn get_reading_preferences(state: State<'_, AppState>) -> IpcResult<ReadingPreferences> {
    Ok(state.database()?.get_reading_preferences()?)
}

#[tauri::command]
pub fn save_reading_preferences(
    preferences: ReadingPreferences,
    state: State<'_, AppState>,
) -> IpcResult<ReadingPreferences> {
    Ok(state.database()?.save_reading_preferences(&preferences)?)
}

#[tauri::command]
pub fn get_pdf_layout(document_id: String, state: State<'_, AppState>) -> IpcResult<PdfLayout> {
    Ok(state.database()?.get_pdf_layout(&document_id)?)
}

#[tauri::command]
pub fn save_pdf_layout(
    document_id: String,
    layout: PdfLayout,
    state: State<'_, AppState>,
) -> IpcResult<PdfLayout> {
    Ok(state.database()?.save_pdf_layout(&document_id, &layout)?)
}

#[tauri::command]
pub fn list_bookmarks(state: State<'_, AppState>) -> IpcResult<Vec<Bookmark>> {
    Ok(state.database()?.list_bookmarks()?)
}

#[tauri::command]
pub fn create_bookmark(
    input: CreateBookmarkInput,
    state: State<'_, AppState>,
) -> IpcResult<Bookmark> {
    Ok(state.database()?.create_bookmark(&input)?)
}

#[tauri::command]
pub fn delete_bookmark(bookmark_id: String, state: State<'_, AppState>) -> IpcResult<()> {
    Ok(state.database()?.delete_bookmark(&bookmark_id)?)
}

#[tauri::command]
pub fn restore_bookmark(bookmark_id: String, state: State<'_, AppState>) -> IpcResult<Bookmark> {
    Ok(state.database()?.restore_bookmark(&bookmark_id)?)
}

#[tauri::command]
pub fn touch_document_opened(
    document_id: String,
    state: State<'_, AppState>,
) -> IpcResult<Document> {
    Ok(state.database()?.touch_document_opened(&document_id)?)
}

#[tauri::command]
pub fn hide_document_from_recent(
    document_id: String,
    state: State<'_, AppState>,
) -> IpcResult<Document> {
    Ok(state.database()?.hide_document_from_recent(&document_id)?)
}

#[tauri::command]
pub fn restore_document_to_recent(
    document_id: String,
    state: State<'_, AppState>,
) -> IpcResult<Document> {
    Ok(state.database()?.restore_document_to_recent(&document_id)?)
}

#[tauri::command]
pub async fn delete_managed_document_copy(
    document_id: String,
    state: State<'_, AppState>,
) -> IpcResult<DeleteManagedCopyResult> {
    let db_arc = state.database_arc();
    let verifications = std::sync::Arc::clone(&state.source_verifications);
    tauri::async_runtime::spawn_blocking(move || {
        let mut db = db_arc
            .lock()
            .map_err(|_| IpcError::internal("database lock poisoned"))?;
        let deleted = db.delete_managed_document_copy(&document_id)?;
        verifications.invalidate(&document_id);
        Ok(deleted)
    })
    .await
    .map_err(|error| IpcError::internal(error.to_string()))?
}

#[tauri::command]
pub fn set_document_display_title(
    document_id: String,
    display_title: Option<String>,
    expected_file_hash: String,
    state: State<'_, AppState>,
) -> IpcResult<Option<Document>> {
    Ok(state.database()?.set_document_display_title(
        &document_id,
        display_title.as_deref(),
        &expected_file_hash,
    )?)
}

#[tauri::command]
pub fn set_document_bilingual_swapped(
    document_id: String,
    swapped: bool,
    state: State<'_, AppState>,
) -> IpcResult<Document> {
    Ok(state
        .database()?
        .set_document_bilingual_swapped(&document_id, swapped)?)
}

#[tauri::command]
pub fn get_workspace_session(state: State<'_, AppState>) -> IpcResult<WorkspaceSession> {
    Ok(state.database()?.get_workspace_session()?)
}

#[tauri::command]
pub fn save_workspace_session(
    session: WorkspaceSession,
    state: State<'_, AppState>,
) -> IpcResult<WorkspaceSession> {
    Ok(state.database()?.save_workspace_session(&session)?)
}

/// Reads the document record under a brief lock, verifies `fs::metadata` and
/// file content outside the database lock so large files do not stall other
/// commands, then rechecks the database row under a brief lock before returning.
/// If a concurrent relink changed `file_path` or `file_hash` while hashing was
/// in flight, verification retries against the updated record instead of
/// returning a stale status.
fn verify_document_source_with_runner<R, F>(
    app: &impl Manager<R>,
    document_id: &str,
    mut run: F,
) -> IpcResult<DocumentSourceStatus>
where
    R: Runtime,
    F: FnMut(
        &synapse_core::domain::Document,
        &synapse_core::db::SourceVerificationCache,
    ) -> synapse_core::CoreResult<DocumentSourceStatus>,
{
    const MAX_VERIFY_ATTEMPTS: usize = 8;

    let state = app.state::<AppState>();
    let mut snapshot = {
        let db = state.database()?;
        let doc = db.get_document(document_id)?;
        if doc.path_detached_at.is_some()
            || db.is_managed_path_blocked_for_access(Path::new(&doc.file_path))?
        {
            return Ok(DocumentSourceStatus {
                document_id: doc.id,
                state: synapse_core::domain::DocumentSourceState::Missing,
                current_file_hash: None,
                file_size_bytes: None,
            });
        }
        doc
    };

    for _ in 0..MAX_VERIFY_ATTEMPTS {
        let result = run(&snapshot, &state.source_verifications);
        let current = {
            let db = state.database()?;
            let doc = db.get_document(document_id)?;
            if doc.path_detached_at.is_some()
                || db.is_managed_path_blocked_for_access(Path::new(&doc.file_path))?
            {
                return Ok(DocumentSourceStatus {
                    document_id: doc.id,
                    state: synapse_core::domain::DocumentSourceState::Missing,
                    current_file_hash: None,
                    file_size_bytes: None,
                });
            }
            doc
        };
        if current.file_path == snapshot.file_path
            && current.file_hash == snapshot.file_hash
            && current.path_detached_at == snapshot.path_detached_at
        {
            return Ok(result?);
        }
        snapshot = current;
    }

    Err(IpcError::internal(format!(
        "document {document_id} changed repeatedly during verification"
    )))
}

#[cfg(test)]
pub(crate) fn verify_document_source_with_hasher<R, F>(
    app: &impl Manager<R>,
    document_id: &str,
    mut hasher: F,
) -> IpcResult<DocumentSourceStatus>
where
    R: Runtime,
    F: FnMut(&Path) -> CoreResult<String>,
{
    verify_document_source_with_runner(app, document_id, |snapshot, cache| {
        verify_document_file_cached_with_hasher(snapshot, cache, &mut hasher)
    })
}

#[tauri::command]
pub async fn verify_document_source(
    document_id: String,
    app: AppHandle<impl Runtime>,
) -> IpcResult<DocumentSourceStatus> {
    tauri::async_runtime::spawn_blocking(move || {
        verify_document_source_with_runner(&app, &document_id, verify_document_file_cached)
    })
    .await
    .map_err(|error| IpcError::internal(error.to_string()))?
}

/// Shows the native file picker to explicitly relink `document_id` to a new file
/// (or confirm an in-place modified file when `confirm_in_place` is true).
#[tauri::command]
pub async fn relink_document<R: Runtime>(
    document_id: String,
    confirm_in_place: Option<bool>,
    duplicate_layout_resolution: Option<DuplicatePdfLayoutResolution>,
    app: AppHandle<R>,
) -> IpcResult<Option<RelinkDocumentResult>> {
    tauri::async_runtime::spawn_blocking(move || {
        if confirm_in_place.unwrap_or(false) {
            return confirm_relink_in_place_and_grant(
                &app,
                &document_id,
                duplicate_layout_resolution.as_ref(),
            )
            .map(Some);
        }
        let path = if duplicate_layout_resolution.is_some() {
            let Some(stashed) = app
                .state::<AppState>()
                .take_pending_relink_path(&document_id)?
            else {
                return Err(synapse_core::CoreError::InvalidGraph(
                    "the file or duplicate copy changed while confirming the layout — please try again"
                        .to_owned(),
                )
                .into());
            };
            stashed
        } else {
            let existing = app
                .state::<AppState>()
                .database()?
                .get_document(&document_id)?;
            let picked = app
                .dialog()
                .file()
                .add_filter("Documents", existing.format.extensions())
                .blocking_pick_file();
            let Some(picked) = picked else {
                return Ok(None);
            };
            picked
                .into_path()
                .map_err(|error| IpcError::internal(error.to_string()))?
        };
        let result = relink_and_grant_with_layout_resolution(
            &app,
            &document_id,
            &path,
            duplicate_layout_resolution.as_ref(),
        )?;
        if result.layout_conflict.is_some() {
            app.state::<AppState>()
                .stash_pending_relink_path(&document_id, path)?;
        } else {
            let _ = app
                .state::<AppState>()
                .take_pending_relink_path(&document_id);
        }
        Ok(Some(result))
    })
    .await
    .map_err(|error| IpcError::internal(error.to_string()))?
}

/// Registers the current changed file at `document_id`'s path as a separate
/// document, detaching `document_id` from that path without altering its study
/// records (#234).
#[tauri::command]
pub async fn open_as_new_document<R: Runtime>(
    document_id: String,
    app: AppHandle<R>,
) -> IpcResult<OpenAsNewDocumentResult> {
    tauri::async_runtime::spawn_blocking(move || open_as_new_document_and_grant(&app, &document_id))
        .await
        .map_err(|error| IpcError::internal(error.to_string()))?
}

pub(crate) fn export_notebook_markdown_with_picker<R, F>(
    app: &impl Manager<R>,
    notebook_id: &str,
    pick_destination: F,
) -> IpcResult<Option<MarkdownExportResult>>
where
    R: Runtime,
    F: FnOnce(&str) -> IpcResult<Option<PathBuf>>,
{
    let graph = app
        .state::<AppState>()
        .database()?
        .load_notebook_graph(notebook_id)?;
    let default_name = sanitize_export_filename(&graph.notebook.title);
    let Some(path) = pick_destination(&default_name)? else {
        return Ok(None);
    };
    let summary = app
        .state::<AppState>()
        .database()?
        .export_notebook_markdown(notebook_id, &path)?;
    Ok(Some(summary))
}

/// Shows the native save panel and writes the notebook's cards, notes, tags,
/// excerpts, and sibling captures as Markdown to the user-chosen path (#187).
/// Returns `None` on cancel; the webview never learns or supplies a path (ADR 0001).
#[tauri::command]
pub async fn export_notebook_markdown<R: Runtime>(
    notebook_id: String,
    app: AppHandle<R>,
) -> IpcResult<Option<MarkdownExportResult>> {
    tauri::async_runtime::spawn_blocking(move || {
        export_notebook_markdown_with_picker(&app, &notebook_id, |default_name| {
            let picked = app
                .dialog()
                .file()
                .set_file_name(default_name)
                .add_filter("Markdown", &["md"])
                .blocking_save_file();
            let Some(picked) = picked else {
                return Ok(None);
            };
            picked
                .into_path()
                .map(Some)
                .map_err(|error| IpcError::internal(error.to_string()))
        })
    })
    .await
    .map_err(|error| IpcError::internal(error.to_string()))?
}
