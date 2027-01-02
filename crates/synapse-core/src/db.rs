//! SQLite persistence: migrations and every query the app runs.

use std::collections::{HashMap, HashSet};
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::SystemTime;

use rusqlite::types::Type;
use rusqlite::{Connection, OptionalExtension, Row, Transaction, params};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::captures::{CaptureStore, decode_capture};
use crate::domain::{
    AnchorLocation, Annotation, AnnotationPatch, AnnotationStyle, Bookmark, BookmarkImportReport,
    BookmarkSkipReason, CardOrigin, CardPatch, CreateAnnotationInput, CreateBookmarkInput,
    CreateCardForAnnotationInput, CreateCardInput, CreateExcerptInput, CreatedCard, CreatedExcerpt,
    CursorSnapshot, DeleteManagedCopyResult, DeletedCard, DeletedEdge, Document, DocumentFormat,
    DocumentSourceState, DocumentSourceStatus, DuplicatePdfLayoutChoice,
    DuplicatePdfLayoutConflict, DuplicatePdfLayoutResolution, EpubBilingualView, ExportBookmark,
    ExportCatalogBook, ExportPosition, ImportBookmarkEntry, ImportDocumentResult, ImportLimits,
    LanRecentSourceAddress, LanSavedSourcePairing, LanTrustedReceiver, LanTrustedReceiverRecord,
    MAX_LAN_SAVED_SOURCE_PAIRINGS, MAX_LAN_TRUSTED_RECEIVERS, MAX_RECENT_LAN_SOURCE_ADDRESSES,
    MindMapEdge, MindMapNode, NodeLayoutPatch, NoteCard, NotebookGraph, OpenAsNewDocumentResult,
    PageTransition, PdfDisplayMode, PdfLayout, PdfZoomMode, ReadingPreferences,
    ReanchorAnnotationInput, RelinkDocumentResult, ReplaceCursorResult, RestoredAnnotation,
    RestoredCard, RestoredEdge, ScrollPageTransition, SkippedBookmark, StudyNotebook, Viewport,
    WorkspacePaneLayout, WorkspaceSession, opaque_device_label, sanitize_import_title,
    sanitize_single_line, truncate_chars, validate_lan_pairing_retention_days,
};
#[cfg(test)]
use crate::fs_reader::SUPPORTS_SESSION_VERIFICATION_CACHE;
use crate::fs_reader::{
    FileFingerprint, FileVersionCheck, HashedFile, UTF8_LABEL, hash_file,
    hash_file_with_fingerprint, hash_open_file_with_cancel,
};
use crate::library::{
    ManagedLibrary, PublishSharedLease, validate_extension, validate_file_hash,
    validated_extension_for_export,
};
use crate::window_state::{SavedWindowState, WindowRect};
use crate::{CoreError, CoreResult};

/// Ordered and append-only: a migration's position is its schema version.
const MIGRATIONS: &[&str] = &[
    include_str!("../migrations/0001_init.sql"),
    include_str!("../migrations/0002_reading_preferences.sql"),
    include_str!("../migrations/0003_bookmarks.sql"),
    include_str!("../migrations/0004_independent_annotations.sql"),
    include_str!("../migrations/0005_workspace_session.sql"),
    include_str!("../migrations/0006_workspace_immersive.sql"),
    include_str!("../migrations/0007_reading_appearance.sql"),
    include_str!("../migrations/0008_annotation_style.sql"),
    include_str!("../migrations/0009_pdf_document_layout.sql"),
    include_str!("../migrations/0010_document_progress.sql"),
    include_str!("../migrations/0011_page_transition_curl.sql"),
    include_str!("../migrations/0012_annotation_soft_delete.sql"),
    include_str!("../migrations/0013_markdown_as_text.sql"),
    include_str!("../migrations/0014_workspace_pane_layout.sql"),
    include_str!("../migrations/0015_card_undo_snapshots.sql"),
    include_str!("../migrations/0016_document_hidden_from_recent.sql"),
    include_str!("../migrations/0017_document_display_title.sql"),
    include_str!("../migrations/0018_annotation_location_label.sql"),
    include_str!("../migrations/0019_card_origin.sql"),
    include_str!("../migrations/0020_edge_undo_snapshots.sql"),
    include_str!("../migrations/0021_anchor_source_file_hash.sql"),
    include_str!("../migrations/0022_managed_deletion_commits.sql"),
    include_str!("../migrations/0023_lan_sync_reconnect.sql"),
    include_str!("../migrations/0024_window_state.sql"),
    include_str!("../migrations/0025_document_path_detached.sql"),
    include_str!("../migrations/0026_epub_bilingual_swapped.sql"),
];

const CARD_TITLE_MAX_CHARS: usize = 80;
const LOCATION_LABEL_MAX_CHARS: usize = 160;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeletedCardSnapshot {
    card: NoteCard,
    /// Raw `card_annotations` links (including soft-deleted annotations) so
    /// restoring a card and then undoing a highlight deletion still re-links them.
    raw_annotation_ids: Vec<String>,
    nodes: Vec<MindMapNode>,
    edges: Vec<MindMapEdge>,
    /// `(child_node_id, former_parent_node_id)` pairs re-rooted when this card was deleted.
    child_parent_links: Vec<(String, String)>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeletedEdgeSnapshot {
    edge: MindMapEdge,
    /// True when deleting this edge also cleared `target_node.parent_node_id`
    /// because `target_node.parent_node_id == source_node_id` (#183).
    cleared_parent: bool,
}

/// Owns the single SQLite connection.
pub struct Database {
    conn: Connection,
    /// `None` only for a purely in-memory database, which has no data directory.
    pub(crate) captures: Option<CaptureStore>,
    /// `None` only for a purely in-memory database, which has no data directory.
    library: Option<ManagedLibrary>,
    /// Whether this connection acquired the exclusive sole-connection lock on open.
    sole_connection_on_open: bool,
    /// Shared advisory lock held while this connection is alive so a concurrent
    /// `Database::open` does not purge pending Undo rows, captures, or staged files under it.
    _session_lock: Option<std::fs::File>,
}

fn acquire_session_lock(path: &Path) -> CoreResult<(std::fs::File, bool)> {
    let mut lock_os = path.as_os_str().to_os_string();
    lock_os.push(".session.lock");
    let lock_path = PathBuf::from(lock_os);
    let file = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(lock_path)?;
    match file.try_lock() {
        Ok(()) => Ok((file, true)),
        Err(std::fs::TryLockError::WouldBlock) => {
            file.lock_shared()?;
            Ok((file, false))
        }
        Err(std::fs::TryLockError::Error(err)) => Err(err.into()),
    }
}

impl Database {
    /// Opens (or creates) the database at `path` and brings its schema up to date.
    /// Captures and the managed library live next to the database file.
    pub fn open(path: &Path) -> CoreResult<Self> {
        let captures = path.parent().map(CaptureStore::new);
        let library = path.parent().map(ManagedLibrary::new);
        let conn = Connection::open(path)?;
        let (session_lock, is_sole_connection) = acquire_session_lock(path)?;
        let database = Self::init(
            conn,
            captures,
            library,
            Some(session_lock),
            is_sole_connection,
        )?;
        if is_sole_connection && let Some(lock) = &database._session_lock {
            lock.unlock()?;
            lock.lock_shared()?;
        }
        Ok(database)
    }

    pub fn open_in_memory() -> CoreResult<Self> {
        Self::init(Connection::open_in_memory()?, None, None, None, true)
    }

    fn init(
        mut conn: Connection,
        captures: Option<CaptureStore>,
        library: Option<ManagedLibrary>,
        session_lock: Option<std::fs::File>,
        is_sole_connection: bool,
    ) -> CoreResult<Self> {
        // foreign_keys is per-connection and off by default in SQLite.
        conn.pragma_update(None, "foreign_keys", true)?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "synchronous", "NORMAL")?;
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        migrate(&mut conn)?;
        let mut database = Self {
            conn,
            captures,
            library,
            sole_connection_on_open: is_sole_connection,
            _session_lock: session_lock,
        };
        if is_sole_connection {
            database.purge_deleted_annotations()?;
            database.purge_deleted_card_snapshots()?;
            database.purge_deleted_edge_snapshots()?;
            database.reconcile_managed_library()?;
        }
        Ok(database)
    }

    pub fn captures_directory(&self) -> Option<PathBuf> {
        self.captures.as_ref().map(CaptureStore::directory)
    }

    pub fn managed_library(&self) -> Option<&ManagedLibrary> {
        self.library.as_ref()
    }

    pub fn is_sole_connection(&self) -> bool {
        self.sole_connection_on_open
    }

    fn committed_deletion_tokens(&self) -> CoreResult<HashSet<String>> {
        let mut commit_stmt = self
            .conn
            .prepare("SELECT token FROM managed_deletion_commits")?;
        let committed_tokens: HashSet<String> = commit_stmt
            .query_map([], |row| row.get::<_, String>(0))?
            .collect::<Result<_, _>>()?;
        Ok(committed_tokens)
    }

    fn reconcile_managed_library(&self) -> CoreResult<()> {
        let Some(library) = &self.library else {
            return Ok(());
        };
        let mut statement = self.conn.prepare("SELECT file_path FROM documents")?;
        let referenced_paths: Vec<PathBuf> = statement
            .query_map([], |row| row.get::<_, String>(0))?
            .map(|res| res.map(PathBuf::from))
            .collect::<Result<_, _>>()?;
        let committed_tokens = self.committed_deletion_tokens()?;
        let (_report, retained_tokens) =
            library.reconcile_with_commits(&referenced_paths, &committed_tokens)?;
        for token in committed_tokens {
            if !retained_tokens.contains(&token) {
                let _ = self.conn.execute(
                    "DELETE FROM managed_deletion_commits WHERE token = ?1",
                    [token],
                );
            }
        }
        Ok(())
    }

    /// Returns managed-library filenames that currently have an uncommitted
    /// staged deletion waiting in `sync-staging/` for recovery (#225).
    pub fn pending_recovery_library_filenames(&self) -> CoreResult<HashSet<OsString>> {
        let Some(library) = &self.library else {
            return Ok(HashSet::new());
        };
        let committed_tokens = self.committed_deletion_tokens()?;
        library.pending_recovery_filenames(&committed_tokens)
    }

    /// Returns `true` when `path` addresses a `<app-data>/library/<name>` slot
    /// that is awaiting recovery from `sync-staging/`, or is currently occupied
    /// by a symlink inside `<app-data>/library/` (which must never be normalized
    /// to an external file or granted to the webview: #225).
    pub fn is_managed_path_blocked_for_access(&self, path: &Path) -> CoreResult<bool> {
        let Some(library) = &self.library else {
            return Ok(false);
        };
        if !library.path_in_library_dir_nofollow(path) {
            return Ok(false);
        }
        if std::fs::symlink_metadata(path).is_ok_and(|meta| meta.file_type().is_symlink()) {
            return Ok(true);
        }
        let pending = self.pending_recovery_library_filenames()?;
        Ok(library.path_targets_library_filename(path, &pending))
    }

    pub fn schema_version(&self) -> CoreResult<u32> {
        Ok(self
            .conn
            .pragma_query_value(None, "user_version", |row| row.get(0))?)
    }

    // ---- Documents -------------------------------------------------------

    fn acquire_publish_shared_lock(&self) -> CoreResult<Option<PublishSharedLease>> {
        self.library
            .as_ref()
            .map(ManagedLibrary::acquire_publish_shared_lock)
            .transpose()
    }

    fn decorate_document(&self, mut document: Document) -> Document {
        document.is_managed_copy = self
            .library
            .as_ref()
            .is_some_and(|library| library.contains_path(Path::new(&document.file_path)));
        document
    }

    fn decorate_relink_outcome(&self, outcome: RelinkCommitOutcome) -> RelinkCommitOutcome {
        match outcome {
            RelinkCommitOutcome::Completed(mut result) => {
                result.document = self.decorate_document(result.document);
                RelinkCommitOutcome::Completed(result)
            }
            other => other,
        }
    }

    fn decorate_open_as_new_outcome(
        &self,
        outcome: OpenAsNewCommitOutcome,
    ) -> OpenAsNewCommitOutcome {
        match outcome {
            OpenAsNewCommitOutcome::Completed(mut result) => {
                result.document = self.decorate_document(result.document);
                result.detached_document = self.decorate_document(result.detached_document);
                OpenAsNewCommitOutcome::Completed(result)
            }
            other => other,
        }
    }

    fn decorate_import_result(&self, result: ImportDocumentResult) -> ImportDocumentResult {
        match result {
            ImportDocumentResult::Created(doc) => {
                ImportDocumentResult::Created(self.decorate_document(doc))
            }
            ImportDocumentResult::Repaired(doc) => {
                ImportDocumentResult::Repaired(self.decorate_document(doc))
            }
            ImportDocumentResult::AlreadyPresent(doc) => {
                ImportDocumentResult::AlreadyPresent(self.decorate_document(doc))
            }
        }
    }

    /// Registers the file at `path`, or returns the existing record when this
    /// content is already known. A known file found at a new path has its
    /// stored path updated, keeping its annotations attached.
    pub fn register_document(&self, path: &Path) -> CoreResult<Document> {
        let file_hash = hash_document_for_registration(path)?;
        let _publish_lease = self.acquire_publish_shared_lock()?;
        ensure_existing_regular_file(path)?;
        let tx = self.conn.unchecked_transaction()?;
        let (document, _detached_ids) = upsert_document_with_hash(&tx, path, &file_hash)?;
        tx.commit()?;
        Ok(self.decorate_document(document))
    }

    /// Commits a document registration inside a transaction using a `file_hash`
    /// computed outside the database lock, rechecking the file format and file
    /// existence under the managed-library coordination lock before writing.
    pub fn register_document_with_hash(
        &mut self,
        path: &Path,
        file_hash: &str,
    ) -> CoreResult<Document> {
        let (document, _detached_ids) =
            self.register_document_with_hash_and_detached(path, file_hash)?;
        Ok(document)
    }

    /// Same as [`register_document_with_hash`], also returning the ids of any
    /// same-path documents detached in the same transaction when a previously
    /// detached document reclaimed an occupied path (#234).
    pub fn register_document_with_hash_and_detached(
        &mut self,
        path: &Path,
        file_hash: &str,
    ) -> CoreResult<(Document, Vec<String>)> {
        let _publish_lease = self.acquire_publish_shared_lock()?;
        ensure_existing_regular_file(path)?;
        let tx = self.conn.transaction()?;
        let (document, detached_ids) = upsert_document_with_hash(&tx, path, file_hash)?;
        tx.commit()?;
        Ok((self.decorate_document(document), detached_ids))
    }

    pub fn touch_document_opened(&self, document_id: &str) -> CoreResult<Document> {
        let changed = self.conn.execute(
            "UPDATE documents
             SET last_opened_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
                 hidden_from_recent_at = NULL
             WHERE id = ?1",
            [document_id],
        )?;
        expect_changed(changed, "document", document_id)?;
        Ok(self.decorate_document(get_document_in_conn(&self.conn, document_id)?))
    }

    /// Hides a document from the Recent / Continue reading lists without
    /// modifying its annotations, cards, bookmarks, or reading cursor.
    /// Opening, relinking, or restoring the document clears the flag again.
    pub fn hide_document_from_recent(&self, document_id: &str) -> CoreResult<Document> {
        let changed = self.conn.execute(
            "UPDATE documents
             SET hidden_from_recent_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
             WHERE id = ?1",
            [document_id],
        )?;
        expect_changed(changed, "document", document_id)?;
        Ok(self.decorate_document(get_document_in_conn(&self.conn, document_id)?))
    }

    /// Restores a previously hidden document to the Recent / Continue reading
    /// lists without modifying `last_opened_at` or any study records (#225).
    pub fn restore_document_to_recent(&self, document_id: &str) -> CoreResult<Document> {
        let changed = self.conn.execute(
            "UPDATE documents
             SET hidden_from_recent_at = NULL
             WHERE id = ?1",
            [document_id],
        )?;
        expect_changed(changed, "document", document_id)?;
        Ok(self.decorate_document(get_document_in_conn(&self.conn, document_id)?))
    }

    /// Like [`Self::restore_document_to_recent`], additionally verifying under
    /// the managed-library shared lease and inside a transaction that
    /// `file_hash`, `file_path`, and the on-disk regular file all still match
    /// the expected target (used by LAN import when restoring a hidden
    /// `AlreadyPresent` book). Returns `(document, was_hidden)`.
    pub fn restore_document_to_recent_for_target(
        &mut self,
        document_id: &str,
        expected_file_hash: &str,
        expected_file_path: &str,
    ) -> CoreResult<(Document, bool)> {
        let _publish_lease = self.acquire_publish_shared_lock()?;
        let tx = self.conn.transaction()?;
        let verified = verify_lan_target_in_tx(
            &tx,
            document_id,
            expected_file_hash,
            expected_file_path,
            "restoring visibility",
        )?;
        let was_hidden = verified.hidden_from_recent_at.is_some();
        if was_hidden {
            tx.execute(
                "UPDATE documents SET hidden_from_recent_at = NULL WHERE id = ?1",
                [document_id],
            )?;
        }
        let updated = get_document_in_conn(&tx, document_id)?;
        tx.commit()?;
        Ok((self.decorate_document(updated), was_hidden))
    }

    /// Reclaims disk space for a managed-library copy (`<app-data>/library/...`)
    /// without destroying highlights, notes, captures, undoable deletions, or
    /// MindMap cards (#225).
    ///
    /// - Rejects external user-owned files outside the managed library.
    /// - Stages the managed file move on the same volume (`<app-data>/sync-staging/`)
    ///   BEFORE committing SQLite so a permission/I/O error never deletes rows
    ///   while leaving the file behind, and a DB commit failure restores the
    ///   file back to `<app-data>/library/`.
    /// - When the document has zero retained annotations (counting both live
    ///   annotations and soft-deleted annotations still eligible for Undo in the
    ///   current session), deletes the `documents` row (cascading bookmarks and
    ///   PDF layout) and scrubs `workspace_session`.
    /// - When any retained annotation exists, keeps the `documents` row and all
    ///   study records/captures/card links intact, hides the document from
    ///   Recent, and removes only the managed file on disk so space is freed
    ///   safely while Undo and later LAN recovery remain intact.
    pub fn delete_managed_document_copy(
        &mut self,
        document_id: &str,
    ) -> CoreResult<DeleteManagedCopyResult> {
        self.delete_managed_document_copy_with_hooks(document_id, || Ok(()), || {})
    }

    #[cfg(test)]
    fn delete_managed_document_copy_with_hook<F>(
        &mut self,
        document_id: &str,
        before_commit: F,
    ) -> CoreResult<DeleteManagedCopyResult>
    where
        F: FnOnce() -> CoreResult<()>,
    {
        self.delete_managed_document_copy_with_hooks(document_id, before_commit, || {})
    }

    fn delete_managed_document_copy_with_hooks<F, G>(
        &mut self,
        document_id: &str,
        before_commit: F,
        after_commit_before_purge: G,
    ) -> CoreResult<DeleteManagedCopyResult>
    where
        F: FnOnce() -> CoreResult<()>,
        G: FnOnce(),
    {
        let Some(library) = self.library.clone() else {
            return Err(CoreError::InvalidGraph(
                "managed library is unavailable for this database".into(),
            ));
        };
        let initial = get_document_in_conn(&self.conn, document_id)?;
        if !library.contains_path(Path::new(&initial.file_path)) {
            return Err(CoreError::InvalidGraph(
                "only synced copies stored in the managed library can be deleted".into(),
            ));
        }

        // Non-blocking exclusive lock avoids deadlocking against an active LAN
        // import that holds a shared lease while waiting on `Mutex<Database>`.
        let Some(exclusive_lease) = library.try_acquire_publish_exclusive_lock()? else {
            return Err(CoreError::InvalidGraph(
                "cannot delete local copy while another file transfer is in progress — try again in a moment"
                    .into(),
            ));
        };

        let tx = self
            .conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let current = get_document_in_conn(&tx, document_id)?;
        if !library.contains_path(Path::new(&current.file_path)) {
            return Err(CoreError::InvalidGraph(
                "only synced copies stored in the managed library can be deleted".into(),
            ));
        }

        // Count both live and soft-deleted (current-session undoable) annotations
        // as retained study data so Delete local copy never breaks Undo (#225).
        let retained_annotations_i64: i64 = tx.query_row(
            "SELECT COUNT(*) FROM annotations WHERE document_id = ?1",
            [document_id],
            |row| row.get(0),
        )?;
        let retained_annotations = u64::try_from(retained_annotations_i64).unwrap_or(0);

        let target_path = PathBuf::from(&current.file_path);
        let other_row_references_path =
            has_other_document_referencing_path(&tx, document_id, &target_path)?;

        let (document_deleted, updated_doc) = if retained_annotations == 0 {
            tx.execute("DELETE FROM documents WHERE id = ?1", [document_id])?;
            scrub_document_from_workspace_session(&tx, document_id)?;
            (true, None)
        } else {
            tx.execute(
                "UPDATE documents
                 SET hidden_from_recent_at = COALESCE(
                     hidden_from_recent_at,
                     strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
                 )
                 WHERE id = ?1",
                [document_id],
            )?;
            scrub_document_from_workspace_session(&tx, document_id)?;
            let updated = get_document_in_conn(&tx, document_id)?;
            (false, Some(updated))
        };

        // Persist an intent manifest and move the managed file to same-volume
        // `sync-staging/` BEFORE committing SQLite, then record the deletion
        // token inside `tx` so startup reconciliation can distinguish committed
        // deletions (purge) from uncommitted crashes (restore back to `library/`).
        let staged_deletion = if current.path_detached_at.is_some() || other_row_references_path {
            None
        } else {
            library.stage_managed_file_for_deletion(&target_path, &exclusive_lease)?
        };
        let file_deleted = staged_deletion.is_some();
        let staged_token = staged_deletion.as_ref().map(|s| s.token().to_owned());

        if let Some(ref token) = staged_token
            && let Err(err) = tx.execute(
                "INSERT INTO managed_deletion_commits (token) VALUES (?1)",
                [token],
            )
        {
            drop(tx);
            if let Some(staged) = staged_deletion {
                let _ = staged.rollback();
            }
            return Err(err.into());
        }

        if let Err(err) = before_commit() {
            drop(tx);
            if let Some(staged) = staged_deletion {
                let _ = staged.rollback();
            }
            return Err(err);
        }

        if let Err(err) = tx.commit() {
            if let Some(staged) = staged_deletion {
                let _ = staged.rollback();
            }
            return Err(err.into());
        }

        after_commit_before_purge();

        if let Some(staged) = staged_deletion
            && staged.commit_and_purge()
            && let Some(ref token) = staged_token
        {
            let _ = self.conn.execute(
                "DELETE FROM managed_deletion_commits WHERE token = ?1",
                [token],
            );
        }

        Ok(DeleteManagedCopyResult {
            document_id: current.id,
            document_deleted,
            file_deleted,
            preserved_annotations: retained_annotations,
            document: updated_doc.map(|doc| self.decorate_document(doc)),
        })
    }

    /// Stores or clears a sanitized single-line metadata display title only for
    /// the file the reader loaded (`id` + `expected_file_hash`), preserving the
    /// file-stem `title`. Returns `Ok(None)` when the document's `file_hash`
    /// has changed (for example after a content-changing relink).
    pub fn set_document_display_title(
        &self,
        document_id: &str,
        display_title: Option<&str>,
        expected_file_hash: &str,
    ) -> CoreResult<Option<Document>> {
        let normalized = display_title
            .and_then(sanitize_single_line)
            .map(|title| truncate_chars(&title, ImportLimits::default().max_title_chars));
        let changed = self.conn.execute(
            "UPDATE documents SET display_title = ?2 WHERE id = ?1 AND file_hash = ?3",
            params![document_id, normalized, expected_file_hash],
        )?;
        if changed == 0 {
            if self.document_exists(document_id)? {
                return Ok(None);
            }
            return Err(not_found("document", document_id));
        }
        Ok(Some(self.decorate_document(get_document_in_conn(
            &self.conn,
            document_id,
        )?)))
    }

    /// Persists the per-book bilingual language swap flag for an EPUB document (#277).
    pub fn set_document_bilingual_swapped(
        &self,
        document_id: &str,
        swapped: bool,
    ) -> CoreResult<Document> {
        let existing = get_document_in_conn(&self.conn, document_id)?;
        if existing.format != DocumentFormat::Epub {
            return Err(CoreError::InvalidPreferences(
                "bilingual language swap applies to EPUB documents only".to_owned(),
            ));
        }
        let flag: i64 = if swapped { 1 } else { 0 };
        self.conn.execute(
            "UPDATE documents SET epub_bilingual_swapped = ?2 WHERE id = ?1",
            params![document_id, flag],
        )?;
        Ok(self.decorate_document(get_document_in_conn(&self.conn, document_id)?))
    }

    /// Resolves any already-registered symlink `documents.file_path` rows to
    /// their canonical targets on disk when those targets exist as regular
    /// files (#227), preserving each row's `title` and `file_hash`.
    ///
    /// Never normalizes managed-library slots (`<app-data>/library/<name>`) or
    /// slots awaiting staged-deletion recovery so a conflicting symlink at a
    /// managed path can never hijack a database row or point it at an external
    /// unregistered file (#225).
    pub fn normalize_symlink_document_paths(&self) -> CoreResult<usize> {
        let pending_recovery = self.pending_recovery_library_filenames()?;
        let mut statement = self
            .conn
            .prepare("SELECT id, file_path FROM documents WHERE path_detached_at IS NULL")?;
        let rows: Vec<(String, String)> = statement
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<Result<_, _>>()?;
        let mut updated = 0usize;
        for (id, stored_path) in rows {
            let stored = Path::new(&stored_path);
            if let Some(library) = &self.library
                && (library.path_targets_library_filename(stored, &pending_recovery)
                    || library.path_in_library_dir_nofollow(stored))
            {
                continue;
            }
            let canonical = canonicalize_if_symlink(stored);
            if canonical != stored && is_existing_regular_file(&canonical) {
                let canonical_str = canonical.to_string_lossy();
                self.conn.execute(
                    "UPDATE documents SET file_path = ?2 WHERE id = ?1",
                    params![id, canonical_str],
                )?;
                updated += 1;
            }
        }
        Ok(updated)
    }

    pub fn list_documents(&self) -> CoreResult<Vec<Document>> {
        let mut statement = self
            .conn
            .prepare(&format!("{DOCUMENT_SELECT} ORDER BY created_at, id"))?;
        Ok(statement
            .query_map([], map_document)?
            .map(|res| res.map(|doc| self.decorate_document(doc)))
            .collect::<Result<_, _>>()?)
    }

    /// Where a registered document lives. This is the only way a document id
    /// becomes a path: callers outside core never choose what gets read.
    pub fn document_path(&self, document_id: &str) -> CoreResult<PathBuf> {
        let (path, path_detached_at): (String, Option<String>) = self
            .conn
            .query_row(
                "SELECT file_path, path_detached_at FROM documents WHERE id = ?1",
                [document_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?
            .ok_or_else(|| not_found("document", document_id))?;
        if path_detached_at.is_some() {
            return Err(CoreError::Io(std::io::Error::new(
                std::io::ErrorKind::NotFound,
                "document is detached from its previous path",
            )));
        }
        let path_buf = PathBuf::from(path);
        if self.is_managed_path_blocked_for_access(&path_buf)? {
            return Err(managed_path_blocked_error());
        }
        Ok(path_buf)
    }

    /// Saves the reading position, and how far through the document it is as a
    /// fraction `0..1`. `None` clears the fraction: a percentage measured for an
    /// earlier position would be wrong for this one.
    pub fn update_document_cursor(
        &self,
        document_id: &str,
        anchor: &AnchorLocation,
        progress: Option<f64>,
    ) -> CoreResult<()> {
        anchor.validate()?;
        if let Some(progress) = progress
            && !(0.0..=1.0).contains(&progress)
        {
            return Err(CoreError::InvalidProgress(format!(
                "progress must be a fraction between 0 and 1, got {progress}"
            )));
        }
        let changed = self.conn.execute(
            "UPDATE documents SET last_cursor_anchor = ?2, last_progress = ?3 WHERE id = ?1",
            params![document_id, serde_json::to_string(anchor)?, progress],
        )?;
        expect_changed(changed, "document", document_id)
    }

    /// Atomically replaces a document's saved reading position and progress if
    /// and only if the currently persisted values match `expected` structurally.
    ///
    /// Returns [`ReplaceCursorResult::Conflict`] with the loaded state without
    /// modifying the row when another write has already changed either field.
    pub fn replace_cursor_if(
        &mut self,
        document_id: &str,
        expected: &CursorSnapshot,
        next: &CursorSnapshot,
    ) -> CoreResult<ReplaceCursorResult> {
        self.replace_cursor_if_inner(document_id, None, None, expected, next)
    }

    /// Like [`Self::replace_cursor_if`], but additionally verifies inside the
    /// same SQLite transaction that the target document's `file_hash` still
    /// matches `expected_file_hash` (returning [`CoreError::LanHashMismatch`]
    /// if the document was relinked to another file).
    pub fn replace_cursor_if_for_hash(
        &mut self,
        document_id: &str,
        expected_file_hash: &str,
        expected: &CursorSnapshot,
        next: &CursorSnapshot,
    ) -> CoreResult<ReplaceCursorResult> {
        self.replace_cursor_if_inner(document_id, Some(expected_file_hash), None, expected, next)
    }

    /// Like [`Self::replace_cursor_if_for_hash`], additionally verifying inside
    /// the same SQLite transaction that `documents.file_path` still matches the
    /// exact verified `expected_file_path`.
    pub fn replace_cursor_if_for_target(
        &mut self,
        document_id: &str,
        expected_file_hash: &str,
        expected_file_path: &str,
        expected: &CursorSnapshot,
        next: &CursorSnapshot,
    ) -> CoreResult<ReplaceCursorResult> {
        self.replace_cursor_if_inner(
            document_id,
            Some(expected_file_hash),
            Some(expected_file_path),
            expected,
            next,
        )
    }

    fn replace_cursor_if_inner(
        &mut self,
        document_id: &str,
        expected_file_hash: Option<&str>,
        expected_file_path: Option<&str>,
        expected: &CursorSnapshot,
        next: &CursorSnapshot,
    ) -> CoreResult<ReplaceCursorResult> {
        let _publish_lease = if expected_file_path.is_some() {
            self.acquire_publish_shared_lock()?
        } else {
            None
        };
        let tx = self.conn.transaction()?;
        let current = if let (Some(required_hash), Some(required_path)) =
            (expected_file_hash, expected_file_path)
        {
            verify_lan_target_in_tx(
                &tx,
                document_id,
                required_hash,
                required_path,
                "cursor update",
            )?
            .cursor
        } else {
            let (file_hash, file_path, current): (String, String, CursorSnapshot) = tx
                .query_row(
                    "SELECT file_hash, file_path, last_cursor_anchor, last_progress FROM documents WHERE id = ?1",
                    [document_id],
                    |row| {
                        Ok((
                            row.get(0)?,
                            row.get(1)?,
                            CursorSnapshot {
                                anchor: optional_json_column(row, 2)?,
                                progress: row.get(3)?,
                            },
                        ))
                    },
                )
                .optional()?
                .ok_or_else(|| not_found("document", document_id))?;

            if let Some(required_hash) = expected_file_hash
                && file_hash != required_hash
            {
                return Err(CoreError::LanHashMismatch(
                    "target document file hash changed before cursor update".into(),
                ));
            }
            if let Some(required_path) = expected_file_path
                && file_path != required_path
            {
                return Err(CoreError::LanHashMismatch(
                    "target document file path changed before cursor update".into(),
                ));
            }
            current
        };

        if !current.matches(expected) {
            return Ok(ReplaceCursorResult::Conflict { current });
        }

        if let Some(anchor) = &next.anchor {
            anchor.validate()?;
            check_anchor_matches_document(&tx, document_id, anchor, None)?;
        }
        if let Some(progress) = next.progress
            && (!progress.is_finite() || !(0.0..=1.0).contains(&progress))
        {
            return Err(CoreError::InvalidProgress(format!(
                "progress must be a fraction between 0 and 1, got {progress}"
            )));
        }

        let anchor_json = next
            .anchor
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?;
        let changed = tx.execute(
            "UPDATE documents
             SET last_cursor_anchor = ?2,
                 last_progress = ?3,
                 hidden_from_recent_at = NULL
             WHERE id = ?1",
            params![document_id, anchor_json, next.progress],
        )?;
        expect_changed(changed, "document", document_id)?;
        tx.commit()?;
        Ok(ReplaceCursorResult::Replaced)
    }

    pub fn get_document(&self, document_id: &str) -> CoreResult<Document> {
        Ok(self.decorate_document(get_document_in_conn(&self.conn, document_id)?))
    }

    /// Checks whether a registered document's file is present and matches its
    /// recorded SHA-256 `file_hash`, without mutating the database.
    pub fn verify_document_source(&self, document_id: &str) -> CoreResult<DocumentSourceStatus> {
        let document = self.get_document(document_id)?;
        if document.path_detached_at.is_some()
            || self.is_managed_path_blocked_for_access(Path::new(&document.file_path))?
        {
            return Ok(missing_document_source_status(&document.id));
        }
        verify_document_file(&document)
    }

    /// Explicitly relinks an existing document to `new_path`, updating its stored
    /// `file_path`, `file_hash`, and `title` while keeping all existing annotations,
    /// Explicitly relinks an existing document to a replacement file chosen via
    /// the picker, updating `file_path`, `file_hash`, and `title` while keeping
    /// all existing annotations, bookmarks, and MindMap cards attached.
    ///
    /// Rejects format changes and hash collisions with independent documents or
    /// duplicates carrying user records. When a same-source unrecorded PDF
    /// duplicate holds a differing PDF layout and `duplicate_layout_choice` is
    /// `None`, returns `layout_conflict` without writing anything so the reader
    /// can choose which layout to keep (#214).
    pub fn relink_document(
        &mut self,
        document_id: &str,
        new_path: &Path,
    ) -> CoreResult<RelinkDocumentResult> {
        self.relink_document_with_layout_resolution(document_id, new_path, None)
    }

    /// Same as [`Self::relink_document`], with an optional snapshot-bound layout
    /// resolution for merging a same-source unrecorded PDF duplicate (#214).
    pub fn relink_document_with_layout_resolution(
        &mut self,
        document_id: &str,
        new_path: &Path,
        duplicate_layout_resolution: Option<&DuplicatePdfLayoutResolution>,
    ) -> CoreResult<RelinkDocumentResult> {
        let existing = self.get_document(document_id)?;
        let hashed = hash_document_for_relink_with_fingerprint(existing.format, new_path)?;
        match self.relink_document_with_hashed_file(
            document_id,
            new_path,
            &hashed,
            duplicate_layout_resolution,
            false,
        )? {
            RelinkCommitOutcome::Completed(result) => Ok(*result),
            RelinkCommitOutcome::NeedsOffLockContentVerification => {
                let reverified =
                    hash_document_for_relink_with_fingerprint(existing.format, new_path)?;
                if reverified != hashed {
                    return Err(file_changed_during_confirm_error());
                }
                match self.relink_document_with_hashed_file(
                    document_id,
                    new_path,
                    &hashed,
                    duplicate_layout_resolution,
                    true,
                )? {
                    RelinkCommitOutcome::Completed(result) => Ok(*result),
                    RelinkCommitOutcome::PathChanged
                    | RelinkCommitOutcome::NeedsOffLockContentVerification => {
                        Err(file_changed_during_confirm_error())
                    }
                }
            }
            RelinkCommitOutcome::PathChanged => Err(file_changed_during_confirm_error()),
        }
    }

    /// Commits a picker-selected document relink inside a transaction using a
    /// [`HashedFile`] computed outside the database lock.
    ///
    /// Performs ONLY O(1) metadata checks inside the lock (never reads file
    /// contents). When `content_reverified` is `false` and the file's `mtime`
    /// falls inside the coarse filesystem timestamp window, returns
    /// [`RelinkCommitOutcome::NeedsOffLockContentVerification`] with zero writes
    /// so the caller can release the DB lock and verify contents off-lock (#214).
    pub fn relink_document_with_hashed_file(
        &mut self,
        document_id: &str,
        new_path: &Path,
        hashed: &HashedFile,
        duplicate_layout_resolution: Option<&DuplicatePdfLayoutResolution>,
        content_reverified: bool,
    ) -> CoreResult<RelinkCommitOutcome> {
        let _publish_lease = self.acquire_publish_shared_lock()?;
        ensure_existing_regular_file(new_path)?;
        let tx = self.conn.transaction()?;
        let existing = get_document_in_conn(&tx, document_id)?;
        let _format = validate_relink_format(existing.format, new_path)?;
        if !verify_hashed_file_metadata_in_lock(new_path, hashed, content_reverified)? {
            return Ok(RelinkCommitOutcome::NeedsOffLockContentVerification);
        }
        let result = relink_document_in_conn(
            &tx,
            document_id,
            new_path,
            &hashed.hash,
            false,
            duplicate_layout_resolution,
        )?;
        if result.layout_conflict.is_none() {
            tx.commit()?;
        } else {
            drop(tx);
        }
        Ok(self.decorate_relink_outcome(RelinkCommitOutcome::Completed(Box::new(result))))
    }

    /// Confirms an in-place modification to a document's already-registered
    /// source file without re-validating its path extension, so symlink targets
    /// with missing or different extensions (e.g. `paper.pdf -> data.bin`) still
    /// confirm cleanly while preserving the document's registered id, format,
    /// and title (#227).
    pub fn confirm_relink_in_place(
        &mut self,
        document_id: &str,
    ) -> CoreResult<RelinkDocumentResult> {
        self.confirm_relink_in_place_with_layout_resolution(document_id, None)
    }

    /// Same as [`Self::confirm_relink_in_place`], with an optional snapshot-bound
    /// layout resolution for merging a same-source unrecorded PDF duplicate (#214).
    pub fn confirm_relink_in_place_with_layout_resolution(
        &mut self,
        document_id: &str,
        duplicate_layout_resolution: Option<&DuplicatePdfLayoutResolution>,
    ) -> CoreResult<RelinkDocumentResult> {
        let existing = self.get_document(document_id)?;
        if existing.path_detached_at.is_some() {
            return Err(detached_document_confirm_error());
        }
        let path = PathBuf::from(&existing.file_path);
        let hashed = hash_file_with_fingerprint(&path)?;
        match self.confirm_relink_in_place_with_hashed_file(
            document_id,
            &path,
            &hashed,
            duplicate_layout_resolution,
            false,
        )? {
            RelinkCommitOutcome::Completed(result) => Ok(*result),
            RelinkCommitOutcome::PathChanged => Err(CoreError::InvalidGraph(
                "document path changed while confirming updated file".to_owned(),
            )),
            RelinkCommitOutcome::NeedsOffLockContentVerification => {
                let reverified = hash_file_with_fingerprint(&path)?;
                if reverified != hashed {
                    return Err(file_changed_during_confirm_error());
                }
                match self.confirm_relink_in_place_with_hashed_file(
                    document_id,
                    &path,
                    &hashed,
                    duplicate_layout_resolution,
                    true,
                )? {
                    RelinkCommitOutcome::Completed(result) => Ok(*result),
                    RelinkCommitOutcome::PathChanged => Err(CoreError::InvalidGraph(
                        "document path changed while confirming updated file".to_owned(),
                    )),
                    RelinkCommitOutcome::NeedsOffLockContentVerification => {
                        Err(file_changed_during_confirm_error())
                    }
                }
            }
        }
    }

    /// Commits an in-place confirmation using a [`HashedFile`] computed outside
    /// the database lock.
    ///
    /// Performs ONLY O(1) metadata checks inside the lock (never reads file
    /// contents):
    /// - Returns [`RelinkCommitOutcome::PathChanged`] if `documents.file_path`
    ///   changed concurrently while hashing so the caller can reload and retry.
    /// - Returns [`RelinkCommitOutcome::NeedsOffLockContentVerification`] with
    ///   zero writes when `content_reverified` is `false` and the file's
    ///   `mtime` falls inside the coarse filesystem timestamp window so the
    ///   caller can release the DB lock and re-read off-lock.
    /// - Returns `Err(CoreError::InvalidGraph)` with zero writes if the on-disk
    ///   file at `expected_path` was replaced or modified (#214, #227).
    pub fn confirm_relink_in_place_with_hashed_file(
        &mut self,
        document_id: &str,
        expected_path: &Path,
        hashed: &HashedFile,
        duplicate_layout_resolution: Option<&DuplicatePdfLayoutResolution>,
        content_reverified: bool,
    ) -> CoreResult<RelinkCommitOutcome> {
        let _publish_lease = self.acquire_publish_shared_lock()?;
        let tx = self.conn.transaction()?;
        let current = get_document_in_conn(&tx, document_id)?;
        if current.path_detached_at.is_some() {
            return Err(detached_document_confirm_error());
        }
        if Path::new(&current.file_path) != expected_path {
            return Ok(RelinkCommitOutcome::PathChanged);
        }
        ensure_existing_regular_file(expected_path)?;
        if !verify_hashed_file_metadata_in_lock(expected_path, hashed, content_reverified)? {
            return Ok(RelinkCommitOutcome::NeedsOffLockContentVerification);
        }
        let result = relink_document_in_conn(
            &tx,
            document_id,
            expected_path,
            &hashed.hash,
            true,
            duplicate_layout_resolution,
        )?;
        if result.layout_conflict.is_none() {
            tx.commit()?;
        } else {
            drop(tx);
        }
        Ok(self.decorate_relink_outcome(RelinkCommitOutcome::Completed(Box::new(result))))
    }

    /// Registers the current changed file at `document_id`'s path as a separate
    /// document and detaches `document_id` from that path in one transaction (#234).
    ///
    /// Leaves the old document's highlights, notes, bookmarks, MindMap cards,
    /// and reading cursor untouched in Recent so it can still be relinked once
    /// its original file is found.
    pub fn open_as_new_document(
        &mut self,
        document_id: &str,
    ) -> CoreResult<OpenAsNewDocumentResult> {
        let existing = self.get_document(document_id)?;
        if existing.path_detached_at.is_some() {
            return Err(detached_document_confirm_error());
        }
        let path = PathBuf::from(&existing.file_path);
        if self.is_managed_path_blocked_for_access(&path)? {
            return Err(managed_path_blocked_error());
        }
        let hashed = hash_file_with_fingerprint(&path)?;
        match self.open_as_new_document_with_hashed_file(document_id, &path, &hashed, false)? {
            OpenAsNewCommitOutcome::Completed(result) => Ok(*result),
            OpenAsNewCommitOutcome::PathChanged => Err(CoreError::InvalidGraph(
                "document path changed while opening as a new document".to_owned(),
            )),
            OpenAsNewCommitOutcome::NeedsOffLockContentVerification => {
                if self.is_managed_path_blocked_for_access(&path)? {
                    return Err(managed_path_blocked_error());
                }
                let reverified = hash_file_with_fingerprint(&path)?;
                if reverified != hashed {
                    return Err(file_changed_during_confirm_error());
                }
                match self.open_as_new_document_with_hashed_file(
                    document_id,
                    &path,
                    &hashed,
                    true,
                )? {
                    OpenAsNewCommitOutcome::Completed(result) => Ok(*result),
                    OpenAsNewCommitOutcome::PathChanged => Err(CoreError::InvalidGraph(
                        "document path changed while opening as a new document".to_owned(),
                    )),
                    OpenAsNewCommitOutcome::NeedsOffLockContentVerification => {
                        Err(file_changed_during_confirm_error())
                    }
                }
            }
        }
    }

    /// Commits [`Self::open_as_new_document`] inside a transaction using a
    /// [`HashedFile`] computed outside the database lock (#234).
    ///
    /// Performs ONLY O(1) metadata checks inside the lock (never reads file
    /// contents), mirroring [`Self::confirm_relink_in_place_with_hashed_file`].
    pub fn open_as_new_document_with_hashed_file(
        &mut self,
        document_id: &str,
        expected_path: &Path,
        hashed: &HashedFile,
        content_reverified: bool,
    ) -> CoreResult<OpenAsNewCommitOutcome> {
        let _publish_lease = self.acquire_publish_shared_lock()?;
        if self.is_managed_path_blocked_for_access(expected_path)? {
            return Err(managed_path_blocked_error());
        }
        let tx = self.conn.transaction()?;
        let current = get_document_in_conn(&tx, document_id)?;
        if current.path_detached_at.is_some() {
            return Err(detached_document_confirm_error());
        }
        if Path::new(&current.file_path) != expected_path {
            return Ok(OpenAsNewCommitOutcome::PathChanged);
        }
        ensure_existing_regular_file(expected_path)?;
        if !verify_hashed_file_metadata_in_lock(expected_path, hashed, content_reverified)? {
            return Ok(OpenAsNewCommitOutcome::NeedsOffLockContentVerification);
        }
        let result = open_as_new_document_in_conn(&tx, document_id, expected_path, &hashed.hash)?;
        tx.commit()?;
        Ok(self.decorate_open_as_new_outcome(OpenAsNewCommitOutcome::Completed(Box::new(result))))
    }

    // ---- LAN Sync Import / Export ----------------------------------------

    /// Imports a verified document file published into the managed library
    /// without touching `last_opened_at` or clobbering healthy local records
    /// (ADR 0008, LS-06).
    ///
    /// - On insert: uses the sanitized peer `title` (never the SHA-256 filename
    ///   stem) and sets `last_opened_at = NULL`.
    /// - On hash match: repairs `file_path` only when the existing record's file
    ///   is missing on disk (rechecked under the transaction, preserving title,
    ///   format, cursor, bookmarks, annotations, and cards); leaves existing
    ///   on-disk records untouched (`AlreadyPresent`).
    /// - Resolves `file_hash UNIQUE` races cleanly to `AlreadyPresent`.
    pub fn import_document(
        &mut self,
        path: &Path,
        file_hash: &str,
        title: &str,
        format: DocumentFormat,
    ) -> CoreResult<ImportDocumentResult> {
        validate_file_hash(file_hash)?;
        let ext = path
            .extension()
            .and_then(|value| value.to_str())
            .unwrap_or_default();
        let _ = validate_extension(format, ext)?;
        let sanitized_title = sanitize_import_title(title, &ImportLimits::default());

        let tx = self
            .conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let result = import_document_in_conn(&tx, path, file_hash, &sanitized_title, format)?;
        tx.commit()?;
        Ok(self.decorate_import_result(result))
    }

    /// Reads privacy-filtered catalog metadata for a LAN sync session snapshot.
    /// Never returns `file_path` or `last_opened_at` (ADR 0008, T-14).
    pub fn export_catalog_books(&self) -> CoreResult<Vec<ExportCatalogBook>> {
        let mut statement = self.conn.prepare(
            "SELECT d.id, d.file_hash, d.title, d.format, d.file_path,
                    d.last_cursor_anchor IS NOT NULL,
                    (SELECT COUNT(*) FROM bookmarks b
                     WHERE b.document_id = d.id
                       AND b.deleted_at IS NULL
                       AND b.source_file_hash = d.file_hash)
             FROM documents d
             ORDER BY d.created_at, d.id",
        )?;
        let rows = statement
            .query_map([], |row| {
                let document_id: String = row.get(0)?;
                let file_hash: String = row.get(1)?;
                let title: String = row.get(2)?;
                let raw_format: String = row.get(3)?;
                let file_path: String = row.get(4)?;
                let has_position: bool = row.get(5)?;
                let bookmark_count: i64 = row.get(6)?;
                let format =
                    DocumentFormat::parse(&raw_format).map_err(|err| conversion_failure(3, err))?;
                let extension = validated_extension_for_export(format, Path::new(&file_path));
                Ok(ExportCatalogBook {
                    document_id,
                    file_hash,
                    title,
                    format,
                    extension,
                    has_position,
                    bookmark_count: u64::try_from(bookmark_count).unwrap_or(0),
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    /// Reads a document's saved reading position for LAN sync export.
    /// Never returns `file_path` or `last_opened_at` (ADR 0008, T-14).
    pub fn export_document_position(
        &self,
        document_id: &str,
    ) -> CoreResult<Option<ExportPosition>> {
        let row: Option<(Option<String>, Option<f64>)> = self
            .conn
            .query_row(
                "SELECT last_cursor_anchor, last_progress FROM documents WHERE id = ?1",
                [document_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        let Some((anchor_json, progress)) = row else {
            return Err(not_found("document", document_id));
        };
        let Some(anchor_json) = anchor_json else {
            return Ok(None);
        };
        let anchor: AnchorLocation = serde_json::from_str(&anchor_json)?;
        Ok(Some(ExportPosition { anchor, progress }))
    }

    /// Reads a document's bookmarks for LAN sync export.
    /// Never returns `file_path`, `last_opened_at`, or internal row IDs (ADR 0008, T-14).
    pub fn export_document_bookmarks(&self, document_id: &str) -> CoreResult<Vec<ExportBookmark>> {
        if !self.document_exists(document_id)? {
            return Err(not_found("document", document_id));
        }
        let mut statement = self.conn.prepare(
            "SELECT b.anchor_payload_json, b.label, b.created_at
             FROM bookmarks b
             JOIN documents d ON d.id = b.document_id
             WHERE b.document_id = ?1
               AND b.deleted_at IS NULL
               AND b.source_file_hash = d.file_hash
             ORDER BY b.created_at, b.id",
        )?;
        let rows = statement
            .query_map([document_id], |row| {
                Ok(ExportBookmark {
                    anchor: json_column(row, 0)?,
                    label: row.get(1)?,
                    created_at: row.get(2)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    // ---- Notebooks -------------------------------------------------------

    pub fn create_notebook(&self, title: &str) -> CoreResult<StudyNotebook> {
        let id = new_id();
        self.conn.execute(
            "INSERT INTO study_notebooks (id, title) VALUES (?1, ?2)",
            params![id, title],
        )?;
        self.get_notebook(&id)
    }

    pub fn list_notebooks(&self) -> CoreResult<Vec<StudyNotebook>> {
        let mut statement = self
            .conn
            .prepare(&format!("{NOTEBOOK_SELECT} ORDER BY created_at, id"))?;
        Ok(statement
            .query_map([], map_notebook)?
            .collect::<Result<_, _>>()?)
    }

    pub fn save_notebook_viewport(&self, notebook_id: &str, viewport: &Viewport) -> CoreResult<()> {
        let changed = self.conn.execute(
            "UPDATE study_notebooks SET viewport_json = ?2 WHERE id = ?1",
            params![notebook_id, serde_json::to_string(viewport)?],
        )?;
        expect_changed(changed, "notebook", notebook_id)
    }

    fn get_notebook(&self, notebook_id: &str) -> CoreResult<StudyNotebook> {
        self.conn
            .query_row(
                &format!("{NOTEBOOK_SELECT} WHERE id = ?1"),
                [notebook_id],
                map_notebook,
            )
            .optional()?
            .ok_or_else(|| not_found("notebook", notebook_id))
    }

    /// Loads everything needed to render a notebook.
    pub fn load_notebook_graph(&self, notebook_id: &str) -> CoreResult<NotebookGraph> {
        let notebook = self.get_notebook(notebook_id)?;

        let mut statement = self.conn.prepare(&format!(
            "{ANNOTATION_SELECT} WHERE notebook_id = ?1 AND deleted_at IS NULL ORDER BY created_at, id"
        ))?;
        let annotations = statement
            .query_map([notebook_id], map_annotation)?
            .collect::<Result<Vec<_>, _>>()?;

        let mut statement = self.conn.prepare(&format!(
            "{CARD_SELECT} WHERE notebook_id = ?1 ORDER BY created_at, id"
        ))?;
        let cards = statement
            .query_map([notebook_id], map_card)?
            .collect::<Result<Vec<_>, _>>()?
            .into_iter()
            .map(|card| self.with_annotation_ids(card))
            .collect::<CoreResult<Vec<_>>>()?;

        let mut statement = self.conn.prepare(&format!(
            "{NODE_SELECT} WHERE notebook_id = ?1 ORDER BY rowid"
        ))?;
        let nodes = statement
            .query_map([notebook_id], map_node)?
            .collect::<Result<Vec<_>, _>>()?;

        let mut statement = self.conn.prepare(&format!(
            "{EDGE_SELECT} WHERE notebook_id = ?1 ORDER BY rowid"
        ))?;
        let edges = statement
            .query_map([notebook_id], map_edge)?
            .collect::<Result<Vec<_>, _>>()?;

        Ok(NotebookGraph {
            notebook,
            annotations,
            cards,
            nodes,
            edges,
        })
    }

    // ---- Excerpts --------------------------------------------------------

    /// The "Excerpt to MindMap" write: annotation, card, join row, node and
    /// optional parent edge commit atomically, so a failure leaves no orphans.
    /// A capture is written first, under the new annotation's id, and removed
    /// again if the transaction does not commit.
    pub fn create_excerpt(&mut self, input: &CreateExcerptInput) -> CoreResult<CreatedExcerpt> {
        input.anchor.validate()?;
        let has_text = input
            .excerpt_text
            .as_deref()
            .is_some_and(|text| !text.trim().is_empty());
        if !has_text && input.excerpt_image_png.is_none() {
            return Err(CoreError::InvalidAnchor(
                "an excerpt needs text or a captured image".to_owned(),
            ));
        }
        let capture = input
            .excerpt_image_png
            .as_deref()
            .map(decode_capture)
            .transpose()?;

        let annotation_id = new_id();
        let image_path = match (&capture, &self.captures) {
            (Some(png), Some(store)) => Some(store.write(&annotation_id, png)?),
            (Some(_), None) => {
                return Err(CoreError::InvalidCapture(
                    "this database has no directory for captures".to_owned(),
                ));
            }
            (None, _) => None,
        };

        let result = self.insert_excerpt(input, &annotation_id, image_path.as_deref());
        if result.is_err()
            && let (Some(path), Some(store)) = (&image_path, &self.captures)
        {
            store.remove(path);
        }
        result
    }

    fn insert_excerpt(
        &mut self,
        input: &CreateExcerptInput,
        annotation_id: &str,
        image_path: Option<&str>,
    ) -> CoreResult<CreatedExcerpt> {
        let tx = self.conn.transaction()?;
        let source_file_hash = check_anchor_matches_document(
            &tx,
            &input.document_id,
            &input.anchor,
            input.expected_file_hash.as_deref(),
        )?;
        if let Some(parent_id) = &input.parent_node_id {
            check_node_in_notebook(&tx, parent_id, &input.notebook_id)?;
        }

        let anchor_type = input.anchor.format().as_str();
        let location_label = normalize_location_label(input.location_label.as_deref());
        tx.execute(
            "INSERT INTO annotations (id, document_id, notebook_id, anchor_type,
                 anchor_payload_json, excerpt_text, excerpt_image_path, color, location_label,
                 source_file_hash)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
            params![
                annotation_id,
                input.document_id,
                input.notebook_id,
                anchor_type,
                serde_json::to_string(&input.anchor)?,
                input.excerpt_text,
                image_path,
                input.color,
                location_label,
                source_file_hash,
            ],
        )?;

        let card_id = new_id();
        tx.execute(
            "INSERT INTO note_cards (id, notebook_id, title, origin) VALUES (?1, ?2, ?3, ?4)",
            params![
                card_id,
                input.notebook_id,
                card_title(input.excerpt_text.as_deref(), location_label.as_deref()),
                CardOrigin::Excerpt.as_str(),
            ],
        )?;
        tx.execute(
            "INSERT INTO card_annotations (card_id, annotation_id) VALUES (?1, ?2)",
            params![card_id, annotation_id],
        )?;

        let node_id = new_id();
        tx.execute(
            "INSERT INTO mindmap_nodes (id, notebook_id, card_id, parent_node_id, pos_x, pos_y)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                node_id,
                input.notebook_id,
                card_id,
                input.parent_node_id,
                input.pos_x,
                input.pos_y
            ],
        )?;

        let edge = match &input.parent_node_id {
            Some(parent_id) => Some(insert_edge(
                &tx,
                &input.notebook_id,
                parent_id,
                &node_id,
                None,
            )?),
            None => None,
        };

        let annotation = tx.query_row(
            &format!("{ANNOTATION_SELECT} WHERE id = ?1"),
            [annotation_id],
            map_annotation,
        )?;
        let mut card = tx.query_row(
            &format!("{CARD_SELECT} WHERE id = ?1"),
            [&card_id],
            map_card,
        )?;
        card.annotation_ids = vec![annotation_id.to_owned()];
        let node = tx.query_row(
            &format!("{NODE_SELECT} WHERE id = ?1"),
            [&node_id],
            map_node,
        )?;

        tx.commit()?;
        Ok(CreatedExcerpt {
            annotation,
            card,
            node,
            edge,
        })
    }

    /// Creates a `NoteCard`, `card_annotations` link, `MindMapNode`, and optional
    /// parent edge for an existing highlight or underline in one transaction (#124).
    ///
    /// Titles the card from the annotation's text (falling back to capture/note
    /// titles) and seeds `markdown_notes` from the highlight's note. Rejects
    /// missing/soft-deleted annotations, cross-notebook requests, invalid parent
    /// nodes, non-finite coordinates, and annotations that already back a card.
    pub fn create_card_for_annotation(
        &mut self,
        input: &CreateCardForAnnotationInput,
    ) -> CoreResult<CreatedCard> {
        if !input.pos_x.is_finite() || !input.pos_y.is_finite() {
            return Err(CoreError::InvalidGraph(
                "node position must be finite".to_owned(),
            ));
        }

        let tx = self.conn.transaction()?;
        check_notebook_exists(&tx, &input.notebook_id)?;

        let annotation = tx
            .query_row(
                &format!("{ANNOTATION_SELECT} WHERE id = ?1 AND deleted_at IS NULL"),
                [&input.annotation_id],
                map_annotation,
            )
            .optional()?
            .ok_or_else(|| not_found("annotation", &input.annotation_id))?;

        if annotation.notebook_id != input.notebook_id {
            return Err(CoreError::InvalidGraph(format!(
                "annotation {} belongs to another notebook",
                input.annotation_id
            )));
        }

        let existing_card: Option<String> = tx
            .query_row(
                "SELECT card_id FROM card_annotations WHERE annotation_id = ?1 LIMIT 1",
                [&input.annotation_id],
                |row| row.get(0),
            )
            .optional()?;
        if existing_card.is_some() {
            return Err(CoreError::InvalidGraph(format!(
                "annotation {} already backs a card",
                input.annotation_id
            )));
        }

        if let Some(parent_id) = &input.parent_node_id {
            check_node_in_notebook(&tx, parent_id, &input.notebook_id)?;
        }

        let title = card_title_for_annotation(
            annotation.excerpt_text.as_deref(),
            annotation.excerpt_image_path.is_some(),
            annotation.note.as_deref(),
            annotation.location_label.as_deref(),
        );
        let markdown_notes = annotation.note.as_deref().map(str::trim).unwrap_or("");

        let card_id = new_id();
        tx.execute(
            "INSERT INTO note_cards (id, notebook_id, title, markdown_notes, origin)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![
                card_id,
                input.notebook_id,
                title,
                markdown_notes,
                CardOrigin::Excerpt.as_str(),
            ],
        )?;
        tx.execute(
            "INSERT INTO card_annotations (card_id, annotation_id) VALUES (?1, ?2)",
            params![card_id, annotation.id],
        )?;

        let (node, edge) = insert_card_node(
            &tx,
            &input.notebook_id,
            &card_id,
            input.parent_node_id.as_deref(),
            input.pos_x,
            input.pos_y,
        )?;

        let mut card = tx.query_row(
            &format!("{CARD_SELECT} WHERE id = ?1"),
            [&card_id],
            map_card,
        )?;
        card.annotation_ids = vec![annotation.id];

        tx.commit()?;
        Ok(CreatedCard { card, node, edge })
    }

    /// Creates a reader-authored `NoteCard` (`origin = 'own'`), its `MindMapNode`,
    /// and any parent edge in one transaction (#186).
    ///
    /// Rejects blank titles, non-finite coordinates, unknown notebooks, and
    /// missing or cross-notebook parent nodes.
    pub fn create_card(&mut self, input: &CreateCardInput) -> CoreResult<CreatedCard> {
        if !input.pos_x.is_finite() || !input.pos_y.is_finite() {
            return Err(CoreError::InvalidGraph(
                "node position must be finite".to_owned(),
            ));
        }
        let title = input.title.trim();
        if title.is_empty() {
            return Err(CoreError::InvalidGraph(
                "card title cannot be empty".to_owned(),
            ));
        }

        let tx = self.conn.transaction()?;
        check_notebook_exists(&tx, &input.notebook_id)?;
        if let Some(parent_id) = &input.parent_node_id {
            check_node_in_notebook(&tx, parent_id, &input.notebook_id)?;
        }

        let card_id = new_id();
        tx.execute(
            "INSERT INTO note_cards (id, notebook_id, title, origin) VALUES (?1, ?2, ?3, ?4)",
            params![card_id, input.notebook_id, title, CardOrigin::Own.as_str()],
        )?;

        let (node, edge) = insert_card_node(
            &tx,
            &input.notebook_id,
            &card_id,
            input.parent_node_id.as_deref(),
            input.pos_x,
            input.pos_y,
        )?;

        let card = tx.query_row(
            &format!("{CARD_SELECT} WHERE id = ?1"),
            [&card_id],
            map_card,
        )?;

        tx.commit()?;
        Ok(CreatedCard { card, node, edge })
    }

    /// Creates an independent highlight or note inside `input.document_id`
    /// without generating a `NoteCard` or `MindMapNode`.
    pub fn create_annotation(&mut self, input: &CreateAnnotationInput) -> CoreResult<Annotation> {
        input.anchor.validate()?;
        if input.color.trim().is_empty() {
            return Err(CoreError::InvalidAnchor(
                "an annotation needs a highlight color".to_owned(),
            ));
        }
        let has_text = input
            .excerpt_text
            .as_deref()
            .is_some_and(|text| !text.trim().is_empty());
        let has_note = input
            .note
            .as_deref()
            .is_some_and(|note| !note.trim().is_empty());
        if !has_text && input.excerpt_image_png.is_none() && !has_note {
            return Err(CoreError::InvalidAnchor(
                "an annotation needs selected text, a note, or a captured image".to_owned(),
            ));
        }
        let capture = input
            .excerpt_image_png
            .as_deref()
            .map(decode_capture)
            .transpose()?;

        let annotation_id = new_id();
        let image_path = match (&capture, &self.captures) {
            (Some(png), Some(store)) => Some(store.write(&annotation_id, png)?),
            (Some(_), None) => {
                return Err(CoreError::InvalidCapture(
                    "this database has no directory for captures".to_owned(),
                ));
            }
            (None, _) => None,
        };

        let result =
            self.insert_independent_annotation(input, &annotation_id, image_path.as_deref());
        if result.is_err()
            && let (Some(path), Some(store)) = (&image_path, &self.captures)
        {
            store.remove(path);
        }
        result
    }

    fn insert_independent_annotation(
        &mut self,
        input: &CreateAnnotationInput,
        annotation_id: &str,
        image_path: Option<&str>,
    ) -> CoreResult<Annotation> {
        let tx = self.conn.transaction()?;
        let source_file_hash = check_anchor_matches_document(
            &tx,
            &input.document_id,
            &input.anchor,
            input.expected_file_hash.as_deref(),
        )?;
        check_notebook_exists(&tx, &input.notebook_id)?;

        let normalized_note = input
            .note
            .as_deref()
            .map(str::trim)
            .filter(|note| !note.is_empty());
        let location_label = normalize_location_label(input.location_label.as_deref());
        let anchor_type = input.anchor.format().as_str();
        tx.execute(
            "INSERT INTO annotations (id, document_id, notebook_id, anchor_type,
                 anchor_payload_json, excerpt_text, excerpt_image_path, note, color, style,
                 location_label, source_file_hash)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
            params![
                annotation_id,
                input.document_id,
                input.notebook_id,
                anchor_type,
                serde_json::to_string(&input.anchor)?,
                input.excerpt_text,
                image_path,
                normalized_note,
                input.color.trim(),
                input.style.as_str(),
                location_label,
                source_file_hash,
            ],
        )?;

        let annotation = tx.query_row(
            &format!("{ANNOTATION_SELECT} WHERE id = ?1"),
            [annotation_id],
            map_annotation,
        )?;
        tx.commit()?;
        Ok(annotation)
    }

    /// Updates an annotation's inline `note` and/or highlight `color`.
    /// When `patch.note` is `Some("")` or whitespace-only, `note` is cleared to `NULL`.
    pub fn update_annotation(
        &self,
        annotation_id: &str,
        patch: &AnnotationPatch,
    ) -> CoreResult<Annotation> {
        if let Some(color) = &patch.color
            && color.trim().is_empty()
        {
            return Err(CoreError::InvalidAnchor(
                "an annotation needs a highlight color".to_owned(),
            ));
        }
        let update_note = patch.note.is_some();
        let next_note = patch
            .note
            .as_deref()
            .map(str::trim)
            .filter(|note| !note.is_empty());
        let next_color = patch.color.as_deref().map(str::trim);
        let next_style = patch.style.map(AnnotationStyle::as_str);

        let changed = self.conn.execute(
            "UPDATE annotations SET
                 note = CASE WHEN ?2 THEN ?3 ELSE note END,
                 color = COALESCE(?4, color),
                 style = COALESCE(?5, style)
             WHERE id = ?1 AND deleted_at IS NULL",
            params![
                annotation_id,
                update_note,
                next_note,
                next_color,
                next_style
            ],
        )?;
        expect_changed(changed, "annotation", annotation_id)?;
        Ok(self.conn.query_row(
            &format!("{ANNOTATION_SELECT} WHERE id = ?1"),
            [annotation_id],
            map_annotation,
        )?)
    }

    /// Re-anchors an annotation onto a new location in its updated source file,
    /// recording the document's current `file_hash` so it is no longer flagged
    /// for review (#181). Rejects stale writes if the document changed again.
    pub fn reanchor_annotation(
        &mut self,
        input: &ReanchorAnnotationInput,
    ) -> CoreResult<Annotation> {
        input.anchor.validate()?;
        let tx = self.conn.transaction()?;
        let document_id: String = tx
            .query_row(
                "SELECT document_id FROM annotations WHERE id = ?1 AND deleted_at IS NULL",
                [&input.annotation_id],
                |row| row.get(0),
            )
            .optional()?
            .ok_or_else(|| not_found("annotation", &input.annotation_id))?;
        let current_hash = check_anchor_matches_document(
            &tx,
            &document_id,
            &input.anchor,
            Some(&input.expected_file_hash),
        )?;
        let anchor_type = input.anchor.format().as_str();
        let anchor_json = serde_json::to_string(&input.anchor)?;
        let location_label = normalize_location_label(input.location_label.as_deref());
        let next_excerpt_text = match input.excerpt_text.as_deref() {
            Some(text) if text.trim().is_empty() => {
                return Err(CoreError::InvalidAnchor(
                    "re-anchored excerpt text cannot be blank".into(),
                ));
            }
            Some(text) => Some(text),
            None => None,
        };
        let changed = if let Some(excerpt_text) = next_excerpt_text {
            tx.execute(
                "UPDATE annotations SET
                     anchor_type = ?2,
                     anchor_payload_json = ?3,
                     location_label = ?4,
                     source_file_hash = ?5,
                     excerpt_text = ?6
                 WHERE id = ?1 AND deleted_at IS NULL",
                params![
                    input.annotation_id,
                    anchor_type,
                    anchor_json,
                    location_label,
                    current_hash,
                    excerpt_text,
                ],
            )?
        } else {
            tx.execute(
                "UPDATE annotations SET
                     anchor_type = ?2,
                     anchor_payload_json = ?3,
                     location_label = ?4,
                     source_file_hash = ?5
                 WHERE id = ?1 AND deleted_at IS NULL",
                params![
                    input.annotation_id,
                    anchor_type,
                    anchor_json,
                    location_label,
                    current_hash,
                ],
            )?
        };
        expect_changed(changed, "annotation", &input.annotation_id)?;
        let annotation = tx.query_row(
            &format!("{ANNOTATION_SELECT} WHERE id = ?1"),
            [&input.annotation_id],
            map_annotation,
        )?;
        tx.commit()?;
        Ok(annotation)
    }

    /// Deletes an annotation as the reader sees it. The row, its `card_annotations`
    /// links, and its capture stay until the next launch, so `restore_annotation`
    /// can undo this exactly; meanwhile every read skips it, and its cards no
    /// longer list it. Cards and nodes are never deleted with it.
    pub fn delete_annotation(&mut self, annotation_id: &str) -> CoreResult<()> {
        let changed = self.conn.execute(
            "UPDATE annotations SET deleted_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
             WHERE id = ?1 AND deleted_at IS NULL",
            [annotation_id],
        )?;
        expect_changed(changed, "annotation", annotation_id)
    }

    /// Undoes `delete_annotation`: the annotation returns with its id, capture, and
    /// card links, and the cards are returned as they now read.
    pub fn restore_annotation(&mut self, annotation_id: &str) -> CoreResult<RestoredAnnotation> {
        let tx = self.conn.transaction()?;
        let changed = tx.execute(
            "UPDATE annotations SET deleted_at = NULL WHERE id = ?1 AND deleted_at IS NOT NULL",
            [annotation_id],
        )?;
        expect_changed(changed, "deleted annotation", annotation_id)?;
        let annotation = tx.query_row(
            &format!("{ANNOTATION_SELECT} WHERE id = ?1"),
            [annotation_id],
            map_annotation,
        )?;
        let card_ids = {
            let mut statement = tx.prepare(
                "SELECT card_id FROM card_annotations WHERE annotation_id = ?1 ORDER BY card_id",
            )?;
            statement
                .query_map([annotation_id], |row| row.get::<_, String>(0))?
                .collect::<Result<Vec<_>, _>>()?
        };
        tx.commit()?;

        let cards = card_ids
            .iter()
            .map(|card_id| {
                let card = self.conn.query_row(
                    &format!("{CARD_SELECT} WHERE id = ?1"),
                    [card_id],
                    map_card,
                )?;
                self.with_annotation_ids(card)
            })
            .collect::<CoreResult<Vec<_>>>()?;
        Ok(RestoredAnnotation { annotation, cards })
    }

    /// Removes annotations deleted in an earlier session, with their links and
    /// captures. Files go only after the rows commit, so a failure never leaves a
    /// row pointing at a missing capture.
    fn purge_deleted_annotations(&mut self) -> CoreResult<()> {
        let tx = self.conn.transaction()?;
        let image_paths = {
            let mut statement = tx.prepare(
                "SELECT excerpt_image_path FROM annotations
                 WHERE deleted_at IS NOT NULL AND excerpt_image_path IS NOT NULL",
            )?;
            statement
                .query_map([], |row| row.get::<_, String>(0))?
                .collect::<Result<Vec<_>, _>>()?
        };
        tx.execute("DELETE FROM annotations WHERE deleted_at IS NOT NULL", [])?;
        tx.execute("DELETE FROM bookmarks WHERE deleted_at IS NOT NULL", [])?;
        tx.commit()?;
        if let Some(store) = &self.captures {
            for path in &image_paths {
                store.remove(path);
            }
        }
        Ok(())
    }

    /// Absolute path of an annotation's capture, or `None` if it has no image.
    pub fn capture_path(&self, annotation_id: &str) -> CoreResult<Option<PathBuf>> {
        let stored: Option<String> = self
            .conn
            .query_row(
                "SELECT excerpt_image_path FROM annotations
                 WHERE id = ?1 AND deleted_at IS NULL",
                [annotation_id],
                |row| row.get(0),
            )
            .optional()?
            .ok_or_else(|| not_found("annotation", annotation_id))?;
        Ok(match (stored, &self.captures) {
            (Some(path), Some(store)) => Some(store.resolve(&path)),
            _ => None,
        })
    }

    // ---- Cards -----------------------------------------------------------

    pub fn update_card(&self, card_id: &str, patch: &CardPatch) -> CoreResult<NoteCard> {
        let tags_json = patch.tags.as_ref().map(serde_json::to_string).transpose()?;
        let changed = self.conn.execute(
            "UPDATE note_cards SET
                 title = COALESCE(?2, title),
                 markdown_notes = COALESCE(?3, markdown_notes),
                 tags_json = COALESCE(?4, tags_json)
             WHERE id = ?1",
            params![card_id, patch.title, patch.markdown_notes, tags_json],
        )?;
        expect_changed(changed, "card", card_id)?;
        let card =
            self.conn
                .query_row(&format!("{CARD_SELECT} WHERE id = ?1"), [card_id], map_card)?;
        self.with_annotation_ids(card)
    }

    fn with_annotation_ids(&self, mut card: NoteCard) -> CoreResult<NoteCard> {
        let mut statement = self.conn.prepare_cached(
            "SELECT ca.annotation_id FROM card_annotations ca
             JOIN annotations a ON a.id = ca.annotation_id
             WHERE ca.card_id = ?1 AND a.deleted_at IS NULL ORDER BY a.created_at, a.id",
        )?;
        card.annotation_ids = statement
            .query_map([&card.id], |row| row.get(0))?
            .collect::<Result<_, _>>()?;
        Ok(card)
    }

    /// Removes a card, its MindMap node(s), its `card_annotations` links, and all
    /// edges touching those nodes in one transaction. Child nodes are re-rooted
    /// (`parent_node_id = NULL`), never deleted, and source highlights stay in the
    /// reader. An ephemeral snapshot is saved for session Undo (`restore_card`).
    pub fn delete_card(&mut self, card_id: &str) -> CoreResult<DeletedCard> {
        let tx = self.conn.transaction()?;
        let card = tx
            .query_row(&format!("{CARD_SELECT} WHERE id = ?1"), [card_id], map_card)
            .optional()?
            .ok_or_else(|| not_found("card", card_id))?;

        let raw_annotation_ids = {
            let mut stmt = tx.prepare(
                "SELECT annotation_id FROM card_annotations
                 WHERE card_id = ?1 ORDER BY annotation_id",
            )?;
            stmt.query_map([card_id], |row| row.get::<_, String>(0))?
                .collect::<Result<Vec<_>, _>>()?
        };

        let nodes = {
            let mut stmt = tx.prepare(&format!("{NODE_SELECT} WHERE card_id = ?1 ORDER BY id"))?;
            stmt.query_map([card_id], map_node)?
                .collect::<Result<Vec<_>, _>>()?
        };
        let node_ids: Vec<String> = nodes.iter().map(|node| node.id.clone()).collect();
        let node_id_set: HashSet<&str> = node_ids.iter().map(String::as_str).collect();

        let mut child_parent_links = Vec::new();
        let mut rerooted_child_node_ids = Vec::new();
        for node_id in &node_ids {
            let mut stmt =
                tx.prepare("SELECT id FROM mindmap_nodes WHERE parent_node_id = ?1 ORDER BY id")?;
            let children = stmt
                .query_map([node_id], |row| row.get::<_, String>(0))?
                .collect::<Result<Vec<_>, _>>()?;
            for child_id in children {
                if !node_id_set.contains(child_id.as_str()) {
                    rerooted_child_node_ids.push(child_id.clone());
                }
                child_parent_links.push((child_id, node_id.clone()));
            }
        }
        rerooted_child_node_ids.sort();
        rerooted_child_node_ids.dedup();

        let mut edges = Vec::new();
        let mut seen_edges = HashSet::new();
        for node_id in &node_ids {
            let mut stmt = tx.prepare(&format!(
                "{EDGE_SELECT} WHERE source_node_id = ?1 OR target_node_id = ?1 ORDER BY id"
            ))?;
            let connected = stmt
                .query_map([node_id], map_edge)?
                .collect::<Result<Vec<_>, _>>()?;
            for edge in connected {
                if seen_edges.insert(edge.id.clone()) {
                    edges.push(edge);
                }
            }
        }
        edges.sort_by(|a, b| a.id.cmp(&b.id));
        let edge_ids: Vec<String> = edges.iter().map(|edge| edge.id.clone()).collect();

        let snapshot = DeletedCardSnapshot {
            card,
            raw_annotation_ids,
            nodes,
            edges,
            child_parent_links,
        };
        let snapshot_json = serde_json::to_string(&snapshot)?;
        tx.execute(
            "INSERT OR REPLACE INTO deleted_card_snapshots (card_id, snapshot_json)
             VALUES (?1, ?2)",
            params![card_id, snapshot_json],
        )?;

        // Cascades `card_annotations`, `mindmap_nodes`, and `mindmap_edges`, and sets
        // `parent_node_id = NULL` on child nodes atomically inside this transaction.
        let changed = tx.execute("DELETE FROM note_cards WHERE id = ?1", [card_id])?;
        expect_changed(changed, "card", card_id)?;
        tx.commit()?;

        Ok(DeletedCard {
            card_id: card_id.to_owned(),
            node_ids,
            edge_ids,
            rerooted_child_node_ids,
        })
    }

    /// Undoes `delete_card` within the same session: restores the card, its notes,
    /// tags, surviving annotation links, node(s) with position and parent, surviving
    /// edges, and re-attaches re-rooted child nodes.
    pub fn restore_card(&mut self, card_id: &str) -> CoreResult<RestoredCard> {
        let tx = self.conn.transaction()?;
        let snapshot: DeletedCardSnapshot = tx
            .query_row(
                "SELECT snapshot_json FROM deleted_card_snapshots WHERE card_id = ?1",
                [card_id],
                |row| json_column(row, 0),
            )
            .optional()?
            .ok_or_else(|| not_found("deleted card", card_id))?;

        check_notebook_exists(&tx, &snapshot.card.notebook_id)?;

        let tags_json = serde_json::to_string(&snapshot.card.tags)?;
        tx.execute(
            "INSERT INTO note_cards
                 (id, notebook_id, title, markdown_notes, tags_json, origin, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                snapshot.card.id,
                snapshot.card.notebook_id,
                snapshot.card.title,
                snapshot.card.markdown_notes,
                tags_json,
                snapshot.card.origin.as_str(),
                snapshot.card.created_at,
            ],
        )?;

        for annotation_id in &snapshot.raw_annotation_ids {
            let exists: Option<String> = tx
                .query_row(
                    "SELECT id FROM annotations WHERE id = ?1",
                    [annotation_id],
                    |row| row.get(0),
                )
                .optional()?;
            if exists.is_some() {
                tx.execute(
                    "INSERT OR IGNORE INTO card_annotations (card_id, annotation_id)
                     VALUES (?1, ?2)",
                    params![snapshot.card.id, annotation_id],
                )?;
            }
        }

        // Insert nodes with NULL parent first so multi-node parent references resolve
        // regardless of order, then restore parent links that still exist.
        for node in &snapshot.nodes {
            let style_json = node.style.as_ref().map(serde_json::to_string).transpose()?;
            tx.execute(
                "INSERT INTO mindmap_nodes
                     (id, notebook_id, card_id, parent_node_id, pos_x, pos_y, is_collapsed, style_json)
                 VALUES (?1, ?2, ?3, NULL, ?4, ?5, ?6, ?7)",
                params![
                    node.id,
                    node.notebook_id,
                    node.card_id,
                    node.pos_x,
                    node.pos_y,
                    node.is_collapsed,
                    style_json,
                ],
            )?;
        }
        for node in &snapshot.nodes {
            if let Some(parent_id) = &node.parent_node_id {
                let parent_exists: Option<String> = tx
                    .query_row(
                        "SELECT id FROM mindmap_nodes WHERE id = ?1",
                        [parent_id],
                        |row| row.get(0),
                    )
                    .optional()?;
                if parent_exists.is_some() {
                    tx.execute(
                        "UPDATE mindmap_nodes SET parent_node_id = ?2 WHERE id = ?1",
                        params![node.id, parent_id],
                    )?;
                }
            }
        }

        let mut reparented_children = Vec::new();
        for (child_id, parent_id) in &snapshot.child_parent_links {
            let changed = tx.execute(
                "UPDATE mindmap_nodes SET parent_node_id = ?2
                 WHERE id = ?1 AND parent_node_id IS NULL",
                params![child_id, parent_id],
            )?;
            if changed > 0 {
                let child = tx.query_row(
                    &format!("{NODE_SELECT} WHERE id = ?1"),
                    [child_id],
                    map_node,
                )?;
                reparented_children.push(child);
            }
        }

        let mut edges = Vec::new();
        for edge in &snapshot.edges {
            let endpoints_exist: i64 = tx.query_row(
                "SELECT COUNT(*) FROM mindmap_nodes WHERE id IN (?1, ?2)",
                params![edge.source_node_id, edge.target_node_id],
                |row| row.get(0),
            )?;
            if endpoints_exist == 2 {
                let inserted = tx.execute(
                    "INSERT OR IGNORE INTO mindmap_edges
                         (id, notebook_id, source_node_id, target_node_id, label)
                     VALUES (?1, ?2, ?3, ?4, ?5)",
                    params![
                        edge.id,
                        edge.notebook_id,
                        edge.source_node_id,
                        edge.target_node_id,
                        edge.label,
                    ],
                )?;
                if inserted > 0 {
                    edges.push(edge.clone());
                }
            }
        }

        tx.execute(
            "DELETE FROM deleted_card_snapshots WHERE card_id = ?1",
            [card_id],
        )?;

        let restored_nodes = {
            let mut stmt = tx.prepare(&format!("{NODE_SELECT} WHERE card_id = ?1 ORDER BY id"))?;
            stmt.query_map([card_id], map_node)?
                .collect::<Result<Vec<_>, _>>()?
        };
        let raw_card =
            tx.query_row(&format!("{CARD_SELECT} WHERE id = ?1"), [card_id], map_card)?;
        tx.commit()?;

        let card = self.with_annotation_ids(raw_card)?;
        Ok(RestoredCard {
            card,
            nodes: restored_nodes,
            edges,
            reparented_children,
        })
    }

    fn purge_deleted_card_snapshots(&mut self) -> CoreResult<()> {
        self.conn
            .execute("DELETE FROM deleted_card_snapshots", [])?;
        Ok(())
    }

    fn purge_deleted_edge_snapshots(&mut self) -> CoreResult<()> {
        self.conn
            .execute("DELETE FROM deleted_edge_snapshots", [])?;
        Ok(())
    }

    // ---- Graph -----------------------------------------------------------

    pub fn update_node_layout(&self, node_id: &str, patch: &NodeLayoutPatch) -> CoreResult<()> {
        let changed = self.conn.execute(
            "UPDATE mindmap_nodes SET pos_x = ?2, pos_y = ?3, is_collapsed = ?4 WHERE id = ?1",
            params![node_id, patch.pos_x, patch.pos_y, patch.is_collapsed],
        )?;
        expect_changed(changed, "node", node_id)
    }

    pub fn create_edge(
        &mut self,
        notebook_id: &str,
        source_node_id: &str,
        target_node_id: &str,
        label: Option<&str>,
    ) -> CoreResult<MindMapEdge> {
        if source_node_id == target_node_id {
            return Err(CoreError::InvalidGraph(
                "a node cannot link to itself".to_owned(),
            ));
        }
        let tx = self.conn.transaction()?;
        check_node_in_notebook(&tx, source_node_id, notebook_id)?;
        check_node_in_notebook(&tx, target_node_id, notebook_id)?;
        let edge = insert_edge(&tx, notebook_id, source_node_id, target_node_id, label)?;
        tx.commit()?;
        Ok(edge)
    }

    /// Removes an edge and saves an ephemeral snapshot for session Undo (`restore_edge`).
    /// When the edge represents a parent → child nesting link (`target.parent_node_id == source`),
    /// clears the child's `parent_node_id` in the same transaction so the stored hierarchy
    /// matches the canvas (#127, #183).
    pub fn delete_edge(&mut self, edge_id: &str) -> CoreResult<DeletedEdge> {
        let tx = self.conn.transaction()?;
        let edge = tx
            .query_row(&format!("{EDGE_SELECT} WHERE id = ?1"), [edge_id], map_edge)
            .optional()?
            .ok_or_else(|| not_found("edge", edge_id))?;

        let cleared = tx.execute(
            "UPDATE mindmap_nodes SET parent_node_id = NULL
             WHERE id = ?1 AND parent_node_id = ?2",
            params![edge.target_node_id, edge.source_node_id],
        )?;
        let cleared_parent = cleared > 0;

        let snapshot = DeletedEdgeSnapshot {
            edge: edge.clone(),
            cleared_parent,
        };
        let snapshot_json = serde_json::to_string(&snapshot)?;
        tx.execute(
            "INSERT OR REPLACE INTO deleted_edge_snapshots (edge_id, snapshot_json)
             VALUES (?1, ?2)",
            params![edge_id, snapshot_json],
        )?;

        let changed = tx.execute("DELETE FROM mindmap_edges WHERE id = ?1", [edge_id])?;
        expect_changed(changed, "edge", edge_id)?;
        tx.commit()?;

        Ok(DeletedEdge {
            edge_id: edge.id,
            unnested_node_id: cleared_parent.then_some(edge.target_node_id),
        })
    }

    /// Undoes `delete_edge` within the same session: restores the edge with its
    /// original id and endpoints (or reuses an existing edge with the same
    /// direction if the reader already re-linked the pair), re-attaches
    /// `parent_node_id` if deleting this edge unnested the child and the child
    /// still has no parent, and consumes the snapshot (#183).
    pub fn restore_edge(&mut self, edge_id: &str) -> CoreResult<RestoredEdge> {
        let tx = self.conn.transaction()?;
        let snapshot: DeletedEdgeSnapshot = tx
            .query_row(
                "SELECT snapshot_json FROM deleted_edge_snapshots WHERE edge_id = ?1",
                [edge_id],
                |row| json_column(row, 0),
            )
            .optional()?
            .ok_or_else(|| not_found("deleted edge", edge_id))?;

        check_notebook_exists(&tx, &snapshot.edge.notebook_id)?;
        check_node_in_notebook(
            &tx,
            &snapshot.edge.source_node_id,
            &snapshot.edge.notebook_id,
        )?;
        check_node_in_notebook(
            &tx,
            &snapshot.edge.target_node_id,
            &snapshot.edge.notebook_id,
        )?;

        let existing_edge = tx
            .query_row(
                &format!("{EDGE_SELECT} WHERE source_node_id = ?1 AND target_node_id = ?2"),
                params![snapshot.edge.source_node_id, snapshot.edge.target_node_id],
                map_edge,
            )
            .optional()?;

        let retained_edge = match existing_edge {
            Some(existing) => existing,
            None => {
                tx.execute(
                    "INSERT INTO mindmap_edges
                         (id, notebook_id, source_node_id, target_node_id, label)
                     VALUES (?1, ?2, ?3, ?4, ?5)",
                    params![
                        snapshot.edge.id,
                        snapshot.edge.notebook_id,
                        snapshot.edge.source_node_id,
                        snapshot.edge.target_node_id,
                        snapshot.edge.label,
                    ],
                )?;
                snapshot.edge
            }
        };

        let reparented_node = if snapshot.cleared_parent {
            let changed = tx.execute(
                "UPDATE mindmap_nodes SET parent_node_id = ?2
                 WHERE id = ?1 AND parent_node_id IS NULL",
                params![retained_edge.target_node_id, retained_edge.source_node_id],
            )?;
            if changed > 0 {
                Some(tx.query_row(
                    &format!("{NODE_SELECT} WHERE id = ?1"),
                    [&retained_edge.target_node_id],
                    map_node,
                )?)
            } else {
                None
            }
        } else {
            None
        };

        tx.execute(
            "DELETE FROM deleted_edge_snapshots WHERE edge_id = ?1",
            [edge_id],
        )?;
        tx.commit()?;

        Ok(RestoredEdge {
            edge: retained_edge,
            reparented_node,
        })
    }

    // ---- Reading Preferences ---------------------------------------------

    pub fn get_reading_preferences(&self) -> CoreResult<ReadingPreferences> {
        let stored: Option<serde_json::Value> = self
            .conn
            .query_row(
                "SELECT preferences_json FROM reading_preferences WHERE id = 1",
                [],
                |row| json_column(row, 0),
            )
            .optional()?;
        match stored {
            Some(stored) => Ok(reading_preferences_from_stored(stored)?),
            None => Ok(ReadingPreferences::default()),
        }
    }

    pub fn save_reading_preferences(
        &self,
        preferences: &ReadingPreferences,
    ) -> CoreResult<ReadingPreferences> {
        preferences.validate()?;
        let json = serde_json::to_string(preferences)?;
        self.conn.execute(
            "INSERT INTO reading_preferences (id, preferences_json, updated_at)
             VALUES (1, ?1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
             ON CONFLICT (id) DO UPDATE SET
                 preferences_json = excluded.preferences_json,
                 updated_at = excluded.updated_at",
            params![json],
        )?;
        self.get_reading_preferences()
    }

    // ---- PDF Layout --------------------------------------------------------

    /// The layout `document_id` was last read in. A PDF that has none starts from
    /// the most recently saved layout's display and zoom (see `PdfLayout::inherited`),
    /// or the default when no PDF has saved one yet.
    ///
    /// The layout a PDF starts from is stored on this first read. Otherwise an
    /// inherited layout would keep following whichever PDF changed last, and a PDF
    /// read without touching the toolbar would reopen in a layout it was never shown.
    pub fn get_pdf_layout(&self, document_id: &str) -> CoreResult<PdfLayout> {
        self.check_pdf_document(document_id)?;
        let own = self
            .conn
            .query_row(
                &format!("{PDF_LAYOUT_SELECT} WHERE document_id = ?1"),
                [document_id],
                map_pdf_layout,
            )
            .optional()?;
        if let Some(own) = own {
            return Ok(own);
        }
        // Saves replace their row, so the highest rowid is the latest save.
        let latest = self
            .conn
            .query_row(
                &format!("{PDF_LAYOUT_SELECT} ORDER BY rowid DESC LIMIT 1"),
                [],
                map_pdf_layout,
            )
            .optional()?;
        let layout = latest.map(|layout| layout.inherited()).unwrap_or_default();
        // The pinned row becomes the latest, which leaves inheritance unchanged: it
        // carries the same display and zoom as the row it was inherited from.
        self.insert_pdf_layout(document_id, &layout)?;
        Ok(layout)
    }

    /// Stores the whole layout for `document_id`, which becomes the one new PDFs
    /// inherit.
    pub fn save_pdf_layout(&self, document_id: &str, layout: &PdfLayout) -> CoreResult<PdfLayout> {
        layout.validate()?;
        self.check_pdf_document(document_id)?;
        self.insert_pdf_layout(document_id, layout)?;
        self.get_pdf_layout(document_id)
    }

    fn insert_pdf_layout(&self, document_id: &str, layout: &PdfLayout) -> CoreResult<()> {
        // REPLACE rather than an upsert: the new row's rowid orders it last.
        self.conn.execute(
            "INSERT OR REPLACE INTO pdf_document_layouts
                 (document_id, display_mode, zoom_mode, scale, rotation, cover_page_alone,
                  updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))",
            params![
                document_id,
                layout.display_mode.as_str(),
                layout.zoom_mode.as_str(),
                layout.scale,
                layout.rotation,
                layout.cover_page_alone,
            ],
        )?;
        Ok(())
    }

    fn check_pdf_document(&self, document_id: &str) -> CoreResult<()> {
        let document = self.get_document(document_id)?;
        if document.format != DocumentFormat::Pdf {
            return Err(CoreError::InvalidLayout(format!(
                "{} is a {} document, not a PDF",
                document_id,
                document.format.as_str()
            )));
        }
        Ok(())
    }

    // ---- Bookmarks -------------------------------------------------------

    pub fn list_bookmarks(&self) -> CoreResult<Vec<Bookmark>> {
        let mut statement = self.conn.prepare(&format!(
            "{BOOKMARK_SELECT} WHERE deleted_at IS NULL ORDER BY created_at, id"
        ))?;
        Ok(statement
            .query_map([], map_bookmark)?
            .collect::<Result<_, _>>()?)
    }

    /// Creates a bookmark at `input.anchor`, or updates and returns the existing
    /// live bookmark when `(document_id, location_key)` is already bookmarked for
    /// the document's current `file_hash`. Bookmarks anchored on an earlier file
    /// version (or unknown pre-v21 provenance) at the same `location_key` are kept
    /// intact rather than overwritten (#181).
    /// Does not create an annotation, card, or MindMap node.
    pub fn create_bookmark(&mut self, input: &CreateBookmarkInput) -> CoreResult<Bookmark> {
        input.anchor.validate()?;
        let tx = self.conn.transaction()?;
        let source_file_hash = check_anchor_matches_document(
            &tx,
            &input.document_id,
            &input.anchor,
            input.expected_file_hash.as_deref(),
        )?;

        let label = normalize_bookmark_label(
            input.label.as_deref(),
            &input.anchor,
            ImportLimits::default().max_bookmark_label_chars,
        );
        let location_key = input.anchor.location_key();
        let anchor_type = input.anchor.format().as_str();
        let anchor_json = serde_json::to_string(&input.anchor)?;

        tx.execute(
            "INSERT INTO bookmarks (id, document_id, anchor_type, anchor_payload_json,
                 location_key, label, source_file_hash)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT (document_id, location_key, COALESCE(source_file_hash, ''))
             WHERE deleted_at IS NULL
             DO UPDATE SET
                 anchor_payload_json = excluded.anchor_payload_json,
                 label = excluded.label,
                 source_file_hash = excluded.source_file_hash",
            params![
                new_id(),
                input.document_id,
                anchor_type,
                anchor_json,
                location_key,
                label,
                source_file_hash,
            ],
        )?;

        let bookmark = tx.query_row(
            &format!(
                "{BOOKMARK_SELECT}
                 WHERE document_id = ?1
                   AND location_key = ?2
                   AND COALESCE(source_file_hash, '') = ?3
                   AND deleted_at IS NULL"
            ),
            params![input.document_id, location_key, source_file_hash],
            map_bookmark,
        )?;
        tx.commit()?;
        Ok(bookmark)
    }

    /// Insert-only bookmark import for LAN book sync (ADR 0008).
    ///
    /// Runs in a single SQLite transaction, validates each entry individually
    /// (skipping invalid, wrong-format, oversized, or over-cap entries without
    /// aborting valid entries), and leaves existing `(document_id, location_key)`
    /// rows untouched via `ON CONFLICT DO NOTHING`.
    pub fn import_bookmarks(
        &mut self,
        document_id: &str,
        entries: &[ImportBookmarkEntry],
        limits: &ImportLimits,
    ) -> CoreResult<BookmarkImportReport> {
        self.import_bookmarks_inner(document_id, None, None, entries, limits)
    }

    /// Like [`Self::import_bookmarks`], but additionally verifies inside the
    /// same SQLite transaction that the target document's `file_hash` still
    /// matches `expected_file_hash` (returning [`CoreError::LanHashMismatch`]
    /// if the document was relinked to another file).
    pub fn import_bookmarks_for_hash(
        &mut self,
        document_id: &str,
        expected_file_hash: &str,
        entries: &[ImportBookmarkEntry],
        limits: &ImportLimits,
    ) -> CoreResult<BookmarkImportReport> {
        self.import_bookmarks_inner(document_id, Some(expected_file_hash), None, entries, limits)
    }

    /// Like [`Self::import_bookmarks_for_hash`], additionally verifying inside
    /// the same SQLite transaction that `documents.file_path` still matches the
    /// exact verified `expected_file_path`.
    pub fn import_bookmarks_for_target(
        &mut self,
        document_id: &str,
        expected_file_hash: &str,
        expected_file_path: &str,
        entries: &[ImportBookmarkEntry],
        limits: &ImportLimits,
    ) -> CoreResult<BookmarkImportReport> {
        self.import_bookmarks_inner(
            document_id,
            Some(expected_file_hash),
            Some(expected_file_path),
            entries,
            limits,
        )
    }

    fn import_bookmarks_inner(
        &mut self,
        document_id: &str,
        expected_file_hash: Option<&str>,
        expected_file_path: Option<&str>,
        entries: &[ImportBookmarkEntry],
        limits: &ImportLimits,
    ) -> CoreResult<BookmarkImportReport> {
        let _publish_lease = if expected_file_path.is_some() {
            self.acquire_publish_shared_lock()?
        } else {
            None
        };
        let tx = self.conn.transaction()?;
        let (doc_format, file_hash) = if let (Some(required_hash), Some(required_path)) =
            (expected_file_hash, expected_file_path)
        {
            let verified = verify_lan_target_in_tx(
                &tx,
                document_id,
                required_hash,
                required_path,
                "bookmark import",
            )?;
            (verified.format, verified.file_hash)
        } else {
            let (doc_format, file_hash, file_path): (String, String, String) = tx
                .query_row(
                    "SELECT format, file_hash, file_path FROM documents WHERE id = ?1",
                    [document_id],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )
                .optional()?
                .ok_or_else(|| not_found("document", document_id))?;

            if let Some(required_hash) = expected_file_hash
                && file_hash != required_hash
            {
                return Err(CoreError::LanHashMismatch(
                    "target document file hash changed before bookmark import".into(),
                ));
            }
            if let Some(required_path) = expected_file_path
                && file_path != required_path
            {
                return Err(CoreError::LanHashMismatch(
                    "target document file path changed before bookmark import".into(),
                ));
            }
            (doc_format, file_hash)
        };

        let count_i64: i64 = tx.query_row(
            "SELECT COUNT(*) FROM bookmarks WHERE document_id = ?1 AND deleted_at IS NULL",
            [document_id],
            |row| row.get(0),
        )?;
        let mut current_count = usize::try_from(count_i64).unwrap_or(0);

        let mut fallback_now: Option<String> = None;
        let mut inserted = 0usize;
        let mut existing = 0usize;
        let mut skipped_entries = Vec::new();
        let mut inserted_bookmarks = Vec::new();

        {
            let mut exists_stmt = tx.prepare(
                "SELECT 1 FROM bookmarks
                 WHERE document_id = ?1
                   AND location_key = ?2
                   AND COALESCE(source_file_hash, '') = ?3
                   AND deleted_at IS NULL",
            )?;
            let mut insert_stmt = tx.prepare(
                "INSERT INTO bookmarks (id, document_id, anchor_type, anchor_payload_json,
                     location_key, label, source_file_hash, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                 ON CONFLICT (document_id, location_key, COALESCE(source_file_hash, ''))
                 WHERE deleted_at IS NULL
                 DO NOTHING",
            )?;

            for (index, entry) in entries.iter().enumerate() {
                if entry.anchor.validate().is_err() {
                    skipped_entries.push(SkippedBookmark {
                        index,
                        reason: BookmarkSkipReason::InvalidAnchor,
                    });
                    continue;
                }
                if doc_format != entry.anchor.format().as_str() {
                    skipped_entries.push(SkippedBookmark {
                        index,
                        reason: BookmarkSkipReason::FormatMismatch,
                    });
                    continue;
                }
                if !check_anchor_limits(&entry.anchor, limits) {
                    skipped_entries.push(SkippedBookmark {
                        index,
                        reason: BookmarkSkipReason::AnchorLimitExceeded,
                    });
                    continue;
                }

                let location_key = entry.anchor.location_key();
                if current_count >= limits.max_bookmarks_per_book {
                    let already_exists = exists_stmt
                        .query_row(params![document_id, location_key, file_hash], |_| Ok(()))
                        .optional()?
                        .is_some();
                    if already_exists {
                        existing += 1;
                    } else {
                        skipped_entries.push(SkippedBookmark {
                            index,
                            reason: BookmarkSkipReason::BookmarkCapExceeded,
                        });
                    }
                    continue;
                }

                let label = normalize_bookmark_label(
                    entry.label.as_deref(),
                    &entry.anchor,
                    limits.max_bookmark_label_chars,
                );
                let created_at = match entry.created_at.as_deref() {
                    Some(ts) if is_valid_iso8601_utc(ts) => ts.to_owned(),
                    _ => {
                        if let Some(ref ts) = fallback_now {
                            ts.clone()
                        } else {
                            let ts: String = tx.query_row(
                                "SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now')",
                                [],
                                |row| row.get(0),
                            )?;
                            fallback_now = Some(ts.clone());
                            ts
                        }
                    }
                };
                let id = new_id();
                let anchor_type = entry.anchor.format().as_str();
                let anchor_json = serde_json::to_string(&entry.anchor)?;

                let changed = insert_stmt.execute(params![
                    id,
                    document_id,
                    anchor_type,
                    anchor_json,
                    location_key,
                    label,
                    file_hash,
                    created_at,
                ])?;
                if changed == 0 {
                    existing += 1;
                } else {
                    current_count += 1;
                    inserted += 1;
                    inserted_bookmarks.push(Bookmark {
                        id,
                        document_id: document_id.to_owned(),
                        anchor: entry.anchor.clone(),
                        label,
                        source_file_hash: Some(file_hash.clone()),
                        created_at,
                    });
                }
            }
        }

        if inserted > 0 || existing > 0 {
            tx.execute(
                "UPDATE documents
                 SET hidden_from_recent_at = NULL
                 WHERE id = ?1 AND hidden_from_recent_at IS NOT NULL",
                [document_id],
            )?;
        }

        tx.commit()?;
        Ok(BookmarkImportReport {
            inserted,
            existing,
            skipped: skipped_entries.len(),
            skipped_entries,
            inserted_bookmarks,
        })
    }

    /// Soft-deletes a bookmark so Undo Delete can restore the original row and
    /// its original `source_file_hash` without re-stamping the document's current
    /// file hash (#181). Soft-deleted rows are purged on next database open.
    pub fn delete_bookmark(&self, bookmark_id: &str) -> CoreResult<()> {
        let changed = self.conn.execute(
            "UPDATE bookmarks SET deleted_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
             WHERE id = ?1 AND deleted_at IS NULL",
            [bookmark_id],
        )?;
        expect_changed(changed, "bookmark", bookmark_id)
    }

    /// Undoes `delete_bookmark`: restores the original row with its id, anchor,
    /// label, timestamp, and original `source_file_hash` (including `None` for
    /// unknown pre-v21 provenance, #181).
    ///
    /// If another live bookmark already occupies the same `(document_id, location_key)`
    /// for the same `source_file_hash`, preserves that live bookmark and returns
    /// [`CoreError::InvalidGraph`] so Undo never silently destroys a newer bookmark.
    pub fn restore_bookmark(&mut self, bookmark_id: &str) -> CoreResult<Bookmark> {
        let tx = self.conn.transaction()?;
        let row: Option<(String, String, Option<String>)> = tx
            .query_row(
                "SELECT document_id, location_key, source_file_hash
                 FROM bookmarks
                 WHERE id = ?1 AND deleted_at IS NOT NULL",
                [bookmark_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()?;
        let Some((document_id, location_key, source_file_hash)) = row else {
            return Err(not_found("deleted bookmark", bookmark_id));
        };
        let conflict_exists = tx
            .query_row(
                "SELECT 1 FROM bookmarks
                 WHERE document_id = ?1
                   AND location_key = ?2
                   AND COALESCE(source_file_hash, '') = COALESCE(?3, '')
                   AND deleted_at IS NULL
                   AND id != ?4
                 LIMIT 1",
                params![document_id, location_key, source_file_hash, bookmark_id],
                |_| Ok(()),
            )
            .optional()?
            .is_some();
        if conflict_exists {
            return Err(CoreError::InvalidGraph(
                "a bookmark already exists at this location for the same document version".into(),
            ));
        }
        let changed = tx.execute(
            "UPDATE bookmarks SET deleted_at = NULL WHERE id = ?1 AND deleted_at IS NOT NULL",
            [bookmark_id],
        )?;
        expect_changed(changed, "deleted bookmark", bookmark_id)?;
        let bookmark = tx.query_row(
            &format!("{BOOKMARK_SELECT} WHERE id = ?1"),
            [bookmark_id],
            map_bookmark,
        )?;
        tx.commit()?;
        Ok(bookmark)
    }

    // ---- Workspace Session -----------------------------------------------

    pub fn get_workspace_session(&self) -> CoreResult<WorkspaceSession> {
        struct RawSession {
            open_document_ids: Vec<String>,
            active_document_id: Option<String>,
            immersive: bool,
            mind_map_open: bool,
            inspector_open: bool,
            mind_map_size: Option<f64>,
            inspector_size: Option<f64>,
        }
        let raw = self
            .conn
            .query_row(
                "SELECT open_document_ids, active_document_id, immersive,
                        mind_map_open, inspector_open, mind_map_size, inspector_size
                 FROM workspace_session WHERE id = 1",
                [],
                |row| {
                    Ok(RawSession {
                        open_document_ids: json_column(row, 0)?,
                        active_document_id: row.get(1)?,
                        immersive: row.get(2)?,
                        mind_map_open: row.get(3)?,
                        inspector_open: row.get(4)?,
                        mind_map_size: row.get(5)?,
                        inspector_size: row.get(6)?,
                    })
                },
            )
            .optional()?;
        let Some(raw) = raw else {
            return Ok(WorkspaceSession::default());
        };
        let mut open_document_ids = Vec::new();
        for id in raw.open_document_ids {
            if !open_document_ids.contains(&id) && self.document_exists(&id)? {
                open_document_ids.push(id);
            }
        }
        let active_document_id = raw
            .active_document_id
            .filter(|id| open_document_ids.contains(id))
            .or_else(|| open_document_ids.last().cloned());
        let pane_layout = WorkspacePaneLayout {
            mind_map_open: raw.mind_map_open,
            inspector_open: raw.inspector_open,
            mind_map_size: raw.mind_map_size,
            inspector_size: raw.inspector_size,
        }
        .sanitized();
        Ok(WorkspaceSession {
            open_document_ids,
            active_document_id,
            immersive: raw.immersive,
            pane_layout,
        })
    }

    pub fn save_workspace_session(
        &self,
        session: &WorkspaceSession,
    ) -> CoreResult<WorkspaceSession> {
        let mut open_document_ids = Vec::new();
        for id in &session.open_document_ids {
            if !open_document_ids.contains(id) && self.document_exists(id)? {
                open_document_ids.push(id.clone());
            }
        }
        let active_document_id = session
            .active_document_id
            .as_ref()
            .filter(|id| open_document_ids.contains(id))
            .cloned()
            .or_else(|| open_document_ids.last().cloned());
        let open_json = serde_json::to_string(&open_document_ids)?;
        let pane_layout = session.pane_layout.sanitized();
        self.conn.execute(
            "INSERT INTO workspace_session
                 (id, open_document_ids, active_document_id, immersive,
                  mind_map_open, inspector_open, mind_map_size, inspector_size, updated_at)
             VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6, ?7, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
             ON CONFLICT (id) DO UPDATE SET
                 open_document_ids = excluded.open_document_ids,
                 active_document_id = excluded.active_document_id,
                 immersive = excluded.immersive,
                 mind_map_open = excluded.mind_map_open,
                 inspector_open = excluded.inspector_open,
                 mind_map_size = excluded.mind_map_size,
                 inspector_size = excluded.inspector_size,
                 updated_at = excluded.updated_at",
            params![
                open_json,
                active_document_id,
                session.immersive,
                pane_layout.mind_map_open,
                pane_layout.inspector_open,
                pane_layout.mind_map_size,
                pane_layout.inspector_size,
            ],
        )?;
        self.get_workspace_session()
    }

    // ---- Main Window Geometry (#219) -------------------------------------

    /// Returns the last persisted main-window geometry, or `None` on a fresh database.
    pub fn get_window_state(&self) -> CoreResult<Option<SavedWindowState>> {
        let raw = self
            .conn
            .query_row(
                "SELECT x, y, width, height, maximized,
                        display_name, display_x, display_y, display_width, display_height
                 FROM window_state WHERE id = 1",
                [],
                |row| {
                    Ok((
                        row.get::<_, i64>(0)?,
                        row.get::<_, i64>(1)?,
                        row.get::<_, i64>(2)?,
                        row.get::<_, i64>(3)?,
                        row.get::<_, i64>(4)?,
                        row.get::<_, Option<String>>(5)?,
                        row.get::<_, Option<i64>>(6)?,
                        row.get::<_, Option<i64>>(7)?,
                        row.get::<_, Option<i64>>(8)?,
                        row.get::<_, Option<i64>>(9)?,
                    ))
                },
            )
            .optional()?;
        let Some((x, y, width, height, maximized, display_name, dx, dy, dw, dh)) = raw else {
            return Ok(None);
        };
        let (Ok(x), Ok(y), Ok(width), Ok(height)) = (
            i32::try_from(x),
            i32::try_from(y),
            u32::try_from(width),
            u32::try_from(height),
        ) else {
            return Ok(None);
        };
        if width == 0 || height == 0 {
            return Ok(None);
        }
        let display_bounds = match (dx, dy, dw, dh) {
            (Some(dx), Some(dy), Some(dw), Some(dh)) => {
                match (
                    i32::try_from(dx),
                    i32::try_from(dy),
                    u32::try_from(dw),
                    u32::try_from(dh),
                ) {
                    (Ok(dx), Ok(dy), Ok(dw), Ok(dh)) if dw > 0 && dh > 0 => {
                        Some(WindowRect::new(dx, dy, dw, dh))
                    }
                    _ => None,
                }
            }
            _ => None,
        };
        Ok(Some(SavedWindowState {
            frame: WindowRect::new(x, y, width, height),
            maximized: maximized != 0,
            display_name: display_name.filter(|name| !name.is_empty()),
            display_bounds,
        }))
    }

    /// Persists the main window's last normal frame, maximized state, and display identity.
    pub fn save_window_state(&self, state: &SavedWindowState) -> CoreResult<()> {
        if !state.frame.is_non_empty() {
            return Err(CoreError::InvalidWindowState(
                "window width and height must be positive".to_owned(),
            ));
        }
        if let Some(bounds) = state.display_bounds
            && !bounds.is_non_empty()
        {
            return Err(CoreError::InvalidWindowState(
                "display width and height must be positive".to_owned(),
            ));
        }
        let display_name = state
            .display_name
            .as_deref()
            .filter(|name| !name.is_empty());
        let (dx, dy, dw, dh) = match state.display_bounds {
            Some(bounds) => (
                Some(i64::from(bounds.x)),
                Some(i64::from(bounds.y)),
                Some(i64::from(bounds.width)),
                Some(i64::from(bounds.height)),
            ),
            None => (None, None, None, None),
        };
        self.conn.execute(
            "INSERT INTO window_state
                 (id, x, y, width, height, maximized,
                  display_name, display_x, display_y, display_width, display_height, updated_at)
             VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
             ON CONFLICT (id) DO UPDATE SET
                 x = excluded.x,
                 y = excluded.y,
                 width = excluded.width,
                 height = excluded.height,
                 maximized = excluded.maximized,
                 display_name = excluded.display_name,
                 display_x = excluded.display_x,
                 display_y = excluded.display_y,
                 display_width = excluded.display_width,
                 display_height = excluded.display_height,
                 updated_at = excluded.updated_at",
            params![
                i64::from(state.frame.x),
                i64::from(state.frame.y),
                i64::from(state.frame.width),
                i64::from(state.frame.height),
                i64::from(state.maximized),
                display_name,
                dx,
                dy,
                dw,
                dh,
            ],
        )?;
        Ok(())
    }

    // ---- LAN Sync Reconnect State (#243, #244) ---------------------------

    /// Returns this installation's opaque random LAN device identifier,
    /// generating and persisting one on first use (never an OS hostname).
    pub fn get_or_create_lan_device_id(&mut self) -> CoreResult<String> {
        let tx = self.conn.transaction()?;
        if let Some(existing) = tx
            .query_row(
                "SELECT device_id FROM lan_device_identity WHERE id = 1",
                [],
                |row| row.get::<_, String>(0),
            )
            .optional()?
        {
            tx.commit()?;
            return Ok(existing);
        }
        let device_id = new_id();
        tx.execute(
            "INSERT INTO lan_device_identity (id, device_id) VALUES (1, ?1)",
            [&device_id],
        )?;
        tx.commit()?;
        Ok(device_id)
    }

    /// Lists recently connected LAN source addresses in most-recently-used order (#243).
    pub fn list_lan_recent_source_addresses(&self) -> CoreResult<Vec<LanRecentSourceAddress>> {
        let mut stmt = self.conn.prepare(
            "SELECT endpoint, address, last_connected_at
             FROM lan_recent_source_addresses
             ORDER BY last_used_seq DESC
             LIMIT ?1",
        )?;
        let rows = stmt
            .query_map([MAX_RECENT_LAN_SOURCE_ADDRESSES as i64], |row| {
                Ok(LanRecentSourceAddress {
                    endpoint: row.get(0)?,
                    address: row.get(1)?,
                    last_connected_at: row.get(2)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    /// Records a successfully connected LAN source address, deduplicating by
    /// canonical `endpoint` (`ip:port`), moving it to the top, and enforcing
    /// [`MAX_RECENT_LAN_SOURCE_ADDRESSES`] (#243).
    pub fn record_lan_recent_source_address(
        &mut self,
        endpoint: &str,
        address: &str,
    ) -> CoreResult<Vec<LanRecentSourceAddress>> {
        validate_lan_token_field(endpoint, "endpoint", 64)?;
        validate_lan_token_field(address, "address", 64)?;

        let tx = self.conn.transaction()?;
        let next_seq: i64 = tx.query_row(
            "SELECT COALESCE(MAX(last_used_seq), 0) + 1 FROM lan_recent_source_addresses",
            [],
            |row| row.get(0),
        )?;
        tx.execute(
            "INSERT INTO lan_recent_source_addresses
                 (endpoint, address, last_used_seq, last_connected_at)
             VALUES (?1, ?2, ?3, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
             ON CONFLICT (endpoint) DO UPDATE SET
                 address = excluded.address,
                 last_used_seq = excluded.last_used_seq,
                 last_connected_at = excluded.last_connected_at",
            params![endpoint, address, next_seq],
        )?;
        tx.execute(
            "DELETE FROM lan_recent_source_addresses
             WHERE endpoint NOT IN (
                 SELECT endpoint
                 FROM lan_recent_source_addresses
                 ORDER BY last_used_seq DESC
                 LIMIT ?1
             )",
            [MAX_RECENT_LAN_SOURCE_ADDRESSES as i64],
        )?;
        tx.commit()?;
        self.list_lan_recent_source_addresses()
    }

    /// Deletes source-side trusted receiver records whose retention period has
    /// expired (`expires_at_ms <= now_ms`) (#244).
    pub fn prune_expired_lan_trusted_receivers(&self, now_ms: i64) -> CoreResult<usize> {
        let deleted = self.conn.execute(
            "DELETE FROM lan_trusted_receivers WHERE expires_at_ms <= ?1",
            [now_ms],
        )?;
        Ok(deleted)
    }

    /// Lists non-expired source-side paired receivers ordered by most recent
    /// connection, pruning expired records first (#244). Never exposes secrets.
    pub fn list_lan_trusted_receivers(&self, now_ms: i64) -> CoreResult<Vec<LanTrustedReceiver>> {
        self.prune_expired_lan_trusted_receivers(now_ms)?;
        let mut stmt = self.conn.prepare(
            "SELECT pairing_id, receiver_device_id, allow_code_free_reconnect,
                    retention_days, paired_at_ms, expires_at_ms, last_connected_at_ms,
                    last_peer_ip
             FROM lan_trusted_receivers
             WHERE expires_at_ms > ?1
             ORDER BY last_connected_at_ms DESC, paired_at_ms DESC",
        )?;
        let rows = stmt
            .query_map([now_ms], map_lan_trusted_receiver)?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    /// Stores a new source-side pairing record created by a successful code-based
    /// pairing (#244). Stores only the receiver's Ed25519 public key (zero
    /// private keys on the source) and ALWAYS starts with code-free reconnect
    /// disabled (`false`) so the sharing device must explicitly opt in.
    #[allow(clippy::too_many_arguments)]
    pub fn upsert_lan_trusted_receiver(
        &mut self,
        pairing_id: &str,
        receiver_device_id: &str,
        public_key_b64: &str,
        retention_days: u32,
        peer_ip: &str,
        now_ms: i64,
    ) -> CoreResult<LanTrustedReceiver> {
        validate_lan_token_field(pairing_id, "pairingId", 128)?;
        validate_lan_token_field(receiver_device_id, "receiverDeviceId", 128)?;
        validate_lan_token_field(public_key_b64, "publicKey", 128)?;
        validate_lan_token_field(peer_ip, "peerIp", 64)?;
        validate_lan_pairing_retention_days(retention_days)?;

        let expires_at_ms = retention_expiry_ms(now_ms, retention_days);
        let tx = self.conn.transaction()?;
        tx.execute(
            "DELETE FROM lan_trusted_receivers WHERE expires_at_ms <= ?1",
            [now_ms],
        )?;
        tx.execute(
            "DELETE FROM lan_trusted_receivers WHERE receiver_device_id = ?1",
            [receiver_device_id],
        )?;
        tx.execute(
            "INSERT INTO lan_trusted_receivers
                 (pairing_id, receiver_device_id, public_key_b64, allow_code_free_reconnect,
                  retention_days, paired_at_ms, expires_at_ms, last_connected_at_ms,
                  last_peer_ip)
             VALUES (?1, ?2, ?3, 0, ?4, ?5, ?6, ?7, ?8)",
            params![
                pairing_id,
                receiver_device_id,
                public_key_b64,
                retention_days,
                now_ms,
                expires_at_ms,
                now_ms,
                peer_ip,
            ],
        )?;
        tx.execute(
            "DELETE FROM lan_trusted_receivers
             WHERE pairing_id NOT IN (
                 SELECT pairing_id
                 FROM lan_trusted_receivers
                 ORDER BY last_connected_at_ms DESC, paired_at_ms DESC
                 LIMIT ?1
             )",
            [MAX_LAN_TRUSTED_RECEIVERS as i64],
        )?;
        let saved = tx.query_row(
            "SELECT pairing_id, receiver_device_id, allow_code_free_reconnect,
                    retention_days, paired_at_ms, expires_at_ms, last_connected_at_ms,
                    last_peer_ip
             FROM lan_trusted_receivers
             WHERE pairing_id = ?1",
            [pairing_id],
            map_lan_trusted_receiver,
        )?;
        tx.commit()?;
        Ok(saved)
    }

    /// Looks up a non-expired source-side pairing record (including the
    /// receiver's Ed25519 public key) for reconnect signature verification (#244).
    pub fn get_lan_trusted_receiver_for_reconnect(
        &self,
        pairing_id: &str,
        receiver_device_id: &str,
        now_ms: i64,
    ) -> CoreResult<Option<LanTrustedReceiverRecord>> {
        self.prune_expired_lan_trusted_receivers(now_ms)?;
        let record = self
            .conn
            .query_row(
                "SELECT pairing_id, receiver_device_id, allow_code_free_reconnect,
                        retention_days, paired_at_ms, expires_at_ms, last_connected_at_ms,
                        last_peer_ip, public_key_b64
                 FROM lan_trusted_receivers
                 WHERE pairing_id = ?1
                   AND receiver_device_id = ?2
                   AND expires_at_ms > ?3",
                params![pairing_id, receiver_device_id, now_ms],
                |row| {
                    let info = map_lan_trusted_receiver(row)?;
                    Ok(LanTrustedReceiverRecord {
                        info,
                        receiver_device_id: row.get(1)?,
                        public_key_b64: row.get(8)?,
                    })
                },
            )
            .optional()?;
        Ok(record)
    }

    /// Records the timestamp and latest informational IP of a successful
    /// reconnect without extending the configured `expires_at_ms` (#244).
    pub fn touch_lan_trusted_receiver_connected(
        &self,
        pairing_id: &str,
        peer_ip: &str,
        now_ms: i64,
    ) -> CoreResult<()> {
        validate_lan_token_field(peer_ip, "peerIp", 64)?;
        self.conn.execute(
            "UPDATE lan_trusted_receivers
             SET last_connected_at_ms = ?2, last_peer_ip = ?3
             WHERE pairing_id = ?1",
            params![pairing_id, now_ms, peer_ip],
        )?;
        Ok(())
    }

    /// Partially updates a source-side paired receiver's opt-in code-free
    /// reconnect flag and/or retention period (#244). Each field is applied
    /// independently so changing retention can never overwrite the stored
    /// opt-in toggle and toggling reconnect never shifts `expires_at_ms`.
    pub fn update_lan_trusted_receiver(
        &mut self,
        pairing_id: &str,
        allow_code_free_reconnect: Option<bool>,
        retention_days: Option<u32>,
        now_ms: i64,
    ) -> CoreResult<LanTrustedReceiver> {
        if allow_code_free_reconnect.is_none() && retention_days.is_none() {
            return Err(CoreError::InvalidLanPairing(
                "at least one of allowCodeFreeReconnect or retentionDays must be provided"
                    .to_owned(),
            ));
        }
        if let Some(days) = retention_days {
            validate_lan_pairing_retention_days(days)?;
        }
        let tx = self.conn.transaction()?;
        tx.execute(
            "DELETE FROM lan_trusted_receivers WHERE expires_at_ms <= ?1",
            [now_ms],
        )?;
        let existing: Option<(i64, u32, i64)> = tx
            .query_row(
                "SELECT allow_code_free_reconnect, retention_days, expires_at_ms
                 FROM lan_trusted_receivers
                 WHERE pairing_id = ?1 AND expires_at_ms > ?2",
                params![pairing_id, now_ms],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()?;
        let Some((current_allow_int, current_retention_days, current_expires_at_ms)) = existing
        else {
            return Err(not_found("paired device", pairing_id));
        };
        let next_allow = allow_code_free_reconnect.unwrap_or(current_allow_int != 0);
        let (next_retention_days, next_expires_at_ms) = match retention_days {
            Some(days) if days != current_retention_days => {
                (days, retention_expiry_ms(now_ms, days))
            }
            Some(days) => (days, current_expires_at_ms),
            None => (current_retention_days, current_expires_at_ms),
        };
        tx.execute(
            "UPDATE lan_trusted_receivers
             SET allow_code_free_reconnect = ?2,
                 retention_days = ?3,
                 expires_at_ms = ?4
             WHERE pairing_id = ?1",
            params![
                pairing_id,
                i32::from(next_allow),
                next_retention_days,
                next_expires_at_ms,
            ],
        )?;
        let updated = tx.query_row(
            "SELECT pairing_id, receiver_device_id, allow_code_free_reconnect,
                    retention_days, paired_at_ms, expires_at_ms, last_connected_at_ms,
                    last_peer_ip
             FROM lan_trusted_receivers
             WHERE pairing_id = ?1",
            [pairing_id],
            map_lan_trusted_receiver,
        )?;
        tx.commit()?;
        Ok(updated)
    }

    /// Permanently removes a source-side pairing record so the receiver must
    /// enter a 6-digit code on its next connection (#244).
    pub fn forget_lan_trusted_receiver(&self, pairing_id: &str) -> CoreResult<bool> {
        let changed = self.conn.execute(
            "DELETE FROM lan_trusted_receivers WHERE pairing_id = ?1",
            [pairing_id],
        )?;
        Ok(changed > 0)
    }

    /// Saves or replaces a receiver-side source pairing credential keyed by
    /// opaque `source_id` (never by IP address, #244). The Ed25519 private key
    /// stays strictly on the receiving device.
    pub fn upsert_lan_saved_source_pairing(
        &mut self,
        source_id: &str,
        pairing_id: &str,
        receiver_device_id: &str,
        private_key_b64: &str,
        now_ms: i64,
    ) -> CoreResult<()> {
        validate_lan_token_field(source_id, "sourceId", 128)?;
        validate_lan_token_field(pairing_id, "pairingId", 128)?;
        validate_lan_token_field(receiver_device_id, "receiverDeviceId", 128)?;
        validate_lan_token_field(private_key_b64, "privateKey", 128)?;

        let tx = self.conn.transaction()?;
        tx.execute(
            "INSERT INTO lan_saved_source_pairings
                 (source_id, pairing_id, receiver_device_id, private_key_b64, paired_at_ms, last_connected_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT (source_id) DO UPDATE SET
                 pairing_id = excluded.pairing_id,
                 receiver_device_id = excluded.receiver_device_id,
                 private_key_b64 = excluded.private_key_b64,
                 paired_at_ms = excluded.paired_at_ms,
                 last_connected_at_ms = excluded.last_connected_at_ms",
            params![
                source_id,
                pairing_id,
                receiver_device_id,
                private_key_b64,
                now_ms,
                now_ms,
            ],
        )?;
        tx.execute(
            "DELETE FROM lan_saved_source_pairings
             WHERE source_id NOT IN (
                 SELECT source_id
                 FROM lan_saved_source_pairings
                 ORDER BY last_connected_at_ms DESC, paired_at_ms DESC
                 LIMIT ?1
             )",
            [MAX_LAN_SAVED_SOURCE_PAIRINGS as i64],
        )?;
        tx.commit()?;
        Ok(())
    }

    /// Looks up a receiver-side saved pairing credential by opaque `source_id` (#244).
    pub fn get_lan_saved_source_pairing(
        &self,
        source_id: &str,
    ) -> CoreResult<Option<LanSavedSourcePairing>> {
        let record = self
            .conn
            .query_row(
                "SELECT source_id, pairing_id, receiver_device_id, private_key_b64,
                        paired_at_ms, last_connected_at_ms
                 FROM lan_saved_source_pairings
                 WHERE source_id = ?1",
                [source_id],
                |row| {
                    Ok(LanSavedSourcePairing {
                        source_id: row.get(0)?,
                        pairing_id: row.get(1)?,
                        receiver_device_id: row.get(2)?,
                        private_key_b64: row.get(3)?,
                        paired_at_ms: row.get(4)?,
                        last_connected_at_ms: row.get(5)?,
                    })
                },
            )
            .optional()?;
        Ok(record)
    }

    /// Updates `last_connected_at_ms` for a saved receiver-side source pairing.
    pub fn touch_lan_saved_source_pairing_connected(
        &self,
        source_id: &str,
        now_ms: i64,
    ) -> CoreResult<()> {
        self.conn.execute(
            "UPDATE lan_saved_source_pairings
             SET last_connected_at_ms = ?2
             WHERE source_id = ?1",
            params![source_id, now_ms],
        )?;
        Ok(())
    }

    /// Returns whether this receiver has at least one saved source pairing (#244).
    pub fn has_lan_saved_source_pairings(&self) -> CoreResult<bool> {
        let count: i64 = self.conn.query_row(
            "SELECT COUNT(*) FROM lan_saved_source_pairings",
            [],
            |row| row.get(0),
        )?;
        Ok(count > 0)
    }

    fn document_exists(&self, document_id: &str) -> CoreResult<bool> {
        let found: Option<String> = self
            .conn
            .query_row(
                "SELECT id FROM documents WHERE id = ?1",
                [document_id],
                |row| row.get(0),
            )
            .optional()?;
        Ok(found.is_some())
    }
}

#[cfg(windows)]
fn strip_verbatim_disk_prefix(path: PathBuf) -> PathBuf {
    use std::path::{Component, Prefix};
    let is_verbatim_disk = matches!(
        path.components().next(),
        Some(Component::Prefix(prefix)) if matches!(prefix.kind(), Prefix::VerbatimDisk(..))
    );
    if is_verbatim_disk
        && let Some(stripped) = path.to_str().and_then(|text| text.strip_prefix(r"\\?\"))
        && Path::new(stripped).exists()
    {
        return PathBuf::from(stripped);
    }
    path
}

#[cfg(not(windows))]
fn strip_verbatim_disk_prefix(path: PathBuf) -> PathBuf {
    path
}

/// Resolves a symlink path (relative, absolute, or chained) to its canonical
/// target path so Tauri's asset protocol scope never hits `read_link` on a
/// relative symlink (#227). Non-symlink paths are returned unchanged so
/// platform directory aliases (such as macOS `/var` -> `/private/var`) do not
/// rewrite ordinary paths.
pub fn canonicalize_if_symlink(path: &Path) -> PathBuf {
    let is_symlink =
        std::fs::symlink_metadata(path).is_ok_and(|meta| meta.file_type().is_symlink());
    if !is_symlink {
        return path.to_path_buf();
    }
    match std::fs::canonicalize(path) {
        Ok(canonical) => strip_verbatim_disk_prefix(canonical),
        Err(_) => path.to_path_buf(),
    }
}

/// Validates `path`'s extension and hashes its bytes without touching the
/// database, so callers can run file I/O outside any database lock.
pub fn hash_document_for_registration(path: &Path) -> CoreResult<String> {
    if std::fs::metadata(path).is_ok_and(|meta| meta.is_dir()) {
        return Err(CoreError::IsDirectory(path.display().to_string()));
    }
    let _format = document_format_for_path(path)?;
    hash_file(path)
}

/// Validates that `new_path` matches `expected_format` and hashes its bytes
/// alongside its file identity/version fingerprint without touching the
/// database, so callers can run file I/O outside any database lock (#214).
pub fn hash_document_for_relink_with_fingerprint(
    expected_format: DocumentFormat,
    new_path: &Path,
) -> CoreResult<HashedFile> {
    validate_relink_format(expected_format, new_path)?;
    hash_file_with_fingerprint(new_path)
}

/// Validates that `new_path` matches `expected_format` and hashes its bytes
/// without touching the database, so callers can run file I/O outside any
/// database lock.
pub fn hash_document_for_relink(
    expected_format: DocumentFormat,
    new_path: &Path,
) -> CoreResult<String> {
    hash_document_for_relink_with_fingerprint(expected_format, new_path).map(|hashed| hashed.hash)
}

/// Outcome of a lock-scoped relink commit attempt that uses an off-lock
/// [`HashedFile`] and performs only O(1) metadata checks under the DB lock (#214).
#[derive(Debug, Clone, PartialEq)]
pub enum RelinkCommitOutcome {
    /// Relink committed (or paused with a `layout_conflict` without writing).
    Completed(Box<RelinkDocumentResult>),
    /// Stored `documents.file_path` changed concurrently while hashing (in-place
    /// confirmation only); caller should reload the path and re-hash.
    PathChanged,
    /// Metadata matched, but `mtime` falls inside the coarse filesystem
    /// timestamp granularity window so metadata alone cannot rule out a
    /// same-length in-place overwrite. Caller must release the DB lock, re-read
    /// and verify file content off-lock, then retry with
    /// `content_reverified = true`.
    NeedsOffLockContentVerification,
}

/// Outcome of a lock-scoped [`Database::open_as_new_document_with_hashed_file`]
/// commit attempt (#234).
#[derive(Debug, Clone, PartialEq)]
pub enum OpenAsNewCommitOutcome {
    /// Detached the old document and registered (or reused by hash) the new document.
    Completed(Box<OpenAsNewDocumentResult>),
    /// Stored `documents.file_path` changed concurrently while hashing; caller
    /// should reload the path and re-hash.
    PathChanged,
    /// Metadata matched, but `mtime` falls inside the coarse filesystem
    /// timestamp window; caller must drop the DB lock and re-verify off-lock.
    NeedsOffLockContentVerification,
}

fn detached_document_confirm_error() -> CoreError {
    CoreError::InvalidGraph(
        "this document is no longer linked to its previous path — choose Relink file… to locate it"
            .to_owned(),
    )
}

fn managed_path_blocked_error() -> CoreError {
    CoreError::Io(std::io::Error::new(
        std::io::ErrorKind::NotFound,
        "managed document copy is awaiting recovery",
    ))
}

fn file_changed_during_confirm_error() -> CoreError {
    CoreError::InvalidGraph(
        "the file changed on disk while confirming — please verify and try again".to_owned(),
    )
}

/// Checks `path`'s current metadata against `hashed` using only a single `stat`
/// (zero content reads). Returns `Ok(true)` if commit may proceed, `Ok(false)`
/// if the caller must drop the DB lock and verify contents off-lock, or
/// `Err(InvalidGraph)` if the file already changed.
fn verify_hashed_file_metadata_in_lock(
    path: &Path,
    hashed: &HashedFile,
    content_reverified: bool,
) -> CoreResult<bool> {
    match hashed.check_path_metadata(path) {
        FileVersionCheck::Verified => Ok(true),
        FileVersionCheck::NeedsOffLockContentCheck => Ok(content_reverified),
        FileVersionCheck::Changed => Err(file_changed_during_confirm_error()),
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct CachedVerifiedSource {
    file_path: PathBuf,
    fingerprint: FileFingerprint,
    file_hash: String,
    hashed_at: SystemTime,
}

impl CachedVerifiedSource {
    fn matches(
        &self,
        path: &Path,
        current: &FileFingerprint,
        now: SystemTime,
        allow_session_cache: bool,
    ) -> bool {
        if !allow_session_cache
            || !self.fingerprint.supports_session_cache()
            || !current.supports_session_cache()
        {
            return false;
        }
        if self.file_path != path || self.fingerprint != *current {
            return false;
        }
        // Reject fingerprints captured inside the coarse filesystem timestamp
        // window (both at hash start and relative to now) so a same-length
        // in-place overwrite within one clock tick still triggers a full hash.
        !self.fingerprint.is_within_racy_window(self.hashed_at)
            && !current.is_within_racy_window(now)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct InFlightKey {
    document_id: String,
    file_path: PathBuf,
    expected_file_hash: String,
}

#[derive(Debug, Clone)]
enum InFlightOutcome {
    Pending,
    Completed(DocumentSourceStatus),
    SupersededBy(Arc<InFlightSlot>),
    Retry,
}

enum PublishOutcome {
    Published,
    Superseded(Arc<InFlightSlot>),
    AlreadySettled,
}

enum LeaderPublish {
    Done(DocumentSourceStatus),
    RetryOuter,
}

enum LeaderFailure {
    ReturnErr(CoreError),
    Done(DocumentSourceStatus),
    RetryOuter,
}

#[derive(Debug)]
struct InFlightSlot {
    state: Mutex<InFlightOutcome>,
    ready: Condvar,
    is_index: bool,
    superseded: AtomicBool,
}

impl InFlightSlot {
    fn new(is_index: bool) -> Self {
        Self {
            state: Mutex::new(InFlightOutcome::Pending),
            ready: Condvar::new(),
            is_index,
            superseded: AtomicBool::new(false),
        }
    }

    fn try_complete_with<F>(&self, status: DocumentSourceStatus, on_publish: F) -> PublishOutcome
    where
        F: FnOnce(),
    {
        let Ok(mut guard) = self.state.lock() else {
            return PublishOutcome::AlreadySettled;
        };
        match &*guard {
            InFlightOutcome::Pending => {
                on_publish();
                *guard = InFlightOutcome::Completed(status);
                self.ready.notify_all();
                PublishOutcome::Published
            }
            InFlightOutcome::SupersededBy(replacement) => {
                PublishOutcome::Superseded(Arc::clone(replacement))
            }
            InFlightOutcome::Completed(_) | InFlightOutcome::Retry => {
                PublishOutcome::AlreadySettled
            }
        }
    }

    fn try_supersede(&self, replacement: Arc<InFlightSlot>) -> bool {
        let Ok(mut guard) = self.state.lock() else {
            return false;
        };
        if matches!(*guard, InFlightOutcome::Pending) {
            self.superseded.store(true, Ordering::Release);
            *guard = InFlightOutcome::SupersededBy(replacement);
            self.ready.notify_all();
            true
        } else {
            false
        }
    }

    fn try_fail_to_retry_with<F>(&self, on_fail: F) -> PublishOutcome
    where
        F: FnOnce(),
    {
        let Ok(mut guard) = self.state.lock() else {
            return PublishOutcome::AlreadySettled;
        };
        match &*guard {
            InFlightOutcome::Pending => {
                on_fail();
                *guard = InFlightOutcome::Retry;
                self.ready.notify_all();
                PublishOutcome::Published
            }
            InFlightOutcome::SupersededBy(replacement) => {
                PublishOutcome::Superseded(Arc::clone(replacement))
            }
            InFlightOutcome::Completed(_) | InFlightOutcome::Retry => {
                PublishOutcome::AlreadySettled
            }
        }
    }

    fn wait(&self) -> Option<DocumentSourceStatus> {
        let mut next_slot: Option<Arc<InFlightSlot>> = None;
        for _ in 0..8 {
            let slot: &InFlightSlot = match next_slot.as_deref() {
                Some(inner) => inner,
                None => self,
            };
            let outcome = {
                let guard = slot.state.lock().ok()?;
                let settled = slot
                    .ready
                    .wait_while(guard, |outcome| matches!(outcome, InFlightOutcome::Pending))
                    .ok()?;
                settled.clone()
            };
            match outcome {
                InFlightOutcome::Completed(status) => return Some(status),
                InFlightOutcome::SupersededBy(replacement) => {
                    next_slot = Some(replacement);
                }
                InFlightOutcome::Pending | InFlightOutcome::Retry => return None,
            }
        }
        None
    }
}

enum InFlightRole {
    Leader(SourceVerificationFlight),
    Follower(Arc<InFlightSlot>),
}

/// RAII guard for an active singleflight source-verification or windowed-TXT
/// indexing pass (#218).
///
/// Calling [`Self::complete`] delivers the verified status to all waiting
/// callers for the same `(document_id, file_path, expected_file_hash)`.
/// Dropping without completing (on error, cancellation, or panic) releases the
/// slot and wakes waiters to retry cleanly.
pub(crate) struct SourceVerificationFlight {
    cache: SourceVerificationCache,
    key: InFlightKey,
    slot: Arc<InFlightSlot>,
    completed: bool,
}

impl SourceVerificationFlight {
    pub(crate) fn complete(self, status: DocumentSourceStatus) {
        let _ = self.try_complete_with(status, || {});
    }

    fn try_complete_with<F>(mut self, status: DocumentSourceStatus, on_publish: F) -> PublishOutcome
    where
        F: FnOnce(),
    {
        self.completed = true;
        let outcome = self.slot.try_complete_with(status, on_publish);
        if matches!(outcome, PublishOutcome::Published) {
            self.cache.remove_in_flight_slot(&self.key, &self.slot);
        }
        outcome
    }

    fn publish_or_follow<F>(self, status: DocumentSourceStatus, on_publish: F) -> LeaderPublish
    where
        F: FnOnce(),
    {
        match self.try_complete_with(status.clone(), on_publish) {
            PublishOutcome::Published => LeaderPublish::Done(status),
            PublishOutcome::Superseded(replacement) => match replacement.wait() {
                Some(replacement_status) => LeaderPublish::Done(replacement_status),
                None => LeaderPublish::RetryOuter,
            },
            PublishOutcome::AlreadySettled => LeaderPublish::RetryOuter,
        }
    }

    fn fail_or_follow<F>(mut self, err: CoreError, on_fail: F) -> LeaderFailure
    where
        F: FnOnce(),
    {
        self.completed = true;
        let outcome = self.slot.try_fail_to_retry_with(on_fail);
        if matches!(outcome, PublishOutcome::Published) {
            self.cache.remove_in_flight_slot(&self.key, &self.slot);
        }
        match outcome {
            PublishOutcome::Published => LeaderFailure::ReturnErr(err),
            PublishOutcome::Superseded(replacement) => match replacement.wait() {
                Some(replacement_status) => LeaderFailure::Done(replacement_status),
                None => LeaderFailure::RetryOuter,
            },
            PublishOutcome::AlreadySettled => LeaderFailure::RetryOuter,
        }
    }

    fn superseded_flag(&self) -> &AtomicBool {
        &self.slot.superseded
    }

    fn is_superseded(&self) -> bool {
        self.slot.superseded.load(Ordering::Acquire)
    }

    /// Waits for the superseding indexing pass (if any) without mutating the
    /// already-transitioned slot on drop.
    fn wait_if_superseded(mut self) -> Option<DocumentSourceStatus> {
        self.completed = true;
        self.cache.remove_in_flight_slot(&self.key, &self.slot);
        self.slot.wait()
    }
}

impl Drop for SourceVerificationFlight {
    fn drop(&mut self) {
        if !self.completed {
            self.cache.remove_in_flight_slot(&self.key, &self.slot);
            let _ = self.slot.try_fail_to_retry_with(|| {});
        }
    }
}

/// Session-scoped cache and singleflight coordinator of verified file hashes
/// keyed by `document_id` (#218).
///
/// Created empty on each app launch so every opened document gets at least one
/// full SHA-256 pass per launch, while overlapping launch/switch/jump checks
/// coalesce onto one in-flight pass and repeated checks skip re-reading
/// unchanged files when platform metadata provides both stable file identity
/// and an unforgeable change timestamp outside the coarse timestamp window.
#[derive(Debug, Clone)]
pub struct SourceVerificationCache {
    entries: Arc<Mutex<HashMap<String, CachedVerifiedSource>>>,
    in_flight: Arc<Mutex<HashMap<InFlightKey, Arc<InFlightSlot>>>>,
    allow_session_cache: bool,
}

impl Default for SourceVerificationCache {
    fn default() -> Self {
        Self::new()
    }
}

impl SourceVerificationCache {
    pub fn new() -> Self {
        Self {
            entries: Arc::new(Mutex::new(HashMap::new())),
            in_flight: Arc::new(Mutex::new(HashMap::new())),
            allow_session_cache: true,
        }
    }

    #[cfg(test)]
    fn new_without_session_cache() -> Self {
        Self {
            entries: Arc::new(Mutex::new(HashMap::new())),
            in_flight: Arc::new(Mutex::new(HashMap::new())),
            allow_session_cache: false,
        }
    }

    pub fn record(
        &self,
        document_id: &str,
        file_path: &Path,
        fingerprint: FileFingerprint,
        file_hash: &str,
        hashed_at: SystemTime,
    ) {
        if let Ok(mut guard) = self.entries.lock() {
            guard.insert(
                document_id.to_owned(),
                CachedVerifiedSource {
                    file_path: file_path.to_path_buf(),
                    fingerprint,
                    file_hash: file_hash.to_owned(),
                    hashed_at,
                },
            );
        }
    }

    pub fn invalidate(&self, document_id: &str) {
        self.invalidate_entries_only(document_id);
        if let Ok(mut guard) = self.in_flight.lock() {
            guard.retain(|key, _| key.document_id != document_id);
        }
    }

    fn invalidate_entries_only(&self, document_id: &str) {
        if let Ok(mut guard) = self.entries.lock() {
            guard.remove(document_id);
        }
    }

    fn remove_in_flight_slot(&self, key: &InFlightKey, slot: &Arc<InFlightSlot>) {
        if let Ok(mut guard) = self.in_flight.lock()
            && guard.get(key).is_some_and(|cur| Arc::ptr_eq(cur, slot))
        {
            guard.remove(key);
        }
    }

    fn join_or_start(&self, key: InFlightKey) -> InFlightRole {
        if let Ok(mut guard) = self.in_flight.lock() {
            if let Some(existing) = guard.get(&key) {
                return InFlightRole::Follower(Arc::clone(existing));
            }
            let slot = Arc::new(InFlightSlot::new(false));
            guard.insert(key.clone(), Arc::clone(&slot));
            return InFlightRole::Leader(SourceVerificationFlight {
                cache: self.clone(),
                key,
                slot,
                completed: false,
            });
        }
        InFlightRole::Leader(SourceVerificationFlight {
            cache: self.clone(),
            key,
            slot: Arc::new(InFlightSlot::new(false)),
            completed: false,
        })
    }

    /// Registers an external windowed-TXT indexing pass as the in-flight leader
    /// for `(document_id, file_path, expected_file_hash)`.
    ///
    /// If an ordinary verification pass is already in flight for the exact same
    /// version, this takes over leadership, signals the ordinary pass to abort
    /// its redundant read, and wakes any waiters so they coalesce onto the
    /// single indexing pass (#218).
    pub(crate) fn takeover_or_begin_external_leader(
        &self,
        document_id: &str,
        file_path: &Path,
        expected_file_hash: &str,
    ) -> Option<SourceVerificationFlight> {
        let key = InFlightKey {
            document_id: document_id.to_owned(),
            file_path: file_path.to_path_buf(),
            expected_file_hash: expected_file_hash.to_owned(),
        };
        let mut guard = self.in_flight.lock().ok()?;
        let slot = Arc::new(InFlightSlot::new(true));
        if let Some(existing) = guard.get(&key) {
            if existing.is_index {
                return None;
            }
            // Atomically claim publication rights on the existing slot if it is
            // still `Pending`; if it already settled, leave its outcome intact.
            let _ = existing.try_supersede(Arc::clone(&slot));
        }
        guard.insert(key.clone(), Arc::clone(&slot));
        Some(SourceVerificationFlight {
            cache: self.clone(),
            key,
            slot,
            completed: false,
        })
    }

    fn get_verified_hash(
        &self,
        document_id: &str,
        path: &Path,
        current: &FileFingerprint,
        now: SystemTime,
    ) -> Option<String> {
        let guard = self.entries.lock().ok()?;
        let entry = guard.get(document_id)?;
        entry
            .matches(path, current, now, self.allow_session_cache)
            .then(|| entry.file_hash.clone())
    }
}

fn missing_document_source_status(document_id: &str) -> DocumentSourceStatus {
    DocumentSourceStatus {
        document_id: document_id.to_owned(),
        state: DocumentSourceState::Missing,
        current_file_hash: None,
        file_size_bytes: None,
    }
}

fn build_document_source_status(
    document_id: &str,
    expected_file_hash: &str,
    current_hash: String,
    file_size_bytes: u64,
) -> DocumentSourceStatus {
    let state = if current_hash == expected_file_hash {
        DocumentSourceState::Ok
    } else {
        DocumentSourceState::Changed
    };
    DocumentSourceStatus {
        document_id: document_id.to_owned(),
        state,
        current_file_hash: Some(current_hash),
        file_size_bytes: Some(file_size_bytes),
    }
}

fn is_missing_path_error(err: &std::io::Error) -> bool {
    matches!(
        err.kind(),
        std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
    )
}

enum StatFingerprintOutcome {
    Present(FileFingerprint),
    Missing,
}

fn stat_path_fingerprint(path: &Path) -> CoreResult<StatFingerprintOutcome> {
    match std::fs::metadata(path) {
        Ok(meta) if meta.is_file() => Ok(StatFingerprintOutcome::Present(
            FileFingerprint::from_metadata(&meta),
        )),
        Ok(_) => Ok(StatFingerprintOutcome::Missing),
        Err(err) if is_missing_path_error(&err) => Ok(StatFingerprintOutcome::Missing),
        Err(err) => Err(err.into()),
    }
}

/// Checks whether `document`'s file on disk is present and matches its recorded
/// SHA-256 `file_hash`, reusing a session-scoped [`SourceVerificationCache`]
/// entry when platform metadata proves the file is unchanged and coalescing
/// concurrent checks onto one same-handle pass (#218).
pub fn verify_document_file_cached(
    document: &Document,
    cache: &SourceVerificationCache,
) -> CoreResult<DocumentSourceStatus> {
    verify_document_file_cached_impl(document, cache, |file, _path, superseded| {
        hash_open_file_with_cancel(file, superseded)
    })
}

/// Same as [`verify_document_file_cached`] with an injectable file hasher for tests.
pub fn verify_document_file_cached_with_hasher<F>(
    document: &Document,
    cache: &SourceVerificationCache,
    mut hasher: F,
) -> CoreResult<DocumentSourceStatus>
where
    F: FnMut(&Path) -> CoreResult<String>,
{
    verify_document_file_cached_impl(document, cache, |_file, path, _superseded| hasher(path))
}

#[cfg(test)]
pub(crate) fn verify_document_file_cached_with_cancel_hasher<F>(
    document: &Document,
    cache: &SourceVerificationCache,
    mut hasher: F,
) -> CoreResult<DocumentSourceStatus>
where
    F: FnMut(&mut std::fs::File, &Path, &AtomicBool) -> CoreResult<String>,
{
    verify_document_file_cached_impl(document, cache, |file, path, superseded| {
        hasher(file, path, superseded)
    })
}

fn verify_document_file_cached_impl<F>(
    document: &Document,
    cache: &SourceVerificationCache,
    mut hash_fn: F,
) -> CoreResult<DocumentSourceStatus>
where
    F: FnMut(&mut std::fs::File, &Path, &AtomicBool) -> CoreResult<String>,
{
    const MAX_HASH_ATTEMPTS: usize = 4;
    const MAX_FOLLOWER_RETRIES: usize = 6;

    if document.path_detached_at.is_some() {
        cache.invalidate(&document.id);
        return Ok(missing_document_source_status(&document.id));
    }

    let path = Path::new(&document.file_path);
    let key = InFlightKey {
        document_id: document.id.clone(),
        file_path: path.to_path_buf(),
        expected_file_hash: document.file_hash.clone(),
    };

    'outer: for _ in 0..MAX_FOLLOWER_RETRIES {
        let quick_fingerprint = match stat_path_fingerprint(path)? {
            StatFingerprintOutcome::Present(fp) => fp,
            StatFingerprintOutcome::Missing => {
                cache.invalidate(&document.id);
                return Ok(missing_document_source_status(&document.id));
            }
        };
        let now = SystemTime::now();
        if let Some(cached_hash) =
            cache.get_verified_hash(&document.id, path, &quick_fingerprint, now)
        {
            return Ok(build_document_source_status(
                &document.id,
                &document.file_hash,
                cached_hash,
                quick_fingerprint.len,
            ));
        }

        let leader = match cache.join_or_start(key.clone()) {
            InFlightRole::Leader(flight) => flight,
            InFlightRole::Follower(slot) => {
                if let Some(status) = slot.wait() {
                    return Ok(status);
                }
                continue;
            }
        };

        // Re-check cache once as leader in case the previous leader just populated it.
        match stat_path_fingerprint(path) {
            Ok(StatFingerprintOutcome::Present(fp)) => {
                if let Some(cached_hash) =
                    cache.get_verified_hash(&document.id, path, &fp, SystemTime::now())
                {
                    let status = build_document_source_status(
                        &document.id,
                        &document.file_hash,
                        cached_hash,
                        fp.len,
                    );
                    match leader.publish_or_follow(status, || {}) {
                        LeaderPublish::Done(resolved) => return Ok(resolved),
                        LeaderPublish::RetryOuter => continue 'outer,
                    }
                }
            }
            Ok(StatFingerprintOutcome::Missing) => {}
            Err(err) => match leader.fail_or_follow(err, || {}) {
                LeaderFailure::ReturnErr(err) => return Err(err),
                LeaderFailure::Done(resolved) => return Ok(resolved),
                LeaderFailure::RetryOuter => continue 'outer,
            },
        }

        // Bounded same-handle verification loop so digest, size, and fingerprint
        // always describe one stable file version (#218).
        for _ in 0..MAX_HASH_ATTEMPTS {
            if leader.is_superseded() {
                if let Some(status) = leader.wait_if_superseded() {
                    return Ok(status);
                }
                continue 'outer;
            }
            let hashed_at = SystemTime::now();
            let mut file = match std::fs::File::open(path) {
                Ok(file) => file,
                Err(err) if is_missing_path_error(&err) => {
                    let status = missing_document_source_status(&document.id);
                    match leader.publish_or_follow(status, || {
                        cache.invalidate_entries_only(&document.id);
                    }) {
                        LeaderPublish::Done(resolved) => return Ok(resolved),
                        LeaderPublish::RetryOuter => continue 'outer,
                    }
                }
                Err(err) => match leader.fail_or_follow(err.into(), || {}) {
                    LeaderFailure::ReturnErr(err) => return Err(err),
                    LeaderFailure::Done(resolved) => return Ok(resolved),
                    LeaderFailure::RetryOuter => continue 'outer,
                },
            };
            let before_meta = match file.metadata() {
                Ok(meta) if meta.is_file() => meta,
                Ok(_) => {
                    let status = missing_document_source_status(&document.id);
                    match leader.publish_or_follow(status, || {
                        cache.invalidate_entries_only(&document.id);
                    }) {
                        LeaderPublish::Done(resolved) => return Ok(resolved),
                        LeaderPublish::RetryOuter => continue 'outer,
                    }
                }
                Err(err) if is_missing_path_error(&err) => {
                    let status = missing_document_source_status(&document.id);
                    match leader.publish_or_follow(status, || {
                        cache.invalidate_entries_only(&document.id);
                    }) {
                        LeaderPublish::Done(resolved) => return Ok(resolved),
                        LeaderPublish::RetryOuter => continue 'outer,
                    }
                }
                Err(err) => match leader.fail_or_follow(err.into(), || {}) {
                    LeaderFailure::ReturnErr(err) => return Err(err),
                    LeaderFailure::Done(resolved) => return Ok(resolved),
                    LeaderFailure::RetryOuter => continue 'outer,
                },
            };
            let before_fd = FileFingerprint::from_metadata(&before_meta);
            let before_path = match stat_path_fingerprint(path) {
                Ok(StatFingerprintOutcome::Present(fp)) => fp,
                Ok(StatFingerprintOutcome::Missing) => {
                    let status = missing_document_source_status(&document.id);
                    match leader.publish_or_follow(status, || {
                        cache.invalidate_entries_only(&document.id);
                    }) {
                        LeaderPublish::Done(resolved) => return Ok(resolved),
                        LeaderPublish::RetryOuter => continue 'outer,
                    }
                }
                Err(err) => match leader.fail_or_follow(err, || {}) {
                    LeaderFailure::ReturnErr(err) => return Err(err),
                    LeaderFailure::Done(resolved) => return Ok(resolved),
                    LeaderFailure::RetryOuter => continue 'outer,
                },
            };
            if before_fd != before_path {
                if !leader.is_superseded() {
                    cache.invalidate_entries_only(&document.id);
                }
                continue;
            }

            let current_hash = match hash_fn(&mut file, path, leader.superseded_flag()) {
                Ok(hash) => hash,
                Err(CoreError::Io(err)) if is_missing_path_error(&err) => {
                    let status = missing_document_source_status(&document.id);
                    match leader.publish_or_follow(status, || {
                        cache.invalidate_entries_only(&document.id);
                    }) {
                        LeaderPublish::Done(resolved) => return Ok(resolved),
                        LeaderPublish::RetryOuter => continue 'outer,
                    }
                }
                Err(err) => match leader.fail_or_follow(err, || {}) {
                    LeaderFailure::ReturnErr(err) => return Err(err),
                    LeaderFailure::Done(resolved) => return Ok(resolved),
                    LeaderFailure::RetryOuter => continue 'outer,
                },
            };

            let after_fd = match file.metadata() {
                Ok(meta) if meta.is_file() => FileFingerprint::from_metadata(&meta),
                _ => {
                    if !leader.is_superseded() {
                        cache.invalidate_entries_only(&document.id);
                    }
                    continue;
                }
            };
            let after_path = match stat_path_fingerprint(path) {
                Ok(StatFingerprintOutcome::Present(fp)) => fp,
                Ok(StatFingerprintOutcome::Missing) => {
                    let status = missing_document_source_status(&document.id);
                    match leader.publish_or_follow(status, || {
                        cache.invalidate_entries_only(&document.id);
                    }) {
                        LeaderPublish::Done(resolved) => return Ok(resolved),
                        LeaderPublish::RetryOuter => continue 'outer,
                    }
                }
                Err(err) => match leader.fail_or_follow(err, || {}) {
                    LeaderFailure::ReturnErr(err) => return Err(err),
                    LeaderFailure::Done(resolved) => return Ok(resolved),
                    LeaderFailure::RetryOuter => continue 'outer,
                },
            };

            if before_fd == after_fd && after_fd == after_path {
                let status = build_document_source_status(
                    &document.id,
                    &document.file_hash,
                    current_hash.clone(),
                    after_fd.len,
                );
                match leader.publish_or_follow(status, || {
                    cache.record(
                        &document.id,
                        path,
                        after_fd.clone(),
                        &current_hash,
                        hashed_at,
                    );
                }) {
                    LeaderPublish::Done(resolved) => return Ok(resolved),
                    LeaderPublish::RetryOuter => continue 'outer,
                }
            }

            if !leader.is_superseded() {
                cache.invalidate_entries_only(&document.id);
            }
        }

        match leader.fail_or_follow(
            CoreError::InvalidGraph(
                "the file changed on disk while verifying — please try again".to_owned(),
            ),
            || {
                cache.invalidate_entries_only(&document.id);
            },
        ) {
            LeaderFailure::ReturnErr(err) => return Err(err),
            LeaderFailure::Done(resolved) => return Ok(resolved),
            LeaderFailure::RetryOuter => continue 'outer,
        }
    }

    Err(CoreError::InvalidGraph(
        "source verification was interrupted repeatedly — please try again".to_owned(),
    ))
}

/// Checks whether `document`'s file on disk is present and matches its recorded
/// SHA-256 `file_hash`, without touching the database.
pub fn verify_document_file(document: &Document) -> CoreResult<DocumentSourceStatus> {
    verify_document_file_with_hasher(document, hash_file)
}

/// Same as [`verify_document_file`] with an injectable file hasher for tests.
pub fn verify_document_file_with_hasher<F>(
    document: &Document,
    hasher: F,
) -> CoreResult<DocumentSourceStatus>
where
    F: FnOnce(&Path) -> CoreResult<String>,
{
    if document.path_detached_at.is_some() {
        return Ok(missing_document_source_status(&document.id));
    }
    let path = Path::new(&document.file_path);
    let metadata = match std::fs::metadata(path) {
        Ok(meta) if meta.is_file() => meta,
        _ => {
            return Ok(DocumentSourceStatus {
                document_id: document.id.clone(),
                state: DocumentSourceState::Missing,
                current_file_hash: None,
                file_size_bytes: None,
            });
        }
    };
    let current_hash = hasher(path)?;
    let state = if current_hash == document.file_hash {
        DocumentSourceState::Ok
    } else {
        DocumentSourceState::Changed
    };
    Ok(DocumentSourceStatus {
        document_id: document.id.clone(),
        state,
        current_file_hash: Some(current_hash),
        file_size_bytes: Some(metadata.len()),
    })
}

fn document_format_for_path(path: &Path) -> CoreResult<DocumentFormat> {
    let extension = path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or_default();
    DocumentFormat::from_extension(extension)
}

fn validate_relink_format(
    expected_format: DocumentFormat,
    new_path: &Path,
) -> CoreResult<DocumentFormat> {
    let format = document_format_for_path(new_path)?;
    if format != expected_format {
        return Err(CoreError::UnsupportedFormat(format!(
            "cannot relink a {} document to a {} file",
            expected_format.as_str(),
            format.as_str()
        )));
    }
    Ok(format)
}

fn get_document_in_conn(conn: &Connection, document_id: &str) -> CoreResult<Document> {
    conn.query_row(
        &format!("{DOCUMENT_SELECT} WHERE id = ?1"),
        [document_id],
        map_document,
    )
    .optional()?
    .ok_or_else(|| not_found("document", document_id))
}

fn paths_refer_to_same_file(a: &Path, b: &Path) -> bool {
    if a == b {
        return true;
    }
    match (std::fs::canonicalize(a), std::fs::canonicalize(b)) {
        (Ok(ca), Ok(cb)) => ca == cb,
        _ => false,
    }
}

fn document_has_user_records(conn: &Connection, document_id: &str) -> CoreResult<bool> {
    let has_records: bool = conn.query_row(
        "SELECT EXISTS (SELECT 1 FROM annotations WHERE document_id = ?1)
             OR EXISTS (SELECT 1 FROM bookmarks WHERE document_id = ?1)",
        [document_id],
        |row| row.get(0),
    )?;
    Ok(has_records)
}

/// Returns `Some((original_layout, duplicate_layout))` when `duplicate` has a
/// persisted PDF layout that differs from `existing`'s effective PDF layout.
///
/// Historical `pdf_document_layouts` rows do not distinguish an automatically
/// inherited first-read layout from a manual save, and `INSERT OR REPLACE`
/// reorders `rowid` on later edits. Whenever the two layouts differ, relink
/// asks the reader to choose which layout to keep instead of guessing (#214).
fn differing_duplicate_pdf_layouts(
    conn: &Connection,
    duplicate: &Document,
    existing: &Document,
) -> CoreResult<Option<(PdfLayout, PdfLayout)>> {
    if duplicate.format != DocumentFormat::Pdf || existing.format != DocumentFormat::Pdf {
        return Ok(None);
    }
    let dup_layout: Option<PdfLayout> = conn
        .query_row(
            &format!("{PDF_LAYOUT_SELECT} WHERE document_id = ?1"),
            [&duplicate.id],
            map_pdf_layout,
        )
        .optional()?;
    let Some(dup_layout) = dup_layout else {
        return Ok(None);
    };
    let existing_layout: Option<PdfLayout> = conn
        .query_row(
            &format!("{PDF_LAYOUT_SELECT} WHERE document_id = ?1"),
            [&existing.id],
            map_pdf_layout,
        )
        .optional()?;
    let effective_existing = existing_layout.unwrap_or_default();
    if dup_layout == effective_existing {
        return Ok(None);
    }
    Ok(Some((effective_existing, dup_layout)))
}

/// Whether `duplicate` is a same-source duplicate of `existing` that holds no
/// highlights, bookmarks, or cards of its own (#214).
fn is_same_source_unrecorded_duplicate(
    conn: &Connection,
    duplicate: &Document,
    existing: &Document,
) -> CoreResult<bool> {
    if duplicate.id == existing.id
        || duplicate.format != existing.format
        || duplicate.path_detached_at.is_some()
        || existing.path_detached_at.is_some()
    {
        return Ok(false);
    }
    if !paths_refer_to_same_file(
        Path::new(&duplicate.file_path),
        Path::new(&existing.file_path),
    ) {
        return Ok(false);
    }
    Ok(!document_has_user_records(conn, &duplicate.id)?)
}

fn find_document_by_path_for_registration(
    conn: &Connection,
    path: &Path,
    format: DocumentFormat,
    exclude_id: Option<&str>,
    require_user_records: bool,
) -> CoreResult<Option<Document>> {
    let file_path = path.to_string_lossy();
    let records_predicate = if require_user_records {
        "AND (EXISTS (SELECT 1 FROM annotations a WHERE a.document_id = d.id)
              OR EXISTS (SELECT 1 FROM bookmarks b WHERE b.document_id = d.id))"
    } else {
        ""
    };
    let exact_sql = format!(
        "SELECT d.id
         FROM documents d
         WHERE d.file_path = ?1 AND d.format = ?2
           AND d.path_detached_at IS NULL
           AND (?3 IS NULL OR d.id != ?3)
           {records_predicate}
         ORDER BY
             (EXISTS (SELECT 1 FROM annotations a WHERE a.document_id = d.id)
              OR EXISTS (SELECT 1 FROM bookmarks b WHERE b.document_id = d.id)) DESC,
             d.created_at ASC,
             d.id ASC
         LIMIT 1"
    );
    let exact_id: Option<String> = conn
        .query_row(
            &exact_sql,
            params![file_path, format.as_str(), exclude_id],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(id) = exact_id {
        return get_document_in_conn(conn, &id).map(Some);
    }

    // Fallback: match when an existing document of the same format resolves to
    // the same canonical file on disk (e.g. symlink vs direct path, or macOS
    // `/var` vs `/private/var`).
    let Ok(canonical_target) = std::fs::canonicalize(path) else {
        return Ok(None);
    };
    let fallback_sql = format!(
        "SELECT d.id, d.file_path
         FROM documents d
         WHERE d.format = ?1
           AND d.path_detached_at IS NULL
           AND (?2 IS NULL OR d.id != ?2)
           {records_predicate}
         ORDER BY
             (EXISTS (SELECT 1 FROM annotations a WHERE a.document_id = d.id)
              OR EXISTS (SELECT 1 FROM bookmarks b WHERE b.document_id = d.id)) DESC,
             d.created_at ASC,
             d.id ASC"
    );
    let mut stmt = conn.prepare(&fallback_sql)?;
    let rows = stmt.query_map(params![format.as_str(), exclude_id], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    for row in rows {
        let (id, existing_path) = row?;
        if std::fs::canonicalize(&existing_path)
            .is_ok_and(|existing_canonical| existing_canonical == canonical_target)
        {
            return get_document_in_conn(conn, &id).map(Some);
        }
    }
    Ok(None)
}

fn upsert_document_with_hash(
    conn: &Connection,
    path: &Path,
    file_hash: &str,
) -> CoreResult<(Document, Vec<String>)> {
    let format = document_format_for_path(path)?;
    let resolved_path = canonicalize_if_symlink(path);
    let file_path = resolved_path.to_string_lossy();
    let title = path
        .file_stem()
        .map(|stem| stem.to_string_lossy().into_owned())
        .unwrap_or_else(|| file_path.clone().into_owned());

    // 1. Same content hash: reuse the existing document and track moves/renames,
    //    unless this hash belongs to a legacy same-source empty duplicate sitting
    //    beside an annotated/bookmarked original at the same path (#214).
    if let Some(hash_doc) = conn
        .query_row(
            &format!("{DOCUMENT_SELECT} WHERE file_hash = ?1"),
            [file_hash],
            map_document,
        )
        .optional()?
    {
        if paths_refer_to_same_file(Path::new(&hash_doc.file_path), &resolved_path)
            && let Some(original) = find_document_by_path_for_registration(
                conn,
                &resolved_path,
                format,
                Some(&hash_doc.id),
                true,
            )?
            && is_same_source_unrecorded_duplicate(conn, &hash_doc, &original)?
        {
            conn.execute(
                "UPDATE documents
                 SET file_path = ?2,
                     last_opened_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
                     hidden_from_recent_at = NULL
                 WHERE id = ?1",
                params![original.id, file_path],
            )?;
            return Ok((get_document_in_conn(conn, &original.id)?, Vec::new()));
        }

        // When a previously detached document reclaims a path currently claimed
        // by another document of the same format (e.g. restoring A's original
        // bytes over B after B was opened as a new document), transfer active
        // path ownership atomically in this transaction (#234).
        let detached_ids = if hash_doc.path_detached_at.is_some() {
            let displaced_ids = find_additional_same_path_document_ids(
                conn,
                &resolved_path,
                hash_doc.format,
                &hash_doc.id,
                None,
            )?;
            for displaced_id in &displaced_ids {
                conn.execute(
                    "UPDATE documents
                     SET path_detached_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
                     WHERE id = ?1",
                    [displaced_id],
                )?;
            }
            displaced_ids
        } else {
            Vec::new()
        };

        conn.execute(
            "UPDATE documents
             SET file_path = ?2,
                 path_detached_at = NULL,
                 last_opened_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
                 hidden_from_recent_at = NULL
             WHERE id = ?1",
            params![hash_doc.id, file_path],
        )?;
        return Ok((get_document_in_conn(conn, &hash_doc.id)?, detached_ids));
    }

    // 2. Same path with changed bytes (#214): reuse the existing document and
    // keep its stored `file_hash` so source verification reports `Changed` and
    // shows the recovery screen instead of creating an empty duplicate.
    if let Some(existing) =
        find_document_by_path_for_registration(conn, &resolved_path, format, None, false)?
    {
        conn.execute(
            "UPDATE documents
             SET file_path = ?2,
                 last_opened_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
                 hidden_from_recent_at = NULL
             WHERE id = ?1",
            params![existing.id, file_path],
        )?;
        return Ok((get_document_in_conn(conn, &existing.id)?, Vec::new()));
    }

    // 3. Brand-new document (ON CONFLICT remains race-safe across connections).
    conn.execute(
        "INSERT INTO documents (id, title, file_path, file_hash, format, encoding, last_opened_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
         ON CONFLICT (file_hash) DO UPDATE SET
             file_path = excluded.file_path,
             last_opened_at = excluded.last_opened_at,
             hidden_from_recent_at = NULL",
        params![
            new_id(),
            title,
            file_path,
            file_hash,
            format.as_str(),
            UTF8_LABEL
        ],
    )?;
    let document = conn.query_row(
        &format!("{DOCUMENT_SELECT} WHERE file_hash = ?1"),
        [file_hash],
        map_document,
    )?;
    Ok((document, Vec::new()))
}

fn is_existing_regular_file(path: &Path) -> bool {
    std::fs::metadata(path).is_ok_and(|meta| meta.is_file())
}

struct VerifiedLanTarget {
    format: String,
    file_hash: String,
    hidden_from_recent_at: Option<String>,
    cursor: CursorSnapshot,
}

/// Shared publish-locked target check used by LAN import writes that can unhide
/// a document (`restore_document_to_recent_for_target`,
/// `replace_cursor_if_for_target`, and `import_bookmarks_for_target`): ensures
/// the row still exists, its `file_hash` and `file_path` still match, and the
/// on-disk file is still present before mutating SQLite (#225).
fn verify_lan_target_in_tx(
    tx: &Transaction<'_>,
    document_id: &str,
    expected_file_hash: &str,
    expected_file_path: &str,
    action: &str,
) -> CoreResult<VerifiedLanTarget> {
    let (format, file_hash, file_path, hidden_from_recent_at, path_detached_at, cursor): (
        String,
        String,
        String,
        Option<String>,
        Option<String>,
        CursorSnapshot,
    ) = tx
        .query_row(
            "SELECT format, file_hash, file_path, hidden_from_recent_at, path_detached_at,
                    last_cursor_anchor, last_progress
             FROM documents
             WHERE id = ?1",
            [document_id],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    CursorSnapshot {
                        anchor: optional_json_column(row, 5)?,
                        progress: row.get(6)?,
                    },
                ))
            },
        )
        .optional()?
        .ok_or_else(|| not_found("document", document_id))?;

    if file_hash != expected_file_hash {
        return Err(CoreError::LanHashMismatch(format!(
            "target document file hash changed before {action}"
        )));
    }
    if file_path != expected_file_path {
        return Err(CoreError::LanHashMismatch(format!(
            "target document file path changed before {action}"
        )));
    }
    if path_detached_at.is_some() || !is_existing_regular_file(Path::new(&file_path)) {
        return Err(not_found("document_file", document_id));
    }

    Ok(VerifiedLanTarget {
        format,
        file_hash,
        hidden_from_recent_at,
        cursor,
    })
}

fn ensure_existing_regular_file(path: &Path) -> CoreResult<()> {
    let meta = std::fs::metadata(path).map_err(|err| {
        if err.kind() == std::io::ErrorKind::NotFound {
            CoreError::Io(std::io::Error::new(
                std::io::ErrorKind::NotFound,
                format!("document file is missing: {}", path.display()),
            ))
        } else {
            CoreError::Io(err)
        }
    })?;
    if meta.is_dir() {
        return Err(CoreError::IsDirectory(path.display().to_string()));
    }
    if !meta.is_file() {
        return Err(CoreError::Io(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            format!("document path is not a regular file: {}", path.display()),
        )));
    }
    Ok(())
}

fn ensure_valid_import_target_file(path: &Path) -> CoreResult<()> {
    let meta = std::fs::symlink_metadata(path).map_err(|err| {
        if err.kind() == std::io::ErrorKind::NotFound {
            CoreError::Io(std::io::Error::new(
                std::io::ErrorKind::NotFound,
                format!("published import target is missing: {}", path.display()),
            ))
        } else {
            CoreError::Io(err)
        }
    })?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err(CoreError::Io(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            format!(
                "published import target must be a regular file: {}",
                path.display()
            ),
        )));
    }
    Ok(())
}

fn import_document_in_conn(
    conn: &Connection,
    path: &Path,
    file_hash: &str,
    sanitized_title: &str,
    format: DocumentFormat,
) -> CoreResult<ImportDocumentResult> {
    if let Some(existing) = conn
        .query_row(
            &format!("{DOCUMENT_SELECT} WHERE file_hash = ?1"),
            [file_hash],
            map_document,
        )
        .optional()?
    {
        if existing.path_detached_at.is_some()
            || !is_existing_regular_file(Path::new(&existing.file_path))
        {
            ensure_valid_import_target_file(path)?;
            // Preserve the missing record's validated extension (critical for
            // `.md`/`.markdown` under `format: "txt"`, `R2-01` / `R3-08`):
            // refuse to repair a missing record with a mismatched extension.
            let existing_ext = Path::new(&existing.file_path)
                .extension()
                .and_then(|ext| ext.to_str())
                .and_then(|ext| validate_extension(existing.format, ext).ok());
            let incoming_ext = path
                .extension()
                .and_then(|ext| ext.to_str())
                .and_then(|ext| validate_extension(format, ext).ok());
            if let Some(required_ext) = existing_ext
                && incoming_ext.as_deref() != Some(required_ext.as_str())
            {
                return Err(CoreError::UnsupportedFormat(format!(
                    "cannot repair missing .{required_ext} document with mismatched extension"
                )));
            }
            let file_path = path.to_string_lossy();
            conn.execute(
                "UPDATE documents
                 SET file_path = ?2,
                     path_detached_at = NULL,
                     hidden_from_recent_at = NULL
                 WHERE id = ?1",
                params![existing.id, file_path],
            )?;
            let repaired = get_document_in_conn(conn, &existing.id)?;
            return Ok(ImportDocumentResult::Repaired(repaired));
        }
        if existing.hidden_from_recent_at.is_some() {
            conn.execute(
                "UPDATE documents SET hidden_from_recent_at = NULL WHERE id = ?1",
                [&existing.id],
            )?;
            let unhidden = get_document_in_conn(conn, &existing.id)?;
            return Ok(ImportDocumentResult::AlreadyPresent(unhidden));
        }
        return Ok(ImportDocumentResult::AlreadyPresent(existing));
    }

    ensure_valid_import_target_file(path)?;
    insert_imported_document_row(conn, path, file_hash, sanitized_title, format)
}

fn insert_imported_document_row(
    conn: &Connection,
    path: &Path,
    file_hash: &str,
    sanitized_title: &str,
    format: DocumentFormat,
) -> CoreResult<ImportDocumentResult> {
    let id = new_id();
    let file_path = path.to_string_lossy();
    let insert = conn.execute(
        "INSERT INTO documents (id, title, file_path, file_hash, format, encoding, last_opened_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, NULL)",
        params![
            id,
            sanitized_title,
            file_path,
            file_hash,
            format.as_str(),
            UTF8_LABEL,
        ],
    );
    match insert {
        Ok(_) => {
            let created = get_document_in_conn(conn, &id)?;
            Ok(ImportDocumentResult::Created(created))
        }
        Err(rusqlite::Error::SqliteFailure(err, _))
            if err.extended_code == rusqlite::ffi::SQLITE_CONSTRAINT_UNIQUE =>
        {
            let existing = conn.query_row(
                &format!("{DOCUMENT_SELECT} WHERE file_hash = ?1"),
                [file_hash],
                map_document,
            )?;
            Ok(ImportDocumentResult::AlreadyPresent(existing))
        }
        Err(err) => Err(err.into()),
    }
}

fn relink_document_in_conn(
    tx: &Transaction<'_>,
    document_id: &str,
    new_path: &Path,
    new_hash: &str,
    confirm_in_place: bool,
    duplicate_layout_resolution: Option<&DuplicatePdfLayoutResolution>,
) -> CoreResult<RelinkDocumentResult> {
    let existing = get_document_in_conn(tx, document_id)?;
    let resolved_path = canonicalize_if_symlink(new_path);
    if confirm_in_place {
        if existing.path_detached_at.is_some() {
            return Err(detached_document_confirm_error());
        }
    } else {
        let _format = validate_relink_format(existing.format, new_path)?;
    }

    let duplicate: Option<Document> = tx
        .query_row(
            &format!("{DOCUMENT_SELECT} WHERE file_hash = ?1 AND id != ?2"),
            params![new_hash, document_id],
            map_document,
        )
        .optional()?;
    let mut removed_document_id = None;
    let mut resolved_pdf_layout = None;
    if let Some(duplicate) = duplicate {
        let entry_name = duplicate
            .display_title
            .as_deref()
            .filter(|name| !name.trim().is_empty())
            .unwrap_or(&duplicate.title)
            .to_owned();
        if !is_same_source_unrecorded_duplicate(tx, &duplicate, &existing)? {
            let same_source = duplicate.path_detached_at.is_none()
                && existing.path_detached_at.is_none()
                && paths_refer_to_same_file(
                    Path::new(&duplicate.file_path),
                    Path::new(&existing.file_path),
                );
            let message = if same_source {
                format!(
                    "that file is already registered as \"{entry_name}\" in your library with its own highlights, bookmarks, or cards"
                )
            } else {
                format!("that file is already registered as \"{entry_name}\" in your library")
            };
            return Err(CoreError::InvalidGraph(message));
        }

        if let Some((original_layout, duplicate_layout)) =
            differing_duplicate_pdf_layouts(tx, &duplicate, &existing)?
        {
            let Some(resolution) = duplicate_layout_resolution.filter(|resolution| {
                resolution.original_file_hash == existing.file_hash
                    && resolution.target_file_hash == new_hash
                    && resolution.duplicate_document_id == duplicate.id
                    && resolution.original_layout == original_layout
                    && resolution.duplicate_layout == duplicate_layout
            }) else {
                // Either no choice was supplied yet, or the file, duplicate copy,
                // or either layout changed since the dialog was shown (#214).
                // Write nothing and present the fresh conflict snapshot.
                let previous_file_hash = existing.file_hash.clone();
                let original_file_hash = existing.file_hash.clone();
                return Ok(RelinkDocumentResult {
                    document: existing,
                    content_changed: false,
                    previous_file_hash,
                    removed_document_id: None,
                    layout_conflict: Some(DuplicatePdfLayoutConflict {
                        original_file_hash,
                        target_file_hash: new_hash.to_owned(),
                        duplicate_document_id: duplicate.id,
                        duplicate_title: entry_name,
                        original_layout,
                        duplicate_layout,
                    }),
                    resolved_pdf_layout: None,
                    detached_document_ids: Vec::new(),
                });
            };
            let chosen = match resolution.choice {
                DuplicatePdfLayoutChoice::KeepOriginal => original_layout,
                DuplicatePdfLayoutChoice::KeepDuplicate => duplicate_layout,
            };
            // Persist the chosen layout atomically before removing the duplicate row
            // so `existing` keeps the chosen setting even if it had no pinned row yet.
            tx.execute(
                "INSERT OR REPLACE INTO pdf_document_layouts
                     (document_id, display_mode, zoom_mode, scale, rotation,
                      cover_page_alone, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))",
                params![
                    document_id,
                    chosen.display_mode.as_str(),
                    chosen.zoom_mode.as_str(),
                    chosen.scale,
                    chosen.rotation,
                    chosen.cover_page_alone,
                ],
            )?;
            resolved_pdf_layout = Some(chosen);
        } else if duplicate_layout_resolution.is_some() {
            // The caller confirmed a specific layout conflict snapshot, but the
            // file, duplicate, or layout changed before commit so that conflict
            // no longer exists; never silently apply a stale confirmation (#214).
            return Err(CoreError::InvalidGraph(
                "the file or duplicate copy changed while confirming the layout — please try again"
                    .to_owned(),
            ));
        }

        tx.execute("DELETE FROM documents WHERE id = ?1", [&duplicate.id])?;
        removed_document_id = Some(duplicate.id);
    } else if duplicate_layout_resolution.is_some() {
        return Err(CoreError::InvalidGraph(
            "the file or duplicate copy changed while confirming the layout — please try again"
                .to_owned(),
        ));
    }

    let content_changed = new_hash != existing.file_hash;
    let file_path = resolved_path.to_string_lossy();
    let title = if confirm_in_place || resolved_path == Path::new(&existing.file_path) {
        existing.title.clone()
    } else {
        new_path
            .file_stem()
            .map(|stem| stem.to_string_lossy().into_owned())
            .unwrap_or_else(|| file_path.clone().into_owned())
    };

    // When a detached document is explicitly relinked onto a path currently
    // claimed by another document of the same format, transfer active path
    // ownership in the same transaction (#234).
    let detached_document_ids = if existing.path_detached_at.is_some() {
        let displaced_ids = find_additional_same_path_document_ids(
            tx,
            &resolved_path,
            existing.format,
            document_id,
            None,
        )?;
        for displaced_id in &displaced_ids {
            tx.execute(
                "UPDATE documents
                 SET path_detached_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
                 WHERE id = ?1",
                [displaced_id],
            )?;
        }
        displaced_ids
    } else {
        Vec::new()
    };

    if content_changed {
        tx.execute(
            "UPDATE documents SET
                 title = ?2,
                 file_path = ?3,
                 file_hash = ?4,
                 path_detached_at = NULL,
                 last_cursor_anchor = NULL,
                 last_progress = NULL,
                 last_opened_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
                 hidden_from_recent_at = NULL,
                 display_title = NULL
             WHERE id = ?1",
            params![document_id, title, file_path, new_hash],
        )?;
        // Old chapter/page/line labels no longer describe the revised file, including
        // soft-deleted annotations that can still be restored via Undo (#125).
        tx.execute(
            "UPDATE annotations SET location_label = NULL WHERE document_id = ?1",
            params![document_id],
        )?;
    } else {
        tx.execute(
            "UPDATE documents SET
                 title = ?2,
                 file_path = ?3,
                 path_detached_at = NULL,
                 last_opened_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
                 hidden_from_recent_at = NULL
             WHERE id = ?1",
            params![document_id, title, file_path],
        )?;
    }

    Ok(RelinkDocumentResult {
        document: get_document_in_conn(tx, document_id)?,
        content_changed,
        previous_file_hash: existing.file_hash,
        removed_document_id,
        layout_conflict: None,
        resolved_pdf_layout,
        detached_document_ids,
    })
}

fn find_additional_same_path_document_ids(
    conn: &Connection,
    resolved_path: &Path,
    format: DocumentFormat,
    exclude_id_a: &str,
    exclude_id_b: Option<&str>,
) -> CoreResult<Vec<String>> {
    let mut stmt = conn.prepare(
        "SELECT id, file_path
         FROM documents
         WHERE format = ?1
           AND path_detached_at IS NULL
           AND id != ?2
           AND (?3 IS NULL OR id != ?3)",
    )?;
    let rows = stmt
        .query_map(
            params![format.as_str(), exclude_id_a, exclude_id_b],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        )?
        .collect::<Result<Vec<_>, _>>()?;
    let mut matched = Vec::new();
    for (id, stored_path) in rows {
        if paths_refer_to_same_file(Path::new(&stored_path), resolved_path) {
            matched.push(id);
        }
    }
    Ok(matched)
}

fn open_as_new_document_in_conn(
    tx: &Transaction<'_>,
    document_id: &str,
    path: &Path,
    new_hash: &str,
) -> CoreResult<OpenAsNewDocumentResult> {
    let existing = get_document_in_conn(tx, document_id)?;
    if existing.path_detached_at.is_some() {
        return Err(detached_document_confirm_error());
    }
    if new_hash == existing.file_hash {
        return Err(CoreError::InvalidGraph(
            "the file on disk matches this document again — no new document is needed".to_owned(),
        ));
    }

    let resolved_path = canonicalize_if_symlink(path);
    let file_path = resolved_path.to_string_lossy();
    // Recovery only receives `document_id` (not the user's original symlink
    // path), so preserve the registered record's format instead of re-inferring
    // from a canonicalized symlink target whose extension may differ (#227, #234).
    let format = existing.format;
    let title = path
        .file_stem()
        .map(|stem| stem.to_string_lossy().into_owned())
        .unwrap_or_else(|| file_path.clone().into_owned());

    let existing_by_hash: Option<Document> = tx
        .query_row(
            &format!("{DOCUMENT_SELECT} WHERE file_hash = ?1 AND id != ?2"),
            params![new_hash, document_id],
            map_document,
        )
        .optional()?;
    if let Some(ref target) = existing_by_hash
        && target.format != format
    {
        return Err(CoreError::UnsupportedFormat(format!(
            "cannot open a {} file as existing {} document",
            format.as_str(),
            target.format.as_str()
        )));
    }

    tx.execute(
        "UPDATE documents
         SET path_detached_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE id = ?1",
        [document_id],
    )?;

    let additional_detached_document_ids = find_additional_same_path_document_ids(
        tx,
        &resolved_path,
        format,
        document_id,
        existing_by_hash.as_ref().map(|doc| doc.id.as_str()),
    )?;
    for extra_id in &additional_detached_document_ids {
        tx.execute(
            "UPDATE documents
             SET path_detached_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
             WHERE id = ?1",
            [extra_id],
        )?;
    }

    let new_document = if let Some(target) = existing_by_hash {
        tx.execute(
            "UPDATE documents
             SET file_path = ?2,
                 path_detached_at = NULL,
                 last_opened_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
                 hidden_from_recent_at = NULL
             WHERE id = ?1",
            params![target.id, file_path],
        )?;
        get_document_in_conn(tx, &target.id)?
    } else {
        let new_doc_id = new_id();
        tx.execute(
            "INSERT INTO documents
                 (id, title, file_path, file_hash, format, encoding, last_opened_at, path_detached_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), NULL)",
            params![
                new_doc_id,
                title,
                file_path,
                new_hash,
                format.as_str(),
                UTF8_LABEL,
            ],
        )?;
        get_document_in_conn(tx, &new_doc_id)?
    };

    let detached_document = get_document_in_conn(tx, document_id)?;
    Ok(OpenAsNewDocumentResult {
        document: new_document,
        detached_document,
        additional_detached_document_ids,
    })
}

fn migrate(conn: &mut Connection) -> CoreResult<()> {
    let current: u32 = conn.pragma_query_value(None, "user_version", |row| row.get(0))?;
    for (version, sql) in (1_u32..).zip(MIGRATIONS).skip(current as usize) {
        let tx = conn.transaction()?;
        tx.execute_batch(sql)?;
        tx.pragma_update(None, "user_version", version)?;
        tx.commit()?;
    }
    Ok(())
}

fn check_anchor_matches_document(
    tx: &Transaction<'_>,
    document_id: &str,
    anchor: &AnchorLocation,
    expected_file_hash: Option<&str>,
) -> CoreResult<String> {
    let (format, current_hash): (String, String) = tx
        .query_row(
            "SELECT format, file_hash FROM documents WHERE id = ?1",
            [document_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?
        .ok_or_else(|| not_found("document", document_id))?;
    if format != anchor.format().as_str() {
        return Err(CoreError::InvalidAnchor(format!(
            "{} anchor on a {format} document",
            anchor.format().as_str()
        )));
    }
    if let Some(expected) = expected_file_hash
        && expected != current_hash
    {
        return Err(CoreError::InvalidAnchor(
            "the document changed since this selection was made".to_owned(),
        ));
    }
    Ok(current_hash)
}

fn check_notebook_exists(tx: &Transaction<'_>, notebook_id: &str) -> CoreResult<()> {
    let exists: Option<String> = tx
        .query_row(
            "SELECT id FROM study_notebooks WHERE id = ?1",
            [notebook_id],
            |row| row.get(0),
        )
        .optional()?;
    exists
        .map(|_| ())
        .ok_or_else(|| not_found("notebook", notebook_id))
}

fn check_node_in_notebook(
    tx: &Transaction<'_>,
    node_id: &str,
    notebook_id: &str,
) -> CoreResult<()> {
    let owner: String = tx
        .query_row(
            "SELECT notebook_id FROM mindmap_nodes WHERE id = ?1",
            [node_id],
            |row| row.get(0),
        )
        .optional()?
        .ok_or_else(|| not_found("node", node_id))?;
    if owner != notebook_id {
        return Err(CoreError::InvalidGraph(format!(
            "node {node_id} belongs to another notebook"
        )));
    }
    Ok(())
}

fn insert_card_node(
    tx: &Transaction<'_>,
    notebook_id: &str,
    card_id: &str,
    parent_node_id: Option<&str>,
    pos_x: f64,
    pos_y: f64,
) -> CoreResult<(MindMapNode, Option<MindMapEdge>)> {
    let node_id = new_id();
    tx.execute(
        "INSERT INTO mindmap_nodes (id, notebook_id, card_id, parent_node_id, pos_x, pos_y)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![node_id, notebook_id, card_id, parent_node_id, pos_x, pos_y],
    )?;

    let edge = match parent_node_id {
        Some(parent_id) => Some(insert_edge(tx, notebook_id, parent_id, &node_id, None)?),
        None => None,
    };

    let node = tx.query_row(
        &format!("{NODE_SELECT} WHERE id = ?1"),
        [&node_id],
        map_node,
    )?;
    Ok((node, edge))
}

fn insert_edge(
    tx: &Transaction<'_>,
    notebook_id: &str,
    source_node_id: &str,
    target_node_id: &str,
    label: Option<&str>,
) -> CoreResult<MindMapEdge> {
    let id = new_id();
    tx.execute(
        "INSERT INTO mindmap_edges (id, notebook_id, source_node_id, target_node_id, label)
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![id, notebook_id, source_node_id, target_node_id, label],
    )?;
    Ok(MindMapEdge {
        id,
        notebook_id: notebook_id.to_owned(),
        source_node_id: source_node_id.to_owned(),
        target_node_id: target_node_id.to_owned(),
        label: label.map(str::to_owned),
    })
}

fn new_id() -> String {
    Uuid::new_v4().to_string()
}

fn not_found(entity: &'static str, id: &str) -> CoreError {
    CoreError::NotFound {
        entity,
        id: id.to_owned(),
    }
}

fn expect_changed(changed: usize, entity: &'static str, id: &str) -> CoreResult<()> {
    if changed == 0 {
        Err(not_found(entity, id))
    } else {
        Ok(())
    }
}

const SOFT_HYPHEN: char = '\u{00AD}';

fn is_title_word_char(ch: char) -> bool {
    ch.is_alphanumeric()
}

fn is_line_end_hyphen(ch: char) -> bool {
    matches!(ch, '-' | '\u{2010}')
}

/// Folds the first paragraph of `excerpt_text` into a single line suitable for a
/// default card title (#235): collapses internal line breaks and whitespace runs
/// into spaces, joins line-end hyphens (including soft hyphens) between word
/// characters as Find does, and stops at the first blank-line paragraph break.
fn extract_excerpt_title_passage(text: &str) -> Option<String> {
    let mut result = String::new();
    let mut prev_soft_join = false;
    let mut prev_hard_join = false;

    for raw_line in text.lines() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() {
            if !result.is_empty() {
                break;
            }
            continue;
        }

        let trimmed_chars: Vec<char> = trimmed.chars().collect();
        let mut soft_end = trimmed_chars.len();
        while soft_end > 0 && trimmed_chars[soft_end - 1] == SOFT_HYPHEN {
            soft_end -= 1;
        }
        let next_soft_join = soft_end < trimmed_chars.len()
            && soft_end > 0
            && is_title_word_char(trimmed_chars[soft_end - 1]);

        let without_soft: String = trimmed.chars().filter(|&ch| ch != SOFT_HYPHEN).collect();
        let cleaned = without_soft
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        if cleaned.is_empty() {
            if !result.is_empty() {
                break;
            }
            continue;
        }

        let cleaned_chars: Vec<char> = cleaned.chars().collect();
        let starts_with_word = cleaned_chars
            .first()
            .copied()
            .is_some_and(is_title_word_char);

        if result.is_empty() || (prev_soft_join && starts_with_word) {
            result.push_str(&cleaned);
        } else if prev_hard_join && starts_with_word {
            result.pop();
            result.push_str(&cleaned);
        } else {
            result.push(' ');
            result.push_str(&cleaned);
        }

        prev_soft_join = next_soft_join;
        prev_hard_join = !next_soft_join
            && cleaned_chars.len() >= 2
            && is_line_end_hyphen(cleaned_chars[cleaned_chars.len() - 1])
            && is_title_word_char(cleaned_chars[cleaned_chars.len() - 2]);
    }

    if result.is_empty() {
        None
    } else {
        Some(result)
    }
}

/// Truncates `text` to at most `max_chars` Unicode scalar values, preferring the
/// last word boundary when it keeps at least half the budget and appending `…`.
fn truncate_title_at_word_boundary(text: &str, max_chars: usize) -> String {
    if max_chars == 0 {
        return String::new();
    }
    let chars: Vec<char> = text.chars().collect();
    if chars.len() <= max_chars {
        return text.to_owned();
    }
    if max_chars == 1 {
        return "…".to_owned();
    }
    let limit = max_chars - 1;
    let mut end = if chars[limit] == ' ' {
        limit
    } else {
        match chars[..limit].iter().rposition(|&ch| ch == ' ') {
            Some(space_idx) if space_idx >= max_chars / 2 => space_idx,
            _ => limit,
        }
    };
    while end > 0 && chars[end - 1] == ' ' {
        end -= 1;
    }
    let mut shortened: String = chars[..end].iter().collect();
    shortened.push('…');
    shortened
}

/// Passage-derived title for a new excerpt card, shortened on a word boundary
/// when longer than `CARD_TITLE_MAX_CHARS` (#235).
/// Captures without text use `"Figure · <location>"` when a location label is known (#125).
fn card_title(excerpt_text: Option<&str>, location_label: Option<&str>) -> String {
    if let Some(passage) = excerpt_text.and_then(extract_excerpt_title_passage) {
        return truncate_title_at_word_boundary(&passage, CARD_TITLE_MAX_CHARS);
    }
    match location_label {
        Some(label) => truncate_label(&format!("Figure · {label}")),
        None => "Image excerpt".to_owned(),
    }
}

/// Title for a card promoted from an existing annotation (#124). Matches
/// [`card_title`] for text and capture annotations, and falls back to the
/// first line of the note when an independent annotation has neither.
fn card_title_for_annotation(
    excerpt_text: Option<&str>,
    has_image: bool,
    note: Option<&str>,
    location_label: Option<&str>,
) -> String {
    if let Some(passage) = excerpt_text.and_then(extract_excerpt_title_passage) {
        return truncate_title_at_word_boundary(&passage, CARD_TITLE_MAX_CHARS);
    }
    if has_image {
        return card_title(None, location_label);
    }
    if let Some(first_line) =
        note.and_then(|text| text.lines().map(str::trim).find(|line| !line.is_empty()))
    {
        return truncate_label(first_line);
    }
    "Note".to_owned()
}

fn normalize_location_label(raw: Option<&str>) -> Option<String> {
    raw.and_then(sanitize_single_line)
        .map(|label| truncate_chars(&label, LOCATION_LABEL_MAX_CHARS))
}

fn truncate_label(text: &str) -> String {
    truncate_chars(text, CARD_TITLE_MAX_CHARS)
}

fn normalize_bookmark_label(
    raw: Option<&str>,
    anchor: &AnchorLocation,
    max_chars: usize,
) -> String {
    let candidate = raw
        .and_then(sanitize_single_line)
        .or_else(|| sanitize_single_line(&anchor.default_bookmark_label()))
        .unwrap_or_else(|| "Bookmark".to_owned());
    truncate_chars(&candidate, max_chars)
}

fn check_anchor_limits(anchor: &AnchorLocation, limits: &ImportLimits) -> bool {
    match anchor {
        AnchorLocation::Pdf {
            rects, page_spans, ..
        } => {
            if rects.len() > limits.max_rects {
                return false;
            }
            if let Some(spans) = page_spans {
                if spans.len() > limits.max_page_spans {
                    return false;
                }
                if spans.iter().any(|span| span.rects.len() > limits.max_rects) {
                    return false;
                }
            }
            true
        }
        AnchorLocation::Epub {
            cfi_range,
            chapter_href,
        } => cfi_range.len() <= limits.max_cfi_bytes && chapter_href.len() <= limits.max_href_bytes,
        AnchorLocation::Txt { .. } | AnchorLocation::Md { .. } => true,
    }
}

/// Validates an ISO-8601 UTC timestamp such as `2026-11-21T02:55:34Z` or
/// `2026-11-21T02:55:34.123Z` (1 to 9 fractional digits).
fn is_valid_iso8601_utc(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() < 20 || *bytes.last().unwrap_or(&0) != b'Z' {
        return false;
    }
    if bytes[4] != b'-'
        || bytes[7] != b'-'
        || bytes[10] != b'T'
        || bytes[13] != b':'
        || bytes[16] != b':'
    {
        return false;
    }

    let parse_digits = |slice: &[u8]| -> Option<u32> {
        let mut acc: u32 = 0;
        for &b in slice {
            if !b.is_ascii_digit() {
                return None;
            }
            acc = acc * 10 + u32::from(b - b'0');
        }
        Some(acc)
    };

    let (Some(year), Some(month), Some(day), Some(hour), Some(minute), Some(second)) = (
        parse_digits(&bytes[0..4]),
        parse_digits(&bytes[5..7]),
        parse_digits(&bytes[8..10]),
        parse_digits(&bytes[11..13]),
        parse_digits(&bytes[14..16]),
        parse_digits(&bytes[17..19]),
    ) else {
        return false;
    };

    if year == 0 || !(1..=12).contains(&month) {
        return false;
    }
    let is_leap = (year % 4 == 0 && year % 100 != 0) || year % 400 == 0;
    let max_day = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if is_leap => 29,
        2 => 28,
        _ => return false,
    };
    if !(1..=max_day).contains(&day) || hour > 23 || minute > 59 || second > 59 {
        return false;
    }

    let frac = &bytes[19..bytes.len() - 1];
    if frac.is_empty() {
        return true;
    }
    if frac[0] != b'.' {
        return false;
    }
    let digits = &frac[1..];
    (1..=9).contains(&digits.len()) && digits.iter().all(u8::is_ascii_digit)
}

// ---- Row mapping ---------------------------------------------------------

/// A malformed JSON column surfaces as a conversion failure on that column.
fn conversion_failure(
    index: usize,
    error: impl std::error::Error + Send + Sync + 'static,
) -> rusqlite::Error {
    rusqlite::Error::FromSqlConversionFailure(index, Type::Text, Box::new(error))
}

/// Drops `key` from `object` when its stored JSON fails to deserialize as `T`.
fn drop_invalid_preference_field<T: DeserializeOwned>(
    object: &mut serde_json::Map<String, serde_json::Value>,
    key: &str,
) {
    let invalid = object
        .get(key)
        .is_some_and(|value| serde_json::from_value::<T>(value.clone()).is_err());
    if invalid {
        object.remove(key);
    }
}

/// Reads a stored preferences row, tolerating a page-turn mode this build lacks.
///
/// Only the read path is lenient. A newer build may have written a
/// `pageTransition` or `scrollPageTransition` this one cannot parse, and
/// rejecting it would fail the whole load, so the key is dropped and
/// `#[serde(default)]` supplies the default. IPC input keeps strict enum
/// validation, as the memory backend does, so a garbage value from the frontend
/// is still an error.
fn reading_preferences_from_stored(
    mut stored: serde_json::Value,
) -> CoreResult<ReadingPreferences> {
    if let Some(object) = stored.as_object_mut() {
        drop_invalid_preference_field::<PageTransition>(object, "pageTransition");
        drop_invalid_preference_field::<Option<ScrollPageTransition>>(
            object,
            "scrollPageTransition",
        );
        drop_invalid_preference_field::<EpubBilingualView>(object, "epubBilingualView");
        drop_invalid_preference_field::<bool>(object, "showEpubTranslation");
        if object.get("wheelSensitivity").is_some_and(|value| {
            !matches!(
                serde_json::from_value::<u8>(value.clone()),
                Ok(level)
                    if (ReadingPreferences::MIN_WHEEL_SENSITIVITY
                        ..=ReadingPreferences::MAX_WHEEL_SENSITIVITY)
                        .contains(&level)
            )
        }) {
            object.remove("wheelSensitivity");
        }
    }
    Ok(serde_json::from_value(stored)?)
}

fn json_column<T: DeserializeOwned>(row: &Row<'_>, index: usize) -> rusqlite::Result<T> {
    let raw: String = row.get(index)?;
    serde_json::from_str(&raw).map_err(|error| conversion_failure(index, error))
}

fn optional_json_column<T: DeserializeOwned>(
    row: &Row<'_>,
    index: usize,
) -> rusqlite::Result<Option<T>> {
    let raw: Option<String> = row.get(index)?;
    raw.map(|raw| serde_json::from_str(&raw))
        .transpose()
        .map_err(|error| conversion_failure(index, error))
}

const DOCUMENT_SELECT: &str = "SELECT id, title, file_path, file_hash, format, encoding,
    last_cursor_anchor, last_opened_at, created_at, last_progress, hidden_from_recent_at,
    display_title, path_detached_at, epub_bilingual_swapped FROM documents";

fn map_document(row: &Row<'_>) -> rusqlite::Result<Document> {
    let format: String = row.get(4)?;
    let swapped: i64 = row.get(13)?;
    Ok(Document {
        id: row.get(0)?,
        title: row.get(1)?,
        file_path: row.get(2)?,
        file_hash: row.get(3)?,
        format: DocumentFormat::parse(&format).map_err(|error| conversion_failure(4, error))?,
        encoding: row.get(5)?,
        last_cursor_anchor: optional_json_column(row, 6)?,
        last_opened_at: row.get(7)?,
        created_at: row.get(8)?,
        last_progress: row.get(9)?,
        hidden_from_recent_at: row.get(10)?,
        path_detached_at: row.get(12)?,
        display_title: row.get(11)?,
        epub_bilingual_swapped: swapped != 0,
        is_managed_copy: false,
    })
}

fn has_other_document_referencing_path(
    tx: &Transaction<'_>,
    exclude_document_id: &str,
    target_path: &Path,
) -> CoreResult<bool> {
    let target_canonical = std::fs::canonicalize(target_path).ok();
    let mut statement = tx.prepare(
        "SELECT id, file_path FROM documents WHERE id != ?1 AND path_detached_at IS NULL",
    )?;
    let rows = statement
        .query_map([exclude_document_id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    for (_id, other_raw) in rows {
        let other = Path::new(&other_raw);
        if other == target_path {
            return Ok(true);
        }
        if let (Some(target_canon), Ok(other_canon)) =
            (target_canonical.as_ref(), std::fs::canonicalize(other))
            && target_canon == &other_canon
        {
            return Ok(true);
        }
    }
    Ok(false)
}

fn scrub_document_from_workspace_session(
    tx: &Transaction<'_>,
    document_id: &str,
) -> CoreResult<()> {
    let row: Option<(Vec<String>, Option<String>)> = tx
        .query_row(
            "SELECT open_document_ids, active_document_id FROM workspace_session WHERE id = 1",
            [],
            |row| Ok((json_column(row, 0)?, row.get(1)?)),
        )
        .optional()?;
    let Some((open_ids, active_id)) = row else {
        return Ok(());
    };
    let had_open = open_ids.iter().any(|id| id == document_id);
    let had_active = active_id.as_deref() == Some(document_id);
    if !had_open && !had_active {
        return Ok(());
    }
    let next_open: Vec<String> = open_ids
        .into_iter()
        .filter(|id| id != document_id)
        .collect();
    let next_active = active_id
        .filter(|id| id != document_id && next_open.contains(id))
        .or_else(|| next_open.last().cloned());
    let next_open_json = serde_json::to_string(&next_open)?;
    tx.execute(
        "UPDATE workspace_session
         SET open_document_ids = ?1,
             active_document_id = ?2,
             updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE id = 1",
        params![next_open_json, next_active],
    )?;
    Ok(())
}

const NOTEBOOK_SELECT: &str = "SELECT id, title, viewport_json, created_at FROM study_notebooks";

fn map_notebook(row: &Row<'_>) -> rusqlite::Result<StudyNotebook> {
    Ok(StudyNotebook {
        id: row.get(0)?,
        title: row.get(1)?,
        viewport: optional_json_column(row, 2)?,
        created_at: row.get(3)?,
    })
}

const ANNOTATION_SELECT: &str = "SELECT id, document_id, notebook_id, anchor_payload_json,
    excerpt_text, excerpt_image_path, note, color, created_at, style, location_label,
    source_file_hash FROM annotations";

fn map_annotation(row: &Row<'_>) -> rusqlite::Result<Annotation> {
    Ok(Annotation {
        id: row.get(0)?,
        document_id: row.get(1)?,
        notebook_id: row.get(2)?,
        anchor: json_column(row, 3)?,
        excerpt_text: row.get(4)?,
        excerpt_image_path: row.get(5)?,
        note: row.get(6)?,
        color: row.get(7)?,
        style: AnnotationStyle::from_column(&row.get::<_, String>(9)?),
        location_label: row.get(10)?,
        source_file_hash: row.get(11)?,
        created_at: row.get(8)?,
    })
}

const PDF_LAYOUT_SELECT: &str = "SELECT display_mode, zoom_mode, scale, rotation,
    cover_page_alone FROM pdf_document_layouts";

fn map_pdf_layout(row: &Row<'_>) -> rusqlite::Result<PdfLayout> {
    Ok(PdfLayout {
        display_mode: PdfDisplayMode::from_column(&row.get::<_, String>(0)?),
        zoom_mode: PdfZoomMode::from_column(&row.get::<_, String>(1)?),
        scale: row.get(2)?,
        rotation: row.get(3)?,
        cover_page_alone: row.get(4)?,
    })
}

const CARD_SELECT: &str =
    "SELECT id, notebook_id, title, markdown_notes, tags_json, origin, created_at FROM note_cards";

/// `annotation_ids` is left empty; callers fill it from the join table.
fn map_card(row: &Row<'_>) -> rusqlite::Result<NoteCard> {
    Ok(NoteCard {
        id: row.get(0)?,
        notebook_id: row.get(1)?,
        title: row.get(2)?,
        markdown_notes: row.get(3)?,
        tags: json_column(row, 4)?,
        annotation_ids: Vec::new(),
        origin: CardOrigin::from_column(&row.get::<_, String>(5)?),
        created_at: row.get(6)?,
    })
}

const NODE_SELECT: &str = "SELECT id, notebook_id, card_id, parent_node_id, pos_x, pos_y,
    is_collapsed, style_json FROM mindmap_nodes";

fn map_node(row: &Row<'_>) -> rusqlite::Result<MindMapNode> {
    Ok(MindMapNode {
        id: row.get(0)?,
        notebook_id: row.get(1)?,
        card_id: row.get(2)?,
        parent_node_id: row.get(3)?,
        pos_x: row.get(4)?,
        pos_y: row.get(5)?,
        is_collapsed: row.get(6)?,
        style: optional_json_column(row, 7)?,
    })
}

const EDGE_SELECT: &str =
    "SELECT id, notebook_id, source_node_id, target_node_id, label FROM mindmap_edges";

fn map_edge(row: &Row<'_>) -> rusqlite::Result<MindMapEdge> {
    Ok(MindMapEdge {
        id: row.get(0)?,
        notebook_id: row.get(1)?,
        source_node_id: row.get(2)?,
        target_node_id: row.get(3)?,
        label: row.get(4)?,
    })
}

const BOOKMARK_SELECT: &str = "SELECT id, document_id, anchor_payload_json, label,
    source_file_hash, created_at FROM bookmarks";

fn map_bookmark(row: &Row<'_>) -> rusqlite::Result<Bookmark> {
    Ok(Bookmark {
        id: row.get(0)?,
        document_id: row.get(1)?,
        anchor: json_column(row, 2)?,
        label: row.get(3)?,
        source_file_hash: row.get(4)?,
        created_at: row.get(5)?,
    })
}

const MS_PER_DAY: i64 = 86_400_000;

fn retention_expiry_ms(now_ms: i64, retention_days: u32) -> i64 {
    now_ms.saturating_add(i64::from(retention_days).saturating_mul(MS_PER_DAY))
}

fn validate_lan_token_field(value: &str, field_name: &str, max_len: usize) -> CoreResult<()> {
    if value.is_empty()
        || value.len() > max_len
        || value
            .bytes()
            .any(|b| !b.is_ascii_graphic() || b.is_ascii_control())
    {
        return Err(CoreError::InvalidLanPairing(format!(
            "invalid {field_name}"
        )));
    }
    Ok(())
}

fn map_lan_trusted_receiver(row: &Row<'_>) -> rusqlite::Result<LanTrustedReceiver> {
    let receiver_device_id: String = row.get(1)?;
    let allow_int: i64 = row.get(2)?;
    Ok(LanTrustedReceiver {
        pairing_id: row.get(0)?,
        device_label: opaque_device_label(&receiver_device_id),
        allow_code_free_reconnect: allow_int != 0,
        retention_days: row.get(3)?,
        paired_at_ms: row.get(4)?,
        expires_at_ms: row.get(5)?,
        last_connected_at_ms: row.get(6)?,
        last_peer_ip: row.get(7)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::NormalizedRect;

    struct Fixture {
        db: Database,
        notebook_id: String,
        document_id: String,
        _dir: tempfile::TempDir,
    }

    fn fixture() -> Fixture {
        let db = Database::open_in_memory().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("book.txt");
        std::fs::write(&path, "some content").unwrap();
        let document_id = db.register_document(&path).unwrap().id;
        let notebook_id = db.create_notebook("Study").unwrap().id;
        Fixture {
            db,
            notebook_id,
            document_id,
            _dir: dir,
        }
    }

    fn txt_anchor() -> AnchorLocation {
        AnchorLocation::Txt {
            start_byte_offset: 0,
            end_byte_offset: 4,
            line_index: 0,
        }
    }

    fn excerpt(f: &Fixture, parent_node_id: Option<String>) -> CreateExcerptInput {
        CreateExcerptInput {
            document_id: f.document_id.clone(),
            notebook_id: f.notebook_id.clone(),
            anchor: txt_anchor(),
            excerpt_text: Some("some".to_owned()),
            excerpt_image_png: None,
            color: "#fde047".to_owned(),
            parent_node_id,
            pos_x: 10.0,
            pos_y: 20.0,
            location_label: None,
            expected_file_hash: None,
        }
    }

    fn count(db: &Database, table: &str) -> i64 {
        db.conn
            .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
                row.get(0)
            })
            .unwrap()
    }

    #[test]
    fn migration_creates_every_specified_table_and_column() {
        let db = Database::open_in_memory().unwrap();
        let expected: &[(&str, &[&str])] = &[
            (
                "documents",
                &[
                    "id",
                    "title",
                    "file_path",
                    "file_hash",
                    "format",
                    "encoding",
                    "last_cursor_anchor",
                    "created_at",
                    "last_opened_at",
                    "last_progress",
                    "hidden_from_recent_at",
                    "display_title",
                    "path_detached_at",
                    "epub_bilingual_swapped",
                ],
            ),
            (
                "study_notebooks",
                &["id", "title", "viewport_json", "created_at"],
            ),
            (
                "annotations",
                &[
                    "id",
                    "document_id",
                    "notebook_id",
                    "anchor_type",
                    "anchor_payload_json",
                    "excerpt_text",
                    "excerpt_image_path",
                    "color",
                    "created_at",
                    "note",
                    "style",
                    "deleted_at",
                    "location_label",
                    "source_file_hash",
                ],
            ),
            (
                "note_cards",
                &[
                    "id",
                    "notebook_id",
                    "title",
                    "markdown_notes",
                    "tags_json",
                    "created_at",
                    "origin",
                ],
            ),
            ("card_annotations", &["card_id", "annotation_id"]),
            (
                "mindmap_nodes",
                &[
                    "id",
                    "notebook_id",
                    "card_id",
                    "parent_node_id",
                    "pos_x",
                    "pos_y",
                    "is_collapsed",
                    "style_json",
                ],
            ),
            (
                "mindmap_edges",
                &[
                    "id",
                    "notebook_id",
                    "source_node_id",
                    "target_node_id",
                    "label",
                ],
            ),
            (
                "reading_preferences",
                &["id", "preferences_json", "updated_at"],
            ),
            (
                "bookmarks",
                &[
                    "id",
                    "document_id",
                    "anchor_type",
                    "anchor_payload_json",
                    "location_key",
                    "label",
                    "created_at",
                    "source_file_hash",
                    "deleted_at",
                ],
            ),
            (
                "workspace_session",
                &[
                    "id",
                    "open_document_ids",
                    "active_document_id",
                    "updated_at",
                    "immersive",
                    "mind_map_open",
                    "inspector_open",
                    "mind_map_size",
                    "inspector_size",
                ],
            ),
            (
                "pdf_document_layouts",
                &[
                    "document_id",
                    "display_mode",
                    "zoom_mode",
                    "scale",
                    "rotation",
                    "cover_page_alone",
                    "updated_at",
                ],
            ),
            (
                "deleted_card_snapshots",
                &["card_id", "snapshot_json", "deleted_at"],
            ),
            (
                "deleted_edge_snapshots",
                &["edge_id", "snapshot_json", "deleted_at"],
            ),
            (
                "window_state",
                &[
                    "id",
                    "x",
                    "y",
                    "width",
                    "height",
                    "maximized",
                    "display_name",
                    "display_x",
                    "display_y",
                    "display_width",
                    "display_height",
                    "updated_at",
                ],
            ),
        ];
        for (table, columns) in expected {
            let mut statement = db
                .conn
                .prepare(&format!("SELECT name FROM pragma_table_info('{table}')"))
                .unwrap();
            let actual: Vec<String> = statement
                .query_map([], |row| row.get(0))
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap();
            assert_eq!(&actual, columns, "columns of {table}");
        }
    }

    #[test]
    fn migrations_are_idempotent_across_reopen() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("app.sqlite");
        let notebook_id = {
            let db = Database::open(&path).unwrap();
            assert_eq!(db.schema_version().unwrap() as usize, MIGRATIONS.len());
            db.create_notebook("Persisted").unwrap().id
        };
        let db = Database::open(&path).unwrap();
        assert_eq!(db.schema_version().unwrap() as usize, MIGRATIONS.len());
        assert_eq!(db.list_notebooks().unwrap()[0].id, notebook_id);
    }

    #[test]
    fn foreign_keys_are_enforced() {
        let db = Database::open_in_memory().unwrap();
        let result = db.conn.execute(
            "INSERT INTO note_cards (id, notebook_id, title) VALUES ('c', 'missing', 't')",
            [],
        );
        assert!(result.is_err());
    }

    #[test]
    fn registering_same_content_reuses_record_and_tracks_moves() {
        let dir = tempfile::tempdir().unwrap();
        let first = dir.path().join("a.txt");
        let second = dir.path().join("renamed.txt");
        std::fs::write(&first, "same bytes").unwrap();
        let db = Database::open_in_memory().unwrap();
        let original = db.register_document(&first).unwrap();

        std::fs::rename(&first, &second).unwrap();
        let moved = db.register_document(&second).unwrap();

        assert_eq!(moved.id, original.id);
        assert_eq!(moved.file_path, second.to_string_lossy());
        assert_eq!(moved.title, "a", "title is kept across moves");
        assert_eq!(db.list_documents().unwrap().len(), 1);
    }

    #[test]
    fn document_path_resolves_only_registered_documents() {
        let f = fixture();
        let path = f.db.document_path(&f.document_id).unwrap();
        assert_eq!(path, f._dir.path().join("book.txt"));
        assert!(matches!(
            f.db.document_path("/etc/passwd"),
            Err(CoreError::NotFound {
                entity: "document",
                ..
            })
        ));
    }

    #[test]
    fn registering_rejects_unknown_format() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("sheet.xlsx");
        std::fs::write(&path, "x").unwrap();
        let db = Database::open_in_memory().unwrap();
        assert!(matches!(
            db.register_document(&path),
            Err(CoreError::UnsupportedFormat(_))
        ));
        // Declined before anything is written, so it never reaches Recent documents.
        assert!(db.list_documents().unwrap().is_empty());
    }

    /// Issue #99: the picker and the drop overlay offer Markdown, so it must open
    /// as something readable, with excerpts anchored like any other text file.
    #[test]
    fn registering_markdown_creates_a_readable_text_document() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = Database::open_in_memory().unwrap();
        let notebook_id = db.create_notebook("Study").unwrap().id;
        for name in ["README.md", "notes.MARKDOWN"] {
            let path = dir.path().join(name);
            std::fs::write(&path, format!("# {name}\n\nSome *notes*.\n")).unwrap();
            let document = db.register_document(&path).unwrap();
            assert_eq!(document.format, DocumentFormat::Txt, "{name}");

            let annotation = |anchor| CreateAnnotationInput {
                document_id: document.id.clone(),
                notebook_id: notebook_id.clone(),
                anchor,
                excerpt_text: Some("Some".to_owned()),
                excerpt_image_png: None,
                note: None,
                color: "#fde047".to_owned(),
                style: AnnotationStyle::Highlight,
                location_label: None,
                expected_file_hash: None,
            };
            db.create_annotation(&annotation(txt_anchor())).unwrap();
            assert!(matches!(
                db.create_annotation(&annotation(AnchorLocation::Md {
                    ast_node_id: "paragraph-1".to_owned(),
                    offset: 0,
                })),
                Err(CoreError::InvalidAnchor(_))
            ));
        }
        assert_eq!(db.list_documents().unwrap().len(), 2);
    }

    #[test]
    fn markdown_document_relinks_to_another_text_file() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = Database::open_in_memory().unwrap();
        let original = dir.path().join("notes.md");
        std::fs::write(&original, "# Notes\n").unwrap();
        let document = db.register_document(&original).unwrap();
        let moved = dir.path().join("notes.markdown");
        std::fs::rename(&original, &moved).unwrap();
        let relinked = db.relink_document(&document.id, &moved).unwrap();
        assert_eq!(relinked.document.format, DocumentFormat::Txt);
        assert!(DocumentFormat::Txt.extensions().contains(&"markdown"));
    }

    #[test]
    fn markdown_migration_makes_readerless_documents_text() {
        let mut conn = Connection::open_in_memory().unwrap();
        // Bring the database to version 12, as the previous release left it.
        for (version, sql) in (1_u32..).zip(&MIGRATIONS[..12]) {
            conn.execute_batch(sql).unwrap();
            conn.pragma_update(None, "user_version", version).unwrap();
        }
        conn.execute_batch(
            r#"
            INSERT INTO documents (id, title, file_path, file_hash, format, last_cursor_anchor, last_progress)
            VALUES
                ('plain', 'README', '/notes/README.md', 'h1', 'md',
                 '{"format":"md","astNodeId":"heading-1","offset":0}', 0.5),
                ('anchored', 'Old', '/notes/old.md', 'h2', 'md', NULL, NULL),
                ('book', 'Book', '/books/book.txt', 'h3', 'txt',
                 '{"format":"txt","startByteOffset":0,"endByteOffset":4,"lineIndex":0}', 0.25);
            INSERT INTO study_notebooks (id, title) VALUES ('nb', 'Study');
            INSERT INTO annotations (id, document_id, notebook_id, anchor_type, anchor_payload_json, color)
            VALUES ('a1', 'anchored', 'nb', 'md',
                    '{"format":"md","astNodeId":"paragraph-1","offset":0}', '#fde047');
            "#,
        )
        .unwrap();
        migrate(&mut conn).unwrap();
        let db = Database {
            conn,
            captures: None,
            library: None,
            sole_connection_on_open: true,
            _session_lock: None,
        };

        let plain = db.get_document("plain").unwrap();
        assert_eq!(plain.format, DocumentFormat::Txt);
        assert_eq!(plain.last_cursor_anchor, None);
        assert_eq!(plain.last_progress, None);
        // Converting it would orphan an anchor only a Markdown reader understands.
        assert_eq!(
            db.get_document("anchored").unwrap().format,
            DocumentFormat::Md
        );
        let book = db.get_document("book").unwrap();
        assert_eq!(book.format, DocumentFormat::Txt);
        assert_eq!(book.last_cursor_anchor, Some(txt_anchor()));
        assert_eq!(book.last_progress, Some(0.25));
    }

    #[test]
    fn cursor_round_trips() {
        let f = fixture();
        f.db.update_document_cursor(&f.document_id, &txt_anchor(), None)
            .unwrap();
        let document = f.db.list_documents().unwrap().remove(0);
        assert_eq!(document.last_cursor_anchor, Some(txt_anchor()));
        assert_eq!(document.last_progress, None);
        assert!(matches!(
            f.db.update_document_cursor("missing", &txt_anchor(), None),
            Err(CoreError::NotFound { .. })
        ));
    }

    #[test]
    fn cursor_progress_is_validated_and_cleared_when_unknown() {
        let f = fixture();
        let progress = |db: &Database| db.get_document(&f.document_id).unwrap().last_progress;
        f.db.update_document_cursor(&f.document_id, &txt_anchor(), Some(0.25))
            .unwrap();
        assert_eq!(progress(&f.db), Some(0.25));

        for bad in [-0.01, 1.01, f64::NAN, f64::INFINITY] {
            let result =
                f.db.update_document_cursor(&f.document_id, &txt_anchor(), Some(bad));
            assert!(
                matches!(result, Err(CoreError::InvalidProgress(_))),
                "{bad} must be rejected"
            );
        }
        // A rejected write leaves the saved fraction alone.
        assert_eq!(progress(&f.db), Some(0.25));

        // A position the reader could not measure must not keep the old percentage.
        f.db.update_document_cursor(&f.document_id, &txt_anchor(), None)
            .unwrap();
        assert_eq!(progress(&f.db), None);

        // The schema enforces the same bounds.
        let result = f.db.conn.execute(
            "UPDATE documents SET last_progress = 2 WHERE id = ?1",
            [&f.document_id],
        );
        assert!(result.is_err());
    }

    #[test]
    fn replace_cursor_if_updates_when_expected_matches_including_unset_and_signed_zero() {
        let mut f = fixture();
        let initial_anchor = txt_anchor();
        let next_anchor = AnchorLocation::Txt {
            start_byte_offset: 5,
            end_byte_offset: 12,
            line_index: 1,
        };

        // T-29: matching unset (None/None) cursor updates anchor and progress together.
        let result =
            f.db.replace_cursor_if(
                &f.document_id,
                &CursorSnapshot {
                    anchor: None,
                    progress: None,
                },
                &CursorSnapshot {
                    anchor: Some(initial_anchor.clone()),
                    progress: Some(0.0),
                },
            )
            .unwrap();
        assert_eq!(result, ReplaceCursorResult::Replaced);
        let doc = f.db.get_document(&f.document_id).unwrap();
        assert_eq!(doc.last_cursor_anchor, Some(initial_anchor.clone()));
        assert_eq!(doc.last_progress, Some(0.0));

        // Structural equality treats -0.0 == 0.0 (never raw f64::to_bits()).
        let result =
            f.db.replace_cursor_if(
                &f.document_id,
                &CursorSnapshot {
                    anchor: Some(initial_anchor.clone()),
                    progress: Some(-0.0),
                },
                &CursorSnapshot {
                    anchor: Some(next_anchor.clone()),
                    progress: Some(0.75),
                },
            )
            .unwrap();
        assert_eq!(result, ReplaceCursorResult::Replaced);
        let doc = f.db.get_document(&f.document_id).unwrap();
        assert_eq!(doc.last_cursor_anchor, Some(next_anchor.clone()));
        assert_eq!(doc.last_progress, Some(0.75));

        // Structural equality ignores raw JSON key ordering and whitespace.
        f.db.conn
            .execute(
                "UPDATE documents SET last_cursor_anchor = ?2 WHERE id = ?1",
                params![
                    &f.document_id,
                    r#"{ "lineIndex" : 1, "endByteOffset": 12, "startByteOffset": 5, "format": "txt" }"#,
                ],
            )
            .unwrap();
        let result =
            f.db.replace_cursor_if(
                &f.document_id,
                &CursorSnapshot {
                    anchor: Some(next_anchor),
                    progress: Some(0.75),
                },
                &CursorSnapshot {
                    anchor: None,
                    progress: None,
                },
            )
            .unwrap();
        assert_eq!(result, ReplaceCursorResult::Replaced);
        let doc = f.db.get_document(&f.document_id).unwrap();
        assert_eq!(doc.last_cursor_anchor, None);
        assert_eq!(doc.last_progress, None);
    }

    #[test]
    fn replace_cursor_if_detects_anchor_only_and_progress_only_conflicts() {
        let mut f = fixture();
        let anchor_a = txt_anchor();
        let anchor_b = AnchorLocation::Txt {
            start_byte_offset: 5,
            end_byte_offset: 10,
            line_index: 1,
        };
        let anchor_c = AnchorLocation::Txt {
            start_byte_offset: 6,
            end_byte_offset: 12,
            line_index: 2,
        };

        f.db.update_document_cursor(&f.document_id, &anchor_a, Some(0.25))
            .unwrap();

        // T-30: anchor changed alone -> Conflict with current, row untouched.
        let conflict =
            f.db.replace_cursor_if(
                &f.document_id,
                &CursorSnapshot {
                    anchor: Some(anchor_b.clone()),
                    progress: Some(0.25),
                },
                &CursorSnapshot {
                    anchor: Some(anchor_c.clone()),
                    progress: Some(0.9),
                },
            )
            .unwrap();
        assert_eq!(
            conflict,
            ReplaceCursorResult::Conflict {
                current: CursorSnapshot {
                    anchor: Some(anchor_a.clone()),
                    progress: Some(0.25),
                }
            }
        );

        // T-30: progress changed alone (different value) -> Conflict with current, row untouched.
        let conflict =
            f.db.replace_cursor_if(
                &f.document_id,
                &CursorSnapshot {
                    anchor: Some(anchor_a.clone()),
                    progress: Some(0.5),
                },
                &CursorSnapshot {
                    anchor: Some(anchor_c.clone()),
                    progress: Some(0.9),
                },
            )
            .unwrap();
        assert_eq!(
            conflict,
            ReplaceCursorResult::Conflict {
                current: CursorSnapshot {
                    anchor: Some(anchor_a.clone()),
                    progress: Some(0.25),
                }
            }
        );

        // T-30: progress changed alone (None vs Some) -> Conflict with current, row untouched.
        let conflict =
            f.db.replace_cursor_if(
                &f.document_id,
                &CursorSnapshot {
                    anchor: Some(anchor_a.clone()),
                    progress: None,
                },
                &CursorSnapshot {
                    anchor: Some(anchor_c),
                    progress: Some(0.9),
                },
            )
            .unwrap();
        assert_eq!(
            conflict,
            ReplaceCursorResult::Conflict {
                current: CursorSnapshot {
                    anchor: Some(anchor_a.clone()),
                    progress: Some(0.25),
                }
            }
        );

        let doc = f.db.get_document(&f.document_id).unwrap();
        assert_eq!(doc.last_cursor_anchor, Some(anchor_a));
        assert_eq!(doc.last_progress, Some(0.25));
    }

    #[test]
    fn replace_cursor_if_validates_format_anchor_progress_and_document() {
        let mut f = fixture();
        let epub_path = f._dir.path().join("book.epub");
        std::fs::write(&epub_path, "fake epub bytes").unwrap();
        let epub_doc = f.db.register_document(&epub_path).unwrap();

        let empty = CursorSnapshot::default();
        let pdf_anchor = AnchorLocation::Pdf {
            page_index: 0,
            rects: vec![crate::domain::NormalizedRect {
                x: 0.1,
                y: 0.1,
                width: 0.5,
                height: 0.1,
            }],
            page_spans: None,
        };

        // T-33: format mismatch (PDF anchor on EPUB) -> invalid_anchor.
        let err =
            f.db.replace_cursor_if(
                &epub_doc.id,
                &empty,
                &CursorSnapshot {
                    anchor: Some(pdf_anchor),
                    progress: Some(0.4),
                },
            )
            .unwrap_err();
        assert!(matches!(err, CoreError::InvalidAnchor(_)));
        assert_eq!(err.code(), "invalid_anchor");

        // T-33: structurally invalid anchor -> invalid_anchor.
        let err =
            f.db.replace_cursor_if(
                &f.document_id,
                &empty,
                &CursorSnapshot {
                    anchor: Some(AnchorLocation::Txt {
                        start_byte_offset: 10,
                        end_byte_offset: 10,
                        line_index: 0,
                    }),
                    progress: Some(0.4),
                },
            )
            .unwrap_err();
        assert!(matches!(err, CoreError::InvalidAnchor(_)));
        assert_eq!(err.code(), "invalid_anchor");

        // T-33: non-finite or out-of-range progress -> invalid_progress.
        for bad in [-0.01, 1.01, f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
            let err =
                f.db.replace_cursor_if(
                    &f.document_id,
                    &empty,
                    &CursorSnapshot {
                        anchor: Some(txt_anchor()),
                        progress: Some(bad),
                    },
                )
                .unwrap_err();
            assert!(
                matches!(err, CoreError::InvalidProgress(_)),
                "{bad} must be rejected with InvalidProgress"
            );
            assert_eq!(err.code(), "invalid_progress");
        }

        // Rejected writes must leave both rows untouched.
        let epub_after = f.db.get_document(&epub_doc.id).unwrap();
        assert_eq!(epub_after.last_cursor_anchor, None);
        assert_eq!(epub_after.last_progress, None);
        let txt_after = f.db.get_document(&f.document_id).unwrap();
        assert_eq!(txt_after.last_cursor_anchor, None);
        assert_eq!(txt_after.last_progress, None);

        // T-33: unknown document -> not_found.
        let err =
            f.db.replace_cursor_if(
                "missing-doc",
                &empty,
                &CursorSnapshot {
                    anchor: Some(txt_anchor()),
                    progress: Some(0.2),
                },
            )
            .unwrap_err();
        assert!(matches!(err, CoreError::NotFound { .. }));
        assert_eq!(err.code(), "not_found");
    }

    #[test]
    fn viewport_round_trips() {
        let f = fixture();
        let viewport = Viewport {
            x: 1.5,
            y: -2.0,
            zoom: 0.75,
        };
        f.db.save_notebook_viewport(&f.notebook_id, &viewport)
            .unwrap();
        let graph = f.db.load_notebook_graph(&f.notebook_id).unwrap();
        assert_eq!(graph.notebook.viewport, Some(viewport));
    }

    #[test]
    fn create_excerpt_writes_all_rows_and_reloads_identically() {
        let mut f = fixture();
        let created = f.db.create_excerpt(&excerpt(&f, None)).unwrap();

        assert_eq!(created.card.title, "some");
        assert_eq!(
            created.card.annotation_ids,
            vec![created.annotation.id.clone()]
        );
        assert_eq!(created.node.card_id, created.card.id);
        assert!(created.edge.is_none());

        let graph = f.db.load_notebook_graph(&f.notebook_id).unwrap();
        assert_eq!(graph.annotations, [created.annotation]);
        assert_eq!(graph.cards, [created.card]);
        assert_eq!(graph.nodes, [created.node]);
        assert!(graph.edges.is_empty());
    }

    #[test]
    fn create_excerpt_with_parent_links_an_edge() {
        let mut f = fixture();
        let parent = f.db.create_excerpt(&excerpt(&f, None)).unwrap();
        let input = excerpt(&f, Some(parent.node.id.clone()));
        let child = f.db.create_excerpt(&input).unwrap();

        let edge = child.edge.unwrap();
        assert_eq!(edge.source_node_id, parent.node.id);
        assert_eq!(edge.target_node_id, child.node.id);
        assert_eq!(child.node.parent_node_id, Some(parent.node.id));
    }

    #[test]
    fn failed_excerpt_leaves_no_rows_behind() {
        let mut f = fixture();
        let input = excerpt(&f, Some("missing-parent".to_owned()));
        assert!(matches!(
            f.db.create_excerpt(&input),
            Err(CoreError::NotFound { entity: "node", .. })
        ));
        for table in [
            "annotations",
            "note_cards",
            "card_annotations",
            "mindmap_nodes",
        ] {
            assert_eq!(count(&f.db, table), 0, "{table}");
        }
    }

    #[test]
    fn excerpt_rolls_back_when_a_late_insert_fails() {
        let mut f = fixture();
        // Fail the node insert, after the annotation and card rows were written.
        f.db.conn
            .execute_batch(
                "CREATE TRIGGER fail_node BEFORE INSERT ON mindmap_nodes
                 BEGIN SELECT RAISE(ABORT, 'injected failure'); END;",
            )
            .unwrap();
        let input = excerpt(&f, None);
        assert!(matches!(
            f.db.create_excerpt(&input),
            Err(CoreError::Database(_))
        ));
        for table in ["annotations", "note_cards", "card_annotations"] {
            assert_eq!(count(&f.db, table), 0, "{table}");
        }
    }

    #[test]
    fn corrupt_json_columns_are_reported_not_panicked() {
        let mut f = fixture();
        f.db.create_excerpt(&excerpt(&f, None)).unwrap();
        f.db.conn
            .execute("UPDATE note_cards SET tags_json = 'not json'", [])
            .unwrap();
        assert!(matches!(
            f.db.load_notebook_graph(&f.notebook_id),
            Err(CoreError::Database(_))
        ));
    }

    #[test]
    fn excerpt_rejects_anchor_of_wrong_format() {
        let mut f = fixture();
        let mut input = excerpt(&f, None);
        input.anchor = AnchorLocation::Pdf {
            page_index: 0,
            rects: vec![NormalizedRect {
                x: 0.0,
                y: 0.0,
                width: 0.5,
                height: 0.5,
            }],
            page_spans: None,
        };
        assert!(matches!(
            f.db.create_excerpt(&input),
            Err(CoreError::InvalidAnchor(_))
        ));
    }

    #[test]
    fn excerpt_needs_text_or_image() {
        let mut f = fixture();
        let mut input = excerpt(&f, None);
        input.excerpt_text = Some("   ".to_owned());
        assert!(f.db.create_excerpt(&input).is_err());
    }

    /// A file-backed database, as the app uses, so captures have somewhere to go.
    struct OnDisk {
        db: Database,
        notebook_id: String,
        document_id: String,
        dir: tempfile::TempDir,
    }

    fn on_disk() -> OnDisk {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("app.sqlite3")).unwrap();
        let path = dir.path().join("book.pdf");
        std::fs::write(&path, "pdf").unwrap();
        OnDisk {
            document_id: db.register_document(&path).unwrap().id,
            notebook_id: db.create_notebook("Study").unwrap().id,
            db,
            dir,
        }
    }

    fn capture_input(f: &OnDisk, png: Option<&str>) -> CreateExcerptInput {
        CreateExcerptInput {
            document_id: f.document_id.clone(),
            notebook_id: f.notebook_id.clone(),
            anchor: AnchorLocation::Pdf {
                page_index: 0,
                rects: vec![NormalizedRect {
                    x: 0.1,
                    y: 0.1,
                    width: 0.5,
                    height: 0.5,
                }],
                page_spans: None,
            },
            excerpt_text: None,
            excerpt_image_png: png.map(str::to_owned),
            color: "#fde047".to_owned(),
            parent_node_id: None,
            pos_x: 0.0,
            pos_y: 0.0,
            location_label: None,
            expected_file_hash: None,
        }
    }

    /// A PNG signature in base64 is all core checks.
    const PNG_BASE64: &str = "iVBORw0KGgo=";

    fn capture_files(f: &OnDisk) -> usize {
        std::fs::read_dir(f.dir.path().join("captures")).map_or(0, Iterator::count)
    }

    #[test]
    fn a_capture_is_stored_under_its_annotation_id() {
        let mut f = on_disk();
        let created =
            f.db.create_excerpt(&capture_input(&f, Some(PNG_BASE64)))
                .unwrap();
        let id = &created.annotation.id;

        assert_eq!(
            created.annotation.excerpt_image_path.as_deref(),
            Some(format!("captures/{id}.png").as_str()),
            "stored relative, so the data directory can move"
        );
        assert_eq!(created.card.title, "Image excerpt");
        let path = f.db.capture_path(id).unwrap().unwrap();
        assert_eq!(
            path,
            f.dir.path().join("captures").join(format!("{id}.png"))
        );
        assert!(std::fs::read(path).unwrap().starts_with(b"\x89PNG"));
    }

    /// Undo Delete must restore exactly what was deleted (#97).
    #[test]
    fn a_deleted_capture_excerpt_restores_with_its_id_card_link_and_image() {
        let mut f = on_disk();
        let created =
            f.db.create_excerpt(&capture_input(&f, Some(PNG_BASE64)))
                .unwrap();
        let id = created.annotation.id.clone();
        let path = f.db.capture_path(&id).unwrap().unwrap();

        f.db.delete_annotation(&id).unwrap();
        let graph = f.db.load_notebook_graph(&f.notebook_id).unwrap();
        assert!(graph.annotations.is_empty());
        assert_eq!(graph.cards.len(), 1, "the card is never deleted with it");
        assert!(graph.cards[0].annotation_ids.is_empty());
        assert_eq!(graph.nodes.len(), 1);
        assert!(path.exists(), "the capture is kept for Undo");

        let restored = f.db.restore_annotation(&id).unwrap();
        assert_eq!(restored.annotation, created.annotation);
        assert_eq!(restored.cards, vec![created.card.clone()]);
        assert_eq!(f.db.capture_path(&id).unwrap(), Some(path.clone()));
        assert!(std::fs::read(&path).unwrap().starts_with(b"\x89PNG"));

        let graph = f.db.load_notebook_graph(&f.notebook_id).unwrap();
        assert_eq!(graph.annotations, vec![created.annotation]);
        assert_eq!(graph.cards, vec![created.card]);
    }

    #[test]
    fn a_deleted_annotation_is_gone_to_every_read_until_restored() {
        let mut f = on_disk();
        let created =
            f.db.create_excerpt(&capture_input(&f, Some(PNG_BASE64)))
                .unwrap();
        let id = created.annotation.id.clone();
        let not_found = |result: CoreResult<_>| matches!(result, Err(CoreError::NotFound { .. }));

        assert!(not_found(f.db.restore_annotation(&id).map(|_| ())));
        f.db.delete_annotation(&id).unwrap();
        assert!(not_found(f.db.delete_annotation(&id)));
        assert!(not_found(f.db.capture_path(&id).map(|_| ())));
        let patch = AnnotationPatch {
            note: Some("late".to_owned()),
            color: None,
            style: None,
        };
        assert!(not_found(f.db.update_annotation(&id, &patch).map(|_| ())));
        let card =
            f.db.update_card(
                &created.card.id,
                &CardPatch {
                    title: Some("Renamed".to_owned()),
                    markdown_notes: None,
                    tags: None,
                },
            )
            .unwrap();
        assert!(card.annotation_ids.is_empty());

        f.db.restore_annotation(&id).unwrap();
        assert!(not_found(f.db.restore_annotation(&id).map(|_| ())));
        assert_eq!(
            f.db.update_annotation(&id, &patch).unwrap().note.as_deref(),
            Some("late")
        );
    }

    /// Undo history is in memory, so a delete becomes final on the next launch.
    #[test]
    fn reopening_purges_deleted_annotations_their_links_and_captures() {
        let mut f = on_disk();
        let deleted =
            f.db.create_excerpt(&capture_input(&f, Some(PNG_BASE64)))
                .unwrap();
        let kept =
            f.db.create_excerpt(&capture_input(&f, Some(PNG_BASE64)))
                .unwrap();
        f.db.delete_annotation(&deleted.annotation.id).unwrap();
        assert_eq!(capture_files(&f), 2);

        // Close the first session before relaunching so the session lock is released.
        f.db = Database::open_in_memory().unwrap();
        let db = Database::open(&f.dir.path().join("app.sqlite3")).unwrap();
        assert_eq!(count(&db, "annotations"), 1);
        assert_eq!(count(&db, "card_annotations"), 1);
        assert_eq!(count(&db, "note_cards"), 2, "cards outlive their source");
        assert_eq!(capture_files(&f), 1);
        assert!(
            db.capture_path(&kept.annotation.id)
                .unwrap()
                .unwrap()
                .exists()
        );
        f.db = db;
        assert!(matches!(
            f.db.restore_annotation(&deleted.annotation.id),
            Err(CoreError::NotFound { .. })
        ));
    }

    #[test]
    fn opening_a_second_connection_while_live_keeps_pending_undo_and_captures() {
        let mut f = on_disk();
        let deleted =
            f.db.create_excerpt(&capture_input(&f, Some(PNG_BASE64)))
                .unwrap();
        f.db.delete_annotation(&deleted.annotation.id).unwrap();
        assert_eq!(capture_files(&f), 1);

        let second = Database::open(&f.dir.path().join("app.sqlite3")).unwrap();
        assert_eq!(count(&second, "annotations"), 1);
        assert_eq!(capture_files(&f), 1);

        let restored = f.db.restore_annotation(&deleted.annotation.id).unwrap();
        assert_eq!(restored.annotation, deleted.annotation);
        assert_eq!(restored.cards, vec![deleted.card]);
        assert!(
            f.db.capture_path(&deleted.annotation.id)
                .unwrap()
                .unwrap()
                .exists()
        );
    }

    #[test]
    fn an_invalid_capture_writes_nothing() {
        let mut f = on_disk();
        let input = capture_input(&f, Some("R0lGODlh"));
        assert!(matches!(
            f.db.create_excerpt(&input),
            Err(CoreError::InvalidCapture(_))
        ));
        assert_eq!(capture_files(&f), 0);
        assert_eq!(count(&f.db, "annotations"), 0);
    }

    #[test]
    fn a_failed_transaction_removes_the_capture() {
        let mut f = on_disk();
        f.db.conn
            .execute_batch(
                "CREATE TRIGGER fail_node BEFORE INSERT ON mindmap_nodes
                 BEGIN SELECT RAISE(ABORT, 'injected failure'); END;",
            )
            .unwrap();
        let input = capture_input(&f, Some(PNG_BASE64));
        assert!(matches!(
            f.db.create_excerpt(&input),
            Err(CoreError::Database(_))
        ));
        assert_eq!(capture_files(&f), 0);
        assert_eq!(count(&f.db, "annotations"), 0);
    }

    #[test]
    fn a_rejected_anchor_writes_no_capture() {
        let mut f = on_disk();
        let mut input = capture_input(&f, Some(PNG_BASE64));
        input.document_id = "missing".to_owned();
        assert!(matches!(
            f.db.create_excerpt(&input),
            Err(CoreError::NotFound { .. })
        ));
        assert_eq!(capture_files(&f), 0);
    }

    #[test]
    fn capture_path_distinguishes_no_image_from_no_annotation() {
        let mut f = on_disk();
        let mut input = capture_input(&f, None);
        input.excerpt_text = Some("text only".to_owned());
        let created = f.db.create_excerpt(&input).unwrap();
        assert_eq!(f.db.capture_path(&created.annotation.id).unwrap(), None);
        assert!(matches!(
            f.db.capture_path("missing"),
            Err(CoreError::NotFound { .. })
        ));
    }

    #[test]
    fn an_in_memory_database_refuses_captures() {
        let mut f = fixture();
        let mut input = excerpt(&f, None);
        input.excerpt_image_png = Some(PNG_BASE64.to_owned());
        assert!(matches!(
            f.db.create_excerpt(&input),
            Err(CoreError::InvalidCapture(_))
        ));
    }

    #[test]
    fn long_titles_are_cut_on_character_boundaries() {
        let long = "汉".repeat(200);
        let title = card_title(Some(&long), None);
        assert_eq!(title.chars().count(), CARD_TITLE_MAX_CHARS);
        assert!(title.ends_with('…'));
        assert_eq!(
            card_title(Some("\n\n  second line \nx"), None),
            "second line x"
        );
        assert_eq!(
            card_title(Some("\n\n  first para\n\nsecond para"), None),
            "first para"
        );
        assert_eq!(card_title(None, Some("p. 12")), "Figure · p. 12");
        assert_eq!(card_title(None, None), "Image excerpt");
    }

    #[test]
    fn card_title_contract_matches_shared_fixture() {
        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct CardTitlesFixture {
            excerpt_cases: Vec<ExcerptTitleCase>,
            annotation_cases: Vec<AnnotationTitleCase>,
        }

        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct ExcerptTitleCase {
            name: String,
            excerpt_text: Option<String>,
            location_label: Option<String>,
            expected: String,
        }

        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct AnnotationTitleCase {
            name: String,
            excerpt_text: Option<String>,
            has_image: bool,
            note: Option<String>,
            location_label: Option<String>,
            expected: String,
        }

        let fixture: CardTitlesFixture =
            serde_json::from_str(include_str!("../../../fixtures/contract/card-titles.json"))
                .expect("parse card-titles contract fixture");

        for case in &fixture.excerpt_cases {
            let actual = card_title(case.excerpt_text.as_deref(), case.location_label.as_deref());
            assert_eq!(actual, case.expected, "excerpt case {}", case.name);
            assert!(
                actual.chars().count() <= CARD_TITLE_MAX_CHARS,
                "excerpt case {} exceeded max chars",
                case.name
            );
        }

        for case in &fixture.annotation_cases {
            let actual = card_title_for_annotation(
                case.excerpt_text.as_deref(),
                case.has_image,
                case.note.as_deref(),
                case.location_label.as_deref(),
            );
            assert_eq!(actual, case.expected, "annotation case {}", case.name);
            assert!(
                actual.chars().count() <= CARD_TITLE_MAX_CHARS,
                "annotation case {} exceeded max chars",
                case.name
            );
        }

        // Existing persisted cards keep their stored titles untouched (#235).
        let mut f = self::fixture();
        let mut input = excerpt(&f, None);
        input.excerpt_text = Some("lazy dog.\nPack my box".to_owned());
        let created = f.db.create_excerpt(&input).unwrap();
        assert_eq!(created.card.title, "lazy dog. Pack my box");
        let renamed =
            f.db.update_card(
                &created.card.id,
                &CardPatch {
                    title: Some("Custom title".to_owned()),
                    markdown_notes: None,
                    tags: None,
                },
            )
            .unwrap();
        assert_eq!(renamed.title, "Custom title");
        let loaded = f.db.load_notebook_graph(&f.notebook_id).unwrap();
        assert_eq!(
            loaded
                .cards
                .iter()
                .find(|c| c.id == created.card.id)
                .map(|c| c.title.as_str()),
            Some("Custom title")
        );
    }

    #[test]
    fn card_patch_updates_only_given_fields() {
        let mut f = fixture();
        let created = f.db.create_excerpt(&excerpt(&f, None)).unwrap();
        let updated =
            f.db.update_card(
                &created.card.id,
                &CardPatch {
                    title: None,
                    markdown_notes: Some("**note**".to_owned()),
                    tags: Some(vec!["a".to_owned(), "b".to_owned()]),
                },
            )
            .unwrap();
        assert_eq!(updated.title, "some");
        assert_eq!(updated.markdown_notes, "**note**");
        assert_eq!(updated.tags, ["a", "b"]);
        assert_eq!(updated.annotation_ids, created.card.annotation_ids);
    }

    #[test]
    fn node_layout_persists() {
        let mut f = fixture();
        let created = f.db.create_excerpt(&excerpt(&f, None)).unwrap();
        f.db.update_node_layout(
            &created.node.id,
            &NodeLayoutPatch {
                pos_x: 5.0,
                pos_y: 6.0,
                is_collapsed: true,
            },
        )
        .unwrap();
        let node =
            f.db.load_notebook_graph(&f.notebook_id)
                .unwrap()
                .nodes
                .remove(0);
        assert_eq!(
            (node.pos_x, node.pos_y, node.is_collapsed),
            (5.0, 6.0, true)
        );
    }

    #[test]
    fn edges_reject_self_links_duplicates_and_foreign_nodes() {
        let mut f = fixture();
        let a = f.db.create_excerpt(&excerpt(&f, None)).unwrap().node.id;
        let b = f.db.create_excerpt(&excerpt(&f, None)).unwrap().node.id;
        let notebook = f.notebook_id.clone();

        assert!(matches!(
            f.db.create_edge(&notebook, &a, &a, None),
            Err(CoreError::InvalidGraph(_))
        ));
        let edge =
            f.db.create_edge(&notebook, &a, &b, Some("see also"))
                .unwrap();
        assert_eq!(edge.label.as_deref(), Some("see also"));
        assert!(f.db.create_edge(&notebook, &a, &b, None).is_err());

        let other = f.db.create_notebook("Other").unwrap().id;
        assert!(matches!(
            f.db.create_edge(&other, &a, &b, None),
            Err(CoreError::InvalidGraph(_))
        ));

        f.db.delete_edge(&edge.id).unwrap();
        assert!(matches!(
            f.db.delete_edge(&edge.id),
            Err(CoreError::NotFound { .. })
        ));
    }

    #[test]
    fn deleting_a_parent_promotes_children_and_drops_its_edges() {
        let mut f = fixture();
        let parent = f.db.create_excerpt(&excerpt(&f, None)).unwrap();
        let input = excerpt(&f, Some(parent.node.id.clone()));
        let child = f.db.create_excerpt(&input).unwrap();

        f.db.conn
            .execute("DELETE FROM mindmap_nodes WHERE id = ?1", [&parent.node.id])
            .unwrap();

        let graph = f.db.load_notebook_graph(&f.notebook_id).unwrap();
        assert_eq!(graph.nodes.len(), 1);
        assert_eq!(graph.nodes[0].id, child.node.id);
        assert_eq!(graph.nodes[0].parent_node_id, None);
        assert!(graph.edges.is_empty());
    }

    #[test]
    fn a_document_with_annotations_cannot_be_deleted() {
        let mut f = fixture();
        f.db.create_excerpt(&excerpt(&f, None)).unwrap();
        let result =
            f.db.conn
                .execute("DELETE FROM documents WHERE id = ?1", [&f.document_id]);
        assert!(result.is_err());
    }

    #[test]
    fn loading_a_missing_notebook_is_not_found() {
        let db = Database::open_in_memory().unwrap();
        assert!(matches!(
            db.load_notebook_graph("missing"),
            Err(CoreError::NotFound { .. })
        ));
    }

    #[test]
    fn reading_preferences_round_trip_and_validate() {
        let db = Database::open_in_memory().unwrap();
        let default_prefs = db.get_reading_preferences().unwrap();
        assert_eq!(default_prefs, ReadingPreferences::default());

        let updated = ReadingPreferences {
            theme: crate::domain::ReadingTheme::Sepia,
            font_family: crate::domain::ReadingFontFamily::NewYork,
            font_size: 125,
            line_spacing: 1.9,
            margins: crate::domain::ReadingMargins::Wide,
            page_width: crate::domain::ReadingPageWidth::Full,
            justify: false,
            dim_images: true,
            epub_reading_mode: crate::domain::EpubReadingMode::Scroll,
            page_transition: crate::domain::PageTransition::Fade,
            scroll_page_transition: Some(crate::domain::ScrollPageTransition::None),
            tint_pdf_pages: true,
            focus_mode_full_screen: true,
            wheel_sensitivity: 4,
            epub_bilingual_view: EpubBilingualView::Original,
        };
        let saved = db.save_reading_preferences(&updated).unwrap();
        assert_eq!(saved, updated);
        assert_eq!(db.get_reading_preferences().unwrap(), updated);

        let mut invalid = updated.clone();
        invalid.font_size = 300;
        assert!(matches!(
            db.save_reading_preferences(&invalid),
            Err(CoreError::InvalidPreferences(_))
        ));

        for invalid_sensitivity in [0_u8, 6_u8] {
            let mut bad = updated.clone();
            bad.wheel_sensitivity = invalid_sensitivity;
            assert!(matches!(
                db.save_reading_preferences(&bad),
                Err(CoreError::InvalidPreferences(_))
            ));
        }
    }

    #[test]
    fn stored_preferences_load_with_any_known_transition_and_without_the_field() {
        let db = Database::open_in_memory().unwrap();
        // Every mode a released build could have written, plus a row from
        // before the field existed (no `pageTransition` key at all).
        let cases = [
            (Some("none"), crate::domain::PageTransition::None),
            (Some("slide"), crate::domain::PageTransition::Slide),
            (Some("fade"), crate::domain::PageTransition::Fade),
            // The name this mode had before the rename, as an older build wrote it.
            (Some("flip"), crate::domain::PageTransition::Curl),
            (Some("curl"), crate::domain::PageTransition::Curl),
            (None, crate::domain::PageTransition::Slide),
        ];
        for (stored, expected) in cases {
            let mut row = serde_json::json!({
                "theme": "sepia",
                "fontFamily": "charter",
                "fontSize": 110,
                "lineSpacing": 1.4,
                "margins": "wide",
                "pageWidth": "full",
                "justify": false,
                "dimImages": true,
                "epubReadingMode": "paged",
            });
            if let Some(mode) = stored {
                row["pageTransition"] = serde_json::json!(mode);
            }
            db.conn
                .execute(
                    "INSERT INTO reading_preferences (id, preferences_json) VALUES (1, ?1)
                     ON CONFLICT (id) DO UPDATE SET preferences_json = excluded.preferences_json",
                    params![row.to_string()],
                )
                .unwrap();

            let prefs = db.get_reading_preferences().unwrap();
            assert_eq!(prefs.page_transition, expected, "stored {row}");
            assert_eq!(prefs.scroll_page_transition, None, "stored {row}");
            assert_eq!(prefs.font_size, 110);
            // The row predates both appearance switches and wheel sensitivity.
            assert!(!prefs.tint_pdf_pages, "stored {row}");
            assert!(!prefs.focus_mode_full_screen, "stored {row}");
            assert_eq!(
                prefs.wheel_sensitivity,
                ReadingPreferences::DEFAULT_WHEEL_SENSITIVITY,
                "stored {row}"
            );
        }
    }

    #[test]
    fn page_transition_migration_renames_flip_to_curl() {
        let mut conn = Connection::open_in_memory().unwrap();
        // Bring the database to version 10, as the previous release left it.
        for (version, sql) in (1_u32..).zip(&MIGRATIONS[..10]) {
            conn.execute_batch(sql).unwrap();
            conn.pragma_update(None, "user_version", version).unwrap();
        }
        conn.execute(
            "INSERT INTO reading_preferences (id, preferences_json) VALUES (1, ?1)",
            params![
                r#"{"theme":"dark","fontFamily":"mono","fontSize":100,"lineSpacing":1.75,"margins":"normal","pageWidth":"standard","justify":true,"dimImages":false,"epubReadingMode":"spread","pageTransition":"flip"}"#
            ],
        )
        .unwrap();
        migrate(&mut conn).unwrap();
        let db = Database {
            conn,
            captures: None,
            library: None,
            sole_connection_on_open: true,
            _session_lock: None,
        };

        assert_eq!(
            db.get_reading_preferences().unwrap().page_transition,
            crate::domain::PageTransition::Curl
        );
        // The row is canonical now, not merely readable under the alias.
        let stored: String = db
            .conn
            .query_row(
                "SELECT preferences_json FROM reading_preferences WHERE id = 1",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let value: serde_json::Value = serde_json::from_str(&stored).unwrap();
        assert_eq!(value["pageTransition"], serde_json::json!("curl"));
    }

    #[test]
    fn stored_preferences_keep_the_appearance_switches() {
        let db = Database::open_in_memory().unwrap();
        let stored = serde_json::json!({
            "theme": "dark",
            "fontFamily": "original",
            "fontSize": 100,
            "lineSpacing": 1.75,
            "margins": "normal",
            "pageWidth": "standard",
            "justify": true,
            "dimImages": false,
            "epubReadingMode": "spread",
            "pageTransition": "slide",
            "tintPdfPages": true,
            "focusModeFullScreen": true,
        });
        db.conn
            .execute(
                "INSERT INTO reading_preferences (id, preferences_json) VALUES (1, ?1)",
                params![stored.to_string()],
            )
            .unwrap();

        let prefs = db.get_reading_preferences().unwrap();
        assert!(prefs.tint_pdf_pages);
        assert!(prefs.focus_mode_full_screen);
        assert_eq!(prefs.epub_bilingual_view, EpubBilingualView::Both);

        let mut hidden = prefs.clone();
        hidden.epub_bilingual_view = EpubBilingualView::Original;
        let saved = db.save_reading_preferences(&hidden).unwrap();
        assert_eq!(saved.epub_bilingual_view, EpubBilingualView::Original);
        assert_eq!(
            db.get_reading_preferences().unwrap().epub_bilingual_view,
            EpubBilingualView::Original
        );

        let mut translation_only = prefs.clone();
        translation_only.epub_bilingual_view = EpubBilingualView::Translation;
        let saved_trans = db.save_reading_preferences(&translation_only).unwrap();
        assert_eq!(
            saved_trans.epub_bilingual_view,
            EpubBilingualView::Translation
        );
        assert_eq!(
            db.get_reading_preferences().unwrap().epub_bilingual_view,
            EpubBilingualView::Translation
        );

        // Legacy stored `showEpubTranslation` boolean upgrades on load (#286).
        for (legacy_bool, expected) in [
            (false, EpubBilingualView::Original),
            (true, EpubBilingualView::Both),
        ] {
            let legacy_row = serde_json::json!({
                "theme": "dark",
                "fontFamily": "original",
                "fontSize": 100,
                "lineSpacing": 1.75,
                "margins": "normal",
                "pageWidth": "standard",
                "justify": true,
                "dimImages": false,
                "epubReadingMode": "spread",
                "pageTransition": "slide",
                "showEpubTranslation": legacy_bool,
            });
            db.conn
                .execute(
                    "INSERT INTO reading_preferences (id, preferences_json) VALUES (1, ?1)
                     ON CONFLICT (id) DO UPDATE SET preferences_json = excluded.preferences_json",
                    params![legacy_row.to_string()],
                )
                .unwrap();
            assert_eq!(
                db.get_reading_preferences().unwrap().epub_bilingual_view,
                expected
            );
        }

        // Unknown future `epubBilingualView` stored value falls back cleanly.
        let future_row = serde_json::json!({
            "theme": "dark",
            "fontFamily": "original",
            "fontSize": 100,
            "lineSpacing": 1.75,
            "margins": "normal",
            "pageWidth": "standard",
            "justify": true,
            "dimImages": false,
            "epubReadingMode": "spread",
            "pageTransition": "slide",
            "epubBilingualView": "side-by-side",
        });
        db.conn
            .execute(
                "INSERT INTO reading_preferences (id, preferences_json) VALUES (1, ?1)
                 ON CONFLICT (id) DO UPDATE SET preferences_json = excluded.preferences_json",
                params![future_row.to_string()],
            )
            .unwrap();
        assert_eq!(
            db.get_reading_preferences().unwrap().epub_bilingual_view,
            EpubBilingualView::Both
        );
    }

    #[test]
    fn an_unknown_stored_transition_falls_back_instead_of_failing_the_load() {
        let db = Database::open_in_memory().unwrap();
        // A newer build wrote a mode this one does not know.
        let stored = serde_json::json!({
            "theme": "dark",
            "fontFamily": "mono",
            "fontSize": 120,
            "lineSpacing": 1.9,
            "margins": "narrow",
            "pageWidth": "standard",
            "justify": true,
            "dimImages": false,
            "epubReadingMode": "spread",
            "pageTransition": "peel",
        });
        db.conn
            .execute(
                "INSERT INTO reading_preferences (id, preferences_json) VALUES (1, ?1)",
                params![stored.to_string()],
            )
            .unwrap();

        let prefs = db.get_reading_preferences().unwrap();
        assert_eq!(prefs.page_transition, crate::domain::PageTransition::Slide);
        // The rest of the row still loads; only the unknown field degrades.
        assert_eq!(prefs.theme, crate::domain::ReadingTheme::Dark);
        assert_eq!(prefs.font_size, 120);
    }

    #[test]
    fn stored_scroll_page_transition_loads_valid_values_and_tolerates_unknown_ones() {
        let db = Database::open_in_memory().unwrap();
        let cases = [
            (serde_json::Value::Null, None),
            (
                serde_json::json!("none"),
                Some(crate::domain::ScrollPageTransition::None),
            ),
            (
                serde_json::json!("fade"),
                Some(crate::domain::ScrollPageTransition::Fade),
            ),
            // A newer build (or unknown mode) degrades cleanly to `None`.
            (serde_json::json!("glide"), None),
        ];
        for (stored_value, expected) in cases {
            let stored = serde_json::json!({
                "theme": "dark",
                "fontFamily": "mono",
                "fontSize": 120,
                "lineSpacing": 1.9,
                "margins": "narrow",
                "pageWidth": "standard",
                "justify": true,
                "dimImages": false,
                "epubReadingMode": "scroll",
                "pageTransition": "curl",
                "scrollPageTransition": stored_value,
            });
            db.conn
                .execute(
                    "INSERT INTO reading_preferences (id, preferences_json) VALUES (1, ?1)
                     ON CONFLICT (id) DO UPDATE SET preferences_json = excluded.preferences_json",
                    params![stored.to_string()],
                )
                .unwrap();

            let prefs = db.get_reading_preferences().unwrap();
            assert_eq!(prefs.scroll_page_transition, expected, "stored {stored}");
            assert_eq!(prefs.page_transition, crate::domain::PageTransition::Curl);
            assert_eq!(prefs.theme, crate::domain::ReadingTheme::Dark);
        }
    }

    #[test]
    fn page_width_and_wheel_sensitivity_persist_across_database_reopen() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("reading-width.sqlite");
        let preferences = ReadingPreferences {
            page_width: crate::domain::ReadingPageWidth::Full,
            wheel_sensitivity: 5,
            ..ReadingPreferences::default()
        };
        {
            let db = Database::open(&path).unwrap();
            db.save_reading_preferences(&preferences).unwrap();
        }
        let reopened = Database::open(&path).unwrap();
        assert_eq!(reopened.get_reading_preferences().unwrap(), preferences);
    }

    #[test]
    fn stored_wheel_sensitivity_out_of_range_or_unknown_degrades_to_default() {
        let db = Database::open_in_memory().unwrap();
        for bad_value in [
            serde_json::json!(0),
            serde_json::json!(9),
            serde_json::json!(-1),
            serde_json::json!("fast"),
            serde_json::Value::Null,
        ] {
            let stored = serde_json::json!({
                "theme": "light",
                "fontFamily": "original",
                "fontSize": 100,
                "lineSpacing": 1.75,
                "margins": "normal",
                "pageWidth": "standard",
                "justify": true,
                "dimImages": false,
                "epubReadingMode": "spread",
                "pageTransition": "slide",
                "wheelSensitivity": bad_value,
            });
            db.conn
                .execute(
                    "INSERT INTO reading_preferences (id, preferences_json) VALUES (1, ?1)
                     ON CONFLICT (id) DO UPDATE SET preferences_json = excluded.preferences_json",
                    params![stored.to_string()],
                )
                .unwrap();

            let prefs = db.get_reading_preferences().unwrap();
            assert_eq!(
                prefs.wheel_sensitivity,
                ReadingPreferences::DEFAULT_WHEEL_SENSITIVITY,
                "stored {stored}"
            );
            assert_eq!(prefs.theme, crate::domain::ReadingTheme::Light);
        }
    }

    #[test]
    fn appearance_migration_rewrites_stored_preferences() {
        use crate::domain::{EpubReadingMode, ReadingFontFamily, ReadingMargins, ReadingTheme};

        let cases = [
            (
                r#"{"theme":"sepia","fontFamily":"serif","fontSize":110,"lineSpacing":1.4,"readingWidth":"narrow","epubReadingMode":"paged"}"#,
                ReadingTheme::Sepia,
                ReadingFontFamily::Charter,
                ReadingMargins::Wide,
            ),
            (
                r#"{"theme":"light","fontFamily":"sans","fontSize":100,"lineSpacing":1.75,"readingWidth":"medium","epubReadingMode":"spread"}"#,
                ReadingTheme::Light,
                ReadingFontFamily::SfPro,
                ReadingMargins::Normal,
            ),
            (
                r#"{"theme":"dark","fontFamily":"mono","fontSize":100,"lineSpacing":1.75,"readingWidth":"full","epubReadingMode":"spread"}"#,
                ReadingTheme::Dark,
                ReadingFontFamily::Mono,
                ReadingMargins::Narrow,
            ),
        ];
        for (stored, theme, font_family, margins) in cases {
            let mut conn = Connection::open_in_memory().unwrap();
            // Bring the database to version 6, as a released build left it.
            for (version, sql) in (1_u32..).zip(&MIGRATIONS[..6]) {
                conn.execute_batch(sql).unwrap();
                conn.pragma_update(None, "user_version", version).unwrap();
            }
            conn.execute(
                "INSERT INTO reading_preferences (id, preferences_json) VALUES (1, ?1)",
                params![stored],
            )
            .unwrap();
            migrate(&mut conn).unwrap();
            let db = Database {
                conn,
                captures: None,
                library: None,
                sole_connection_on_open: true,
                _session_lock: None,
            };

            let prefs = db.get_reading_preferences().unwrap();
            assert_eq!(prefs.theme, theme);
            assert_eq!(prefs.font_family, font_family);
            assert_eq!(prefs.margins, margins);
            assert_eq!(prefs.page_width, crate::domain::ReadingPageWidth::Standard);
            assert!(prefs.justify);
            assert!(!prefs.dim_images);
            assert_eq!(prefs.page_transition, crate::domain::PageTransition::Slide);
            assert!(prefs.validate().is_ok());
            if theme == ReadingTheme::Sepia {
                assert_eq!(prefs.font_size, 110);
                assert_eq!(prefs.epub_reading_mode, EpubReadingMode::Paged);
            }
        }
    }

    #[test]
    fn new_installs_default_to_the_auto_theme_and_publisher_fonts() {
        let db = Database::open_in_memory().unwrap();
        let prefs = db.get_reading_preferences().unwrap();
        assert_eq!(prefs.theme, crate::domain::ReadingTheme::Auto);
        assert_eq!(
            prefs.font_family,
            crate::domain::ReadingFontFamily::Original
        );
    }

    fn register_pdf(db: &Database, dir: &Path, name: &str) -> String {
        let path = dir.join(name);
        // Registration hashes the bytes; distinct content keeps the documents apart.
        std::fs::write(&path, format!("%PDF-1.7 {name}")).unwrap();
        db.register_document(&path).unwrap().id
    }

    fn two_page_layout() -> PdfLayout {
        PdfLayout {
            display_mode: PdfDisplayMode::TwoPage,
            zoom_mode: PdfZoomMode::FitPage,
            scale: 1.5,
            rotation: 90,
            cover_page_alone: true,
        }
    }

    #[test]
    fn pdf_layout_round_trips_every_field_together() {
        let db = Database::open_in_memory().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let pdf = register_pdf(&db, dir.path(), "book.pdf");
        assert_eq!(db.get_pdf_layout(&pdf).unwrap(), PdfLayout::default());

        let saved = db.save_pdf_layout(&pdf, &two_page_layout()).unwrap();
        assert_eq!(saved, two_page_layout());
        assert_eq!(db.get_pdf_layout(&pdf).unwrap(), two_page_layout());

        // A second save replaces the row rather than adding one.
        let custom = PdfLayout {
            zoom_mode: PdfZoomMode::Custom,
            scale: 2.25,
            ..two_page_layout()
        };
        db.save_pdf_layout(&pdf, &custom).unwrap();
        assert_eq!(db.get_pdf_layout(&pdf).unwrap(), custom);
        assert_eq!(count(&db, "pdf_document_layouts"), 1);
    }

    #[test]
    fn pdf_layout_rejects_invalid_values_and_non_pdf_documents() {
        let f = fixture();
        let pdf = register_pdf(&f.db, f._dir.path(), "book.pdf");
        for scale in [0.1, 4.5, f64::NAN, f64::INFINITY] {
            let layout = PdfLayout {
                scale,
                ..PdfLayout::default()
            };
            assert!(matches!(
                f.db.save_pdf_layout(&pdf, &layout),
                Err(CoreError::InvalidLayout(_))
            ));
        }
        let tilted = PdfLayout {
            rotation: 45,
            ..PdfLayout::default()
        };
        assert!(matches!(
            f.db.save_pdf_layout(&pdf, &tilted),
            Err(CoreError::InvalidLayout(_))
        ));
        // The fixture's document is a text file.
        assert!(matches!(
            f.db.get_pdf_layout(&f.document_id),
            Err(CoreError::InvalidLayout(_))
        ));
        assert!(matches!(
            f.db.save_pdf_layout(&f.document_id, &PdfLayout::default()),
            Err(CoreError::InvalidLayout(_))
        ));
        assert!(matches!(
            f.db.get_pdf_layout("missing"),
            Err(CoreError::NotFound { .. })
        ));
        assert!(matches!(
            f.db.save_pdf_layout("missing", &PdfLayout::default()),
            Err(CoreError::NotFound { .. })
        ));
        assert_eq!(count(&f.db, "pdf_document_layouts"), 0);
    }

    #[test]
    fn new_pdfs_inherit_the_last_saved_display_and_zoom_only() {
        let db = Database::open_in_memory().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let first = register_pdf(&db, dir.path(), "first.pdf");
        let second = register_pdf(&db, dir.path(), "second.pdf");
        let fresh = register_pdf(&db, dir.path(), "fresh.pdf");

        db.save_pdf_layout(&first, &two_page_layout()).unwrap();
        let single = PdfLayout {
            display_mode: PdfDisplayMode::Single,
            zoom_mode: PdfZoomMode::Custom,
            scale: 0.75,
            rotation: 180,
            cover_page_alone: false,
        };
        db.save_pdf_layout(&second, &single).unwrap();
        // Rotation and the cover page describe one file; they do not carry over.
        let inherited = PdfLayout {
            display_mode: PdfDisplayMode::Single,
            zoom_mode: PdfZoomMode::Custom,
            scale: 0.75,
            rotation: 0,
            cover_page_alone: false,
        };
        assert_eq!(db.get_pdf_layout(&fresh).unwrap(), inherited);

        // Saving the first again, within the same millisecond, makes it the latest.
        // `fresh` has its layout now, so a PDF never read before shows the change.
        db.save_pdf_layout(&first, &two_page_layout()).unwrap();
        let later = register_pdf(&db, dir.path(), "later.pdf");
        assert_eq!(
            db.get_pdf_layout(&later).unwrap(),
            PdfLayout {
                display_mode: PdfDisplayMode::TwoPage,
                zoom_mode: PdfZoomMode::FitPage,
                scale: 1.5,
                ..PdfLayout::default()
            }
        );
        // Documents with their own layout keep it.
        assert_eq!(db.get_pdf_layout(&second).unwrap(), single);
    }

    #[test]
    fn inherited_layouts_are_pinned_on_first_read() {
        let db = Database::open_in_memory().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let first = register_pdf(&db, dir.path(), "first.pdf");
        let second = register_pdf(&db, dir.path(), "second.pdf");
        let third = register_pdf(&db, dir.path(), "third.pdf");

        db.save_pdf_layout(&first, &two_page_layout()).unwrap();
        let inherited = two_page_layout().inherited();
        assert_eq!(db.get_pdf_layout(&second).unwrap(), inherited);
        assert_eq!(count(&db, "pdf_document_layouts"), 2);
        // Reading it again writes nothing new.
        assert_eq!(db.get_pdf_layout(&second).unwrap(), inherited);
        assert_eq!(count(&db, "pdf_document_layouts"), 2);

        // The first PDF changes; the second was left in Two Pages and stays there.
        let continuous = PdfLayout {
            display_mode: PdfDisplayMode::Continuous,
            ..two_page_layout()
        };
        db.save_pdf_layout(&first, &continuous).unwrap();
        assert_eq!(db.get_pdf_layout(&second).unwrap(), inherited);
        // A PDF opened after that inherits the change.
        assert_eq!(db.get_pdf_layout(&third).unwrap(), continuous.inherited());
    }

    #[test]
    fn pinning_an_inherited_layout_keeps_what_new_pdfs_inherit() {
        let db = Database::open_in_memory().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let first = register_pdf(&db, dir.path(), "first.pdf");
        let second = register_pdf(&db, dir.path(), "second.pdf");
        let third = register_pdf(&db, dir.path(), "third.pdf");

        // With nothing saved, the first read pins the default.
        assert_eq!(db.get_pdf_layout(&first).unwrap(), PdfLayout::default());
        db.save_pdf_layout(&first, &two_page_layout()).unwrap();
        // The second's pinned row is now the latest, but it carries the same
        // display and zoom, so the third still inherits the first's choice.
        db.get_pdf_layout(&second).unwrap();
        assert_eq!(
            db.get_pdf_layout(&third).unwrap(),
            two_page_layout().inherited()
        );
    }

    #[test]
    fn pdf_layout_persists_across_reopen_and_goes_with_its_document() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("layout.sqlite");
        let pdf = {
            let db = Database::open(&db_path).unwrap();
            let pdf = register_pdf(&db, dir.path(), "book.pdf");
            db.save_pdf_layout(&pdf, &two_page_layout()).unwrap();
            pdf
        };
        let reopened = Database::open(&db_path).unwrap();
        assert_eq!(reopened.get_pdf_layout(&pdf).unwrap(), two_page_layout());

        reopened
            .conn
            .execute("DELETE FROM documents WHERE id = ?1", [&pdf])
            .unwrap();
        assert_eq!(count(&reopened, "pdf_document_layouts"), 0);
    }

    #[test]
    fn layout_migration_upgrades_a_version_8_database_in_place() {
        let dir = tempfile::tempdir().unwrap();
        let conn = Connection::open_in_memory().unwrap();
        // Bring the database to version 8, as the previous release left it.
        for (version, sql) in (1_u32..).zip(&MIGRATIONS[..8]) {
            conn.execute_batch(sql).unwrap();
            conn.pragma_update(None, "user_version", version).unwrap();
        }
        conn.pragma_update(None, "foreign_keys", true).unwrap();
        let db = Database {
            conn,
            captures: None,
            library: None,
            sole_connection_on_open: true,
            _session_lock: None,
        };
        // Registered as the version 8 schema stores it: today's registration
        // would select columns that schema does not have yet.
        let pdf = "pdf-at-version-8".to_owned();
        db.conn
            .execute(
                "INSERT INTO documents (id, title, file_path, file_hash, format)
                 VALUES (?1, 'book', ?2, 'hash-v8', 'pdf')",
                params![pdf, dir.path().join("book.pdf").to_string_lossy()],
            )
            .unwrap();
        let mut conn = db.conn;
        migrate(&mut conn).unwrap();
        let db = Database {
            conn,
            captures: None,
            library: None,
            sole_connection_on_open: true,
            _session_lock: None,
        };

        assert_eq!(db.schema_version().unwrap() as usize, MIGRATIONS.len());
        assert_eq!(db.list_documents().unwrap()[0].id, pdf);
        // Version 10 adds the reading fraction, unknown for rows that predate it.
        assert_eq!(db.list_documents().unwrap()[0].last_progress, None);
        assert_eq!(db.get_pdf_layout(&pdf).unwrap(), PdfLayout::default());
        db.save_pdf_layout(&pdf, &two_page_layout()).unwrap();
        assert_eq!(db.get_pdf_layout(&pdf).unwrap(), two_page_layout());

        // The schema enforces the same bounds as `PdfLayout::validate`.
        for (column, value) in [
            ("display_mode", "'spread'"),
            ("zoom_mode", "'fit-height'"),
            ("scale", "5"),
            ("rotation", "45"),
            ("cover_page_alone", "2"),
        ] {
            let result = db.conn.execute(
                &format!("UPDATE pdf_document_layouts SET {column} = {value}"),
                [],
            );
            assert!(result.is_err(), "{column} = {value} must be rejected");
        }
    }

    #[test]
    fn bookmarks_round_trip_deduplicate_and_do_not_create_cards_or_annotations() {
        let mut f = fixture();
        let created =
            f.db.create_bookmark(&CreateBookmarkInput {
                document_id: f.document_id.clone(),
                anchor: txt_anchor(),
                label: Some("  Line 1 · some content\nignored  ".to_owned()),
                expected_file_hash: None,
            })
            .unwrap();
        assert_eq!(created.document_id, f.document_id);
        assert_eq!(created.anchor, txt_anchor());
        assert_eq!(created.label, "Line 1 · some content");

        // Adding another bookmark at the same byte offset deduplicates in place.
        let same_location = AnchorLocation::Txt {
            start_byte_offset: 0,
            end_byte_offset: 8,
            line_index: 0,
        };
        let deduplicated =
            f.db.create_bookmark(&CreateBookmarkInput {
                document_id: f.document_id.clone(),
                anchor: same_location.clone(),
                label: None,
                expected_file_hash: None,
            })
            .unwrap();
        assert_eq!(deduplicated.id, created.id);
        assert_eq!(deduplicated.anchor, same_location);
        assert_eq!(deduplicated.label, "Line 1");
        assert_eq!(f.db.list_bookmarks().unwrap().len(), 1);

        // A second bookmark at a different byte offset creates a second entry.
        let second =
            f.db.create_bookmark(&CreateBookmarkInput {
                document_id: f.document_id.clone(),
                anchor: AnchorLocation::Txt {
                    start_byte_offset: 5,
                    end_byte_offset: 12,
                    line_index: 1,
                },
                label: Some("Chapter 2".to_owned()),
                expected_file_hash: None,
            })
            .unwrap();
        assert_ne!(second.id, created.id);
        assert_eq!(f.db.list_bookmarks().unwrap().len(), 2);

        // Bookmarks never create annotations, note cards, or MindMap nodes.
        for table in [
            "annotations",
            "note_cards",
            "card_annotations",
            "mindmap_nodes",
            "mindmap_edges",
        ] {
            assert_eq!(count(&f.db, table), 0, "{table}");
        }

        f.db.delete_bookmark(&created.id).unwrap();
        assert_eq!(f.db.list_bookmarks().unwrap(), vec![second]);
        assert!(matches!(
            f.db.delete_bookmark(&created.id),
            Err(CoreError::NotFound {
                entity: "bookmark",
                ..
            })
        ));
    }

    #[test]
    fn bookmarks_reject_wrong_format_invalid_anchors_and_missing_documents() {
        let mut f = fixture();
        assert!(matches!(
            f.db.create_bookmark(&CreateBookmarkInput {
                document_id: "missing".to_owned(),
                anchor: txt_anchor(),
                label: None,
                expected_file_hash: None,
            }),
            Err(CoreError::NotFound {
                entity: "document",
                ..
            })
        ));

        assert!(matches!(
            f.db.create_bookmark(&CreateBookmarkInput {
                document_id: f.document_id.clone(),
                anchor: AnchorLocation::Pdf {
                    page_index: 0,
                    rects: vec![NormalizedRect {
                        x: 0.0,
                        y: 0.0,
                        width: 1.0,
                        height: 0.1,
                    }],
                    page_spans: None,
                },
                label: None,
                expected_file_hash: None,
            }),
            Err(CoreError::InvalidAnchor(_))
        ));

        assert!(matches!(
            f.db.create_bookmark(&CreateBookmarkInput {
                document_id: f.document_id,
                anchor: AnchorLocation::Txt {
                    start_byte_offset: 4,
                    end_byte_offset: 4,
                    line_index: 0,
                },
                label: None,
                expected_file_hash: None,
            }),
            Err(CoreError::InvalidAnchor(_))
        ));
    }

    #[test]
    fn bookmarks_persist_across_database_reopen() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("app.sqlite3");
        let book_path = dir.path().join("book.pdf");
        std::fs::write(&book_path, "pdf").unwrap();

        let saved = {
            let mut db = Database::open(&db_path).unwrap();
            let doc = db.register_document(&book_path).unwrap();
            db.create_bookmark(&CreateBookmarkInput {
                document_id: doc.id,
                anchor: AnchorLocation::Pdf {
                    page_index: 2,
                    rects: vec![NormalizedRect {
                        x: 0.0,
                        y: 0.25,
                        width: 1.0,
                        height: 0.001,
                    }],
                    page_spans: None,
                },
                label: Some("Page 3".to_owned()),
                expected_file_hash: None,
            })
            .unwrap()
        };

        let reopened = Database::open(&db_path).unwrap();
        assert_eq!(reopened.list_bookmarks().unwrap(), vec![saved]);
    }

    /// T-35 & T-36: Insert-only import preserves existing `(document_id, location_key)`
    /// rows byte-identically, and re-importing the same payload inserts 0 rows.
    #[test]
    fn import_bookmarks_is_insert_only_and_idempotent_on_reimport() {
        let mut f = fixture();
        let existing_anchor = AnchorLocation::Txt {
            start_byte_offset: 0,
            end_byte_offset: 5,
            line_index: 0,
        };
        let existing_row =
            f.db.create_bookmark(&CreateBookmarkInput {
                document_id: f.document_id.clone(),
                anchor: existing_anchor.clone(),
                label: Some("Original receiver label".to_owned()),
                expected_file_hash: None,
            })
            .unwrap();

        let raw_before: (String, String, String, String) = f
            .db
            .conn
            .query_row(
                "SELECT id, label, anchor_payload_json, created_at FROM bookmarks WHERE id = ?1",
                [&existing_row.id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .unwrap();

        // Colliding location_key with different end_byte_offset, label, and created_at,
        // plus two new entries (and an in-batch duplicate of the second new entry).
        let payload = vec![
            ImportBookmarkEntry {
                anchor: AnchorLocation::Txt {
                    start_byte_offset: 0,
                    end_byte_offset: 12,
                    line_index: 0,
                },
                label: Some("Sender overwrite attempt".to_owned()),
                created_at: Some("2025-01-02T03:04:05.678Z".to_owned()),
            },
            ImportBookmarkEntry {
                anchor: AnchorLocation::Txt {
                    start_byte_offset: 10,
                    end_byte_offset: 20,
                    line_index: 1,
                },
                label: Some("Chapter 2".to_owned()),
                created_at: Some("2025-02-03T04:05:06Z".to_owned()),
            },
            ImportBookmarkEntry {
                anchor: AnchorLocation::Txt {
                    start_byte_offset: 10,
                    end_byte_offset: 25,
                    line_index: 1,
                },
                label: Some("Duplicate in same batch".to_owned()),
                created_at: Some("2025-02-04T00:00:00Z".to_owned()),
            },
        ];

        let report =
            f.db.import_bookmarks(&f.document_id, &payload, &ImportLimits::default())
                .unwrap();
        assert_eq!(report.inserted, 1);
        assert_eq!(report.existing, 2);
        assert_eq!(report.skipped, 0);
        assert!(report.skipped_entries.is_empty());
        assert_eq!(report.inserted_bookmarks.len(), 1);
        assert_ne!(report.inserted_bookmarks[0].id, existing_row.id);
        assert_eq!(report.inserted_bookmarks[0].label, "Chapter 2");
        assert_eq!(
            report.inserted_bookmarks[0].created_at,
            "2025-02-03T04:05:06Z"
        );

        // T-36: Existing row is byte-identical after import.
        let raw_after: (String, String, String, String) = f
            .db
            .conn
            .query_row(
                "SELECT id, label, anchor_payload_json, created_at FROM bookmarks WHERE id = ?1",
                [&existing_row.id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .unwrap();
        assert_eq!(raw_before, raw_after);

        // T-35: Re-importing the exact same payload inserts 0 rows and classifies all as existing.
        let second =
            f.db.import_bookmarks(&f.document_id, &payload, &ImportLimits::default())
                .unwrap();
        assert_eq!(second.inserted, 0);
        assert_eq!(second.existing, payload.len());
        assert_eq!(second.skipped, 0);
        assert!(second.skipped_entries.is_empty());
        assert!(second.inserted_bookmarks.is_empty());
        assert_eq!(f.db.list_bookmarks().unwrap().len(), 2);
    }

    /// T-38: Invalid, wrong-format, and oversized entries are skipped with stable
    /// reasons without aborting valid entries in the same batch.
    #[test]
    fn import_bookmarks_skips_invalid_wrong_format_and_oversized_entries_individually() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = Database::open_in_memory().unwrap();

        let txt_path = dir.path().join("notes.txt");
        let epub_path = dir.path().join("book.epub");
        let pdf_path = dir.path().join("paper.pdf");
        std::fs::write(&txt_path, "hello world").unwrap();
        std::fs::write(&epub_path, "epub").unwrap();
        std::fs::write(&pdf_path, "pdf").unwrap();

        let txt_doc = db.register_document(&txt_path).unwrap();
        let epub_doc = db.register_document(&epub_path).unwrap();
        let pdf_doc = db.register_document(&pdf_path).unwrap();

        // 1. TXT document: invalid TXT range, wrong-format Md & Pdf, and one valid TXT entry.
        let txt_report = db
            .import_bookmarks(
                &txt_doc.id,
                &[
                    ImportBookmarkEntry {
                        anchor: AnchorLocation::Txt {
                            start_byte_offset: 5,
                            end_byte_offset: 5,
                            line_index: 0,
                        },
                        label: Some("empty range".to_owned()),
                        created_at: None,
                    },
                    ImportBookmarkEntry {
                        anchor: AnchorLocation::Md {
                            ast_node_id: "heading-1".to_owned(),
                            offset: 0,
                        },
                        label: Some("md on txt".to_owned()),
                        created_at: None,
                    },
                    ImportBookmarkEntry {
                        anchor: AnchorLocation::Txt {
                            start_byte_offset: 0,
                            end_byte_offset: 5,
                            line_index: 0,
                        },
                        label: Some("valid txt".to_owned()),
                        created_at: None,
                    },
                ],
                &ImportLimits::default(),
            )
            .unwrap();
        assert_eq!(txt_report.inserted, 1);
        assert_eq!(txt_report.existing, 0);
        assert_eq!(txt_report.skipped, 2);
        assert_eq!(
            txt_report.skipped_entries,
            vec![
                SkippedBookmark {
                    index: 0,
                    reason: BookmarkSkipReason::InvalidAnchor,
                },
                SkippedBookmark {
                    index: 1,
                    reason: BookmarkSkipReason::FormatMismatch,
                },
            ]
        );
        assert_eq!(txt_report.inserted_bookmarks[0].label, "valid txt");

        // 2. EPUB document: Pdf on Epub, oversized CFI, oversized href, and one valid EPUB entry.
        let limits = ImportLimits::default();
        let valid_rect = NormalizedRect {
            x: 0.1,
            y: 0.1,
            width: 0.2,
            height: 0.1,
        };
        let epub_report = db
            .import_bookmarks(
                &epub_doc.id,
                &[
                    ImportBookmarkEntry {
                        anchor: AnchorLocation::Pdf {
                            page_index: 0,
                            rects: vec![valid_rect],
                            page_spans: None,
                        },
                        label: Some("pdf on epub".to_owned()),
                        created_at: None,
                    },
                    ImportBookmarkEntry {
                        anchor: AnchorLocation::Epub {
                            cfi_range: "a".repeat(limits.max_cfi_bytes + 1),
                            chapter_href: "ch1.xhtml".to_owned(),
                        },
                        label: Some("huge cfi".to_owned()),
                        created_at: None,
                    },
                    ImportBookmarkEntry {
                        anchor: AnchorLocation::Epub {
                            cfi_range: "epubcfi(/6/2!/4/2)".to_owned(),
                            chapter_href: "b".repeat(limits.max_href_bytes + 1),
                        },
                        label: Some("huge href".to_owned()),
                        created_at: None,
                    },
                    ImportBookmarkEntry {
                        anchor: AnchorLocation::Epub {
                            cfi_range: "epubcfi(/6/2!/4/2)".to_owned(),
                            chapter_href: "ch1.xhtml".to_owned(),
                        },
                        label: Some("valid epub".to_owned()),
                        created_at: None,
                    },
                ],
                &limits,
            )
            .unwrap();
        assert_eq!(epub_report.inserted, 1);
        assert_eq!(epub_report.skipped, 3);
        assert_eq!(
            epub_report.skipped_entries,
            vec![
                SkippedBookmark {
                    index: 0,
                    reason: BookmarkSkipReason::FormatMismatch,
                },
                SkippedBookmark {
                    index: 1,
                    reason: BookmarkSkipReason::AnchorLimitExceeded,
                },
                SkippedBookmark {
                    index: 2,
                    reason: BookmarkSkipReason::AnchorLimitExceeded,
                },
            ]
        );

        // 3. PDF document: too many rects, too many pageSpans, span with too many rects, and one valid PDF entry.
        let small_limits = ImportLimits {
            max_rects: 2,
            max_page_spans: 2,
            ..ImportLimits::default()
        };
        let pdf_report = db
            .import_bookmarks(
                &pdf_doc.id,
                &[
                    ImportBookmarkEntry {
                        anchor: AnchorLocation::Pdf {
                            page_index: 0,
                            rects: vec![valid_rect, valid_rect, valid_rect],
                            page_spans: None,
                        },
                        label: None,
                        created_at: None,
                    },
                    ImportBookmarkEntry {
                        anchor: AnchorLocation::Pdf {
                            page_index: 0,
                            rects: vec![valid_rect],
                            page_spans: Some(vec![
                                crate::domain::PdfPageSpan {
                                    page_index: 0,
                                    rects: vec![valid_rect],
                                },
                                crate::domain::PdfPageSpan {
                                    page_index: 1,
                                    rects: vec![valid_rect],
                                },
                                crate::domain::PdfPageSpan {
                                    page_index: 2,
                                    rects: vec![valid_rect],
                                },
                            ]),
                        },
                        label: None,
                        created_at: None,
                    },
                    ImportBookmarkEntry {
                        anchor: AnchorLocation::Pdf {
                            page_index: 0,
                            rects: vec![valid_rect],
                            page_spans: Some(vec![crate::domain::PdfPageSpan {
                                page_index: 0,
                                rects: vec![valid_rect, valid_rect, valid_rect],
                            }]),
                        },
                        label: None,
                        created_at: None,
                    },
                    ImportBookmarkEntry {
                        anchor: AnchorLocation::Pdf {
                            page_index: 4,
                            rects: vec![valid_rect],
                            page_spans: None,
                        },
                        label: Some("valid pdf".to_owned()),
                        created_at: None,
                    },
                ],
                &small_limits,
            )
            .unwrap();
        assert_eq!(pdf_report.inserted, 1);
        assert_eq!(pdf_report.skipped, 3);
        assert_eq!(
            pdf_report.skipped_entries,
            vec![
                SkippedBookmark {
                    index: 0,
                    reason: BookmarkSkipReason::AnchorLimitExceeded,
                },
                SkippedBookmark {
                    index: 1,
                    reason: BookmarkSkipReason::AnchorLimitExceeded,
                },
                SkippedBookmark {
                    index: 2,
                    reason: BookmarkSkipReason::AnchorLimitExceeded,
                },
            ]
        );
    }

    #[test]
    fn import_bookmarks_preserves_valid_utc_timestamps_and_falls_back_otherwise() {
        let mut f = fixture();
        let entries = vec![
            ImportBookmarkEntry {
                anchor: AnchorLocation::Txt {
                    start_byte_offset: 0,
                    end_byte_offset: 1,
                    line_index: 0,
                },
                label: Some("whole seconds".to_owned()),
                created_at: Some("2024-02-29T23:59:59Z".to_owned()),
            },
            ImportBookmarkEntry {
                anchor: AnchorLocation::Txt {
                    start_byte_offset: 2,
                    end_byte_offset: 3,
                    line_index: 1,
                },
                label: Some("millis".to_owned()),
                created_at: Some("2026-11-21T02:55:34.123Z".to_owned()),
            },
            ImportBookmarkEntry {
                anchor: AnchorLocation::Txt {
                    start_byte_offset: 4,
                    end_byte_offset: 5,
                    line_index: 2,
                },
                label: Some("missing ts".to_owned()),
                created_at: None,
            },
            ImportBookmarkEntry {
                anchor: AnchorLocation::Txt {
                    start_byte_offset: 6,
                    end_byte_offset: 7,
                    line_index: 3,
                },
                label: Some("non-utc offset".to_owned()),
                created_at: Some("2026-11-21T02:55:34+08:00".to_owned()),
            },
            ImportBookmarkEntry {
                anchor: AnchorLocation::Txt {
                    start_byte_offset: 8,
                    end_byte_offset: 9,
                    line_index: 4,
                },
                label: Some("non-leap feb 29".to_owned()),
                created_at: Some("2026-02-29T00:00:00Z".to_owned()),
            },
            ImportBookmarkEntry {
                anchor: AnchorLocation::Txt {
                    start_byte_offset: 10,
                    end_byte_offset: 11,
                    line_index: 5,
                },
                label: Some("garbage".to_owned()),
                created_at: Some("not-a-timestamp".to_owned()),
            },
        ];

        let report =
            f.db.import_bookmarks(&f.document_id, &entries, &ImportLimits::default())
                .unwrap();
        assert_eq!(report.inserted, 6);
        assert_eq!(
            report.inserted_bookmarks[0].created_at,
            "2024-02-29T23:59:59Z"
        );
        assert_eq!(
            report.inserted_bookmarks[1].created_at,
            "2026-11-21T02:55:34.123Z"
        );
        for bookmark in &report.inserted_bookmarks[2..] {
            assert!(
                is_valid_iso8601_utc(&bookmark.created_at),
                "fallback timestamp must be valid ISO-8601 UTC, got {}",
                bookmark.created_at
            );
            assert_ne!(bookmark.created_at, "2026-11-21T02:55:34+08:00");
            assert_ne!(bookmark.created_at, "2026-02-29T00:00:00Z");
            assert_ne!(bookmark.created_at, "not-a-timestamp");
        }
    }

    #[test]
    fn bookmark_label_normalization_strips_control_and_bidi_chars_and_truncates() {
        let mut f = fixture();
        // `create_bookmark` and `import_bookmarks` share the same label sanitizer.
        let created = f
            .db
            .create_bookmark(&CreateBookmarkInput {
                document_id: f.document_id.clone(),
                anchor: AnchorLocation::Txt {
                    start_byte_offset: 0,
                    end_byte_offset: 4,
                    line_index: 0,
                },
                label: Some(
                    "\u{0000}\u{202E}   \n  Hello\u{0007}\u{007F}\u{0085}\u{202A}\u{2066}World\u{2069}  \nSecond"
                        .to_owned(),
                ),
                expected_file_hash: None,
            })
            .unwrap();
        assert_eq!(created.label, "HelloWorld");

        let long_label = "x".repeat(120);
        let report =
            f.db.import_bookmarks(
                &f.document_id,
                &[
                    ImportBookmarkEntry {
                        anchor: AnchorLocation::Txt {
                            start_byte_offset: 10,
                            end_byte_offset: 14,
                            line_index: 4,
                        },
                        label: Some("\u{0001}\u{001F}\u{007F}\u{009F}\u{202E}\u{2067}".to_owned()),
                        created_at: None,
                    },
                    ImportBookmarkEntry {
                        anchor: AnchorLocation::Txt {
                            start_byte_offset: 20,
                            end_byte_offset: 24,
                            line_index: 5,
                        },
                        label: Some(long_label),
                        created_at: None,
                    },
                ],
                &ImportLimits::default(),
            )
            .unwrap();
        assert_eq!(report.inserted, 2);
        // Control/bidi-only label falls back to `anchor.default_bookmark_label()`.
        assert_eq!(report.inserted_bookmarks[0].label, "Line 5");
        // Long label is truncated to `max_bookmark_label_chars` (80) with trailing ellipsis.
        assert_eq!(report.inserted_bookmarks[1].label.chars().count(), 80);
        assert!(report.inserted_bookmarks[1].label.ends_with('…'));
    }

    #[test]
    fn import_bookmarks_enforces_max_bookmarks_per_book_cap_while_classifying_existing() {
        let mut f = fixture();
        let limits = ImportLimits {
            max_bookmarks_per_book: 2,
            ..ImportLimits::default()
        };

        let entries = vec![
            ImportBookmarkEntry {
                anchor: AnchorLocation::Txt {
                    start_byte_offset: 0,
                    end_byte_offset: 2,
                    line_index: 0,
                },
                label: Some("One".to_owned()),
                created_at: None,
            },
            ImportBookmarkEntry {
                anchor: AnchorLocation::Txt {
                    start_byte_offset: 4,
                    end_byte_offset: 6,
                    line_index: 1,
                },
                label: Some("Two".to_owned()),
                created_at: None,
            },
            ImportBookmarkEntry {
                anchor: AnchorLocation::Txt {
                    start_byte_offset: 8,
                    end_byte_offset: 10,
                    line_index: 2,
                },
                label: Some("Three (over cap)".to_owned()),
                created_at: None,
            },
        ];

        let first =
            f.db.import_bookmarks(&f.document_id, &entries, &limits)
                .unwrap();
        assert_eq!(first.inserted, 2);
        assert_eq!(first.existing, 0);
        assert_eq!(first.skipped, 1);
        assert_eq!(
            first.skipped_entries,
            vec![SkippedBookmark {
                index: 2,
                reason: BookmarkSkipReason::BookmarkCapExceeded,
            }]
        );

        // Re-importing when already at the cap still classifies the existing two as `existing`
        // and only skips the third new entry as `BookmarkCapExceeded`.
        let second =
            f.db.import_bookmarks(&f.document_id, &entries, &limits)
                .unwrap();
        assert_eq!(second.inserted, 0);
        assert_eq!(second.existing, 2);
        assert_eq!(second.skipped, 1);
        assert_eq!(
            second.skipped_entries,
            vec![SkippedBookmark {
                index: 2,
                reason: BookmarkSkipReason::BookmarkCapExceeded,
            }]
        );
    }

    #[test]
    fn import_bookmarks_rejects_unknown_document() {
        let mut f = fixture();
        let err =
            f.db.import_bookmarks("nonexistent-doc", &[], &ImportLimits::default())
                .unwrap_err();
        assert!(matches!(
            err,
            CoreError::NotFound {
                entity: "document",
                ..
            }
        ));
    }

    #[test]
    fn independent_annotations_crud_and_shared_card_deletion_semantics() {
        let mut f = fixture();
        // 1. Create an independent highlight with a note (no card or MindMap node created).
        let standalone =
            f.db.create_annotation(&CreateAnnotationInput {
                document_id: f.document_id.clone(),
                notebook_id: f.notebook_id.clone(),
                anchor: txt_anchor(),
                excerpt_text: Some("some".to_owned()),
                excerpt_image_png: None,
                note: Some("  standalone note  ".to_owned()),
                color: "#fde047".to_owned(),
                style: AnnotationStyle::Highlight,
                location_label: None,
                expected_file_hash: None,
            })
            .unwrap();
        assert_eq!(standalone.note.as_deref(), Some("standalone note"));
        assert_eq!(standalone.color, "#fde047");
        assert_eq!(count(&f.db, "annotations"), 1);
        assert_eq!(count(&f.db, "note_cards"), 0);
        assert_eq!(count(&f.db, "mindmap_nodes"), 0);

        // 2. Edit note and color, then clear note with whitespace.
        let edited =
            f.db.update_annotation(
                &standalone.id,
                &AnnotationPatch {
                    note: Some("updated note".to_owned()),
                    color: Some("#86efac".to_owned()),
                    style: Some(AnnotationStyle::Underline),
                },
            )
            .unwrap();
        assert_eq!(edited.note.as_deref(), Some("updated note"));
        assert_eq!(edited.color, "#86efac");
        assert_eq!(edited.style, AnnotationStyle::Underline);

        let cleared =
            f.db.update_annotation(
                &standalone.id,
                &AnnotationPatch {
                    note: Some("   ".to_owned()),
                    color: None,
                    style: None,
                },
            )
            .unwrap();
        assert_eq!(cleared.note, None);
        assert_eq!(cleared.color, "#86efac");
        assert_eq!(cleared.style, AnnotationStyle::Underline);

        // 3. Create an excerpt linked to a card and MindMap node, then delete the annotation.
        // Shared card and node must remain intact, while `card.annotation_ids` drops the deleted id.
        let created_excerpt = f.db.create_excerpt(&excerpt(&f, None)).unwrap();
        let graph_before = f.db.load_notebook_graph(&f.notebook_id).unwrap();
        assert_eq!(graph_before.annotations.len(), 2);
        assert_eq!(graph_before.cards.len(), 1);
        assert_eq!(
            graph_before.cards[0].annotation_ids,
            vec![created_excerpt.annotation.id.clone()]
        );

        f.db.delete_annotation(&created_excerpt.annotation.id)
            .unwrap();
        let graph_after = f.db.load_notebook_graph(&f.notebook_id).unwrap();
        assert_eq!(graph_after.annotations, vec![cleared]);
        assert_eq!(graph_after.cards.len(), 1);
        assert_eq!(graph_after.cards[0].id, created_excerpt.card.id);
        assert!(graph_after.cards[0].annotation_ids.is_empty());
        assert_eq!(graph_after.nodes.len(), 1);
    }

    #[test]
    fn workspace_session_and_recent_document_timestamps_round_trip() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("session.sqlite");
        let first_file = dir.path().join("first.txt");
        let second_file = dir.path().join("second.txt");
        std::fs::write(&first_file, "first").unwrap();
        std::fs::write(&second_file, "second").unwrap();

        let (first_id, second_id) = {
            let db = Database::open(&db_path).unwrap();
            assert_eq!(
                db.get_workspace_session().unwrap(),
                WorkspaceSession::default()
            );

            let first = db.register_document(&first_file).unwrap();
            let second = db.register_document(&second_file).unwrap();
            assert!(first.last_opened_at.is_some());
            assert!(second.last_opened_at.is_some());

            // Saving deduplicates, drops unknown document ids, and normalizes active_document_id.
            let saved = db
                .save_workspace_session(&WorkspaceSession {
                    open_document_ids: vec![
                        first.id.clone(),
                        "missing-doc".to_owned(),
                        second.id.clone(),
                        first.id.clone(),
                    ],
                    active_document_id: Some("missing-doc".to_owned()),
                    immersive: true,
                    pane_layout: WorkspacePaneLayout::default(),
                })
                .unwrap();
            assert_eq!(
                saved,
                WorkspaceSession {
                    open_document_ids: vec![first.id.clone(), second.id.clone()],
                    active_document_id: Some(second.id.clone()),
                    immersive: true,
                    pane_layout: WorkspacePaneLayout::default(),
                }
            );

            let touched = db.touch_document_opened(&first.id).unwrap();
            assert!(touched.last_opened_at.is_some());
            (first.id, second.id)
        };

        let reopened = Database::open(&db_path).unwrap();
        assert_eq!(
            reopened.get_workspace_session().unwrap(),
            WorkspaceSession {
                open_document_ids: vec![first_id, second_id.clone()],
                active_document_id: Some(second_id),
                immersive: true,
                pane_layout: WorkspacePaneLayout::default(),
            }
        );
    }

    #[test]
    fn verify_and_relink_document_source_handles_missing_moved_and_changed_files() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = Database::open(&dir.path().join("recovery.sqlite")).unwrap();
        let original = dir.path().join("paper-v1.txt");
        std::fs::write(&original, "original version content").unwrap();

        let doc = db.register_document(&original).unwrap();
        db.update_document_cursor(&doc.id, &txt_anchor(), Some(0.5))
            .unwrap();
        let notebook = db.create_notebook("Notes").unwrap();
        let annotation = db
            .create_annotation(&CreateAnnotationInput {
                document_id: doc.id.clone(),
                notebook_id: notebook.id.clone(),
                anchor: txt_anchor(),
                excerpt_text: Some("original".to_owned()),
                excerpt_image_png: None,
                note: Some("preserved note".to_owned()),
                color: "#fde047".to_owned(),
                style: AnnotationStyle::default(),
                location_label: None,
                expected_file_hash: None,
            })
            .unwrap();

        // 1. Source is intact (`Ok`).
        let status = db.verify_document_source(&doc.id).unwrap();
        assert_eq!(status.state, DocumentSourceState::Ok);
        assert_eq!(
            status.current_file_hash.as_deref(),
            Some(doc.file_hash.as_str())
        );
        assert_eq!(status.file_size_bytes, Some(24));

        // 2. Source moved to a new path (`Missing` at original path, then relinked with identical content).
        let moved = dir.path().join("paper-moved.txt");
        std::fs::rename(&original, &moved).unwrap();
        let missing_status = db.verify_document_source(&doc.id).unwrap();
        assert_eq!(missing_status.state, DocumentSourceState::Missing);
        assert_eq!(missing_status.current_file_hash, None);

        let moved_relink = db.relink_document(&doc.id, &moved).unwrap();
        assert!(!moved_relink.content_changed);
        assert_eq!(moved_relink.document.file_hash, doc.file_hash);
        assert_eq!(moved_relink.document.title, "paper-moved");
        assert_eq!(moved_relink.document.last_cursor_anchor, Some(txt_anchor()));
        assert_eq!(moved_relink.document.last_progress, Some(0.5));

        // 3. In-place modification (`Changed`), then explicit relink to a revised edition.
        std::fs::write(&moved, "revised edition with different bytes").unwrap();
        let changed_status = db.verify_document_source(&doc.id).unwrap();
        assert_eq!(changed_status.state, DocumentSourceState::Changed);
        assert_ne!(
            changed_status.current_file_hash.as_deref(),
            Some(doc.file_hash.as_str())
        );

        let revised_relink = db.relink_document(&doc.id, &moved).unwrap();
        assert!(revised_relink.content_changed);
        assert_eq!(revised_relink.previous_file_hash, doc.file_hash);
        // Stale cursor anchor is cleared when content hash changes, while notes/annotations are preserved.
        assert_eq!(revised_relink.document.last_cursor_anchor, None);
        assert_eq!(revised_relink.document.last_progress, None);
        let graph = db.load_notebook_graph(&notebook.id).unwrap();
        assert_eq!(graph.annotations, vec![annotation]);

        // 4. Rejects format mismatch and duplicate document hash collision.
        let wrong_format = dir.path().join("other.pdf");
        std::fs::write(&wrong_format, "pdf bytes").unwrap();
        assert!(matches!(
            db.relink_document(&doc.id, &wrong_format),
            Err(CoreError::UnsupportedFormat(_))
        ));

        let other_txt = dir.path().join("other.txt");
        std::fs::write(&other_txt, "distinct other document").unwrap();
        let other_doc = db.register_document(&other_txt).unwrap();
        db.create_bookmark(&CreateBookmarkInput {
            document_id: other_doc.id.clone(),
            anchor: txt_anchor(),
            label: Some("Keep me".to_owned()),
            expected_file_hash: None,
        })
        .unwrap();
        assert!(matches!(
            db.relink_document(&doc.id, &other_txt),
            Err(CoreError::InvalidGraph(_))
        ));
    }

    fn excerpt_input(
        document_id: &str,
        notebook_id: &str,
        parent_node_id: Option<&str>,
    ) -> CreateExcerptInput {
        CreateExcerptInput {
            document_id: document_id.to_owned(),
            notebook_id: notebook_id.to_owned(),
            anchor: txt_anchor(),
            excerpt_text: Some("excerpt".to_owned()),
            excerpt_image_png: None,
            color: "#fde047".to_owned(),
            parent_node_id: parent_node_id.map(str::to_owned),
            pos_x: 10.0,
            pos_y: 20.0,
            location_label: None,
            expected_file_hash: None,
        }
    }

    #[test]
    fn delete_card_removes_graph_atomically_reroots_children_and_restores_on_undo() {
        let mut db = Database::open_in_memory().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("book.txt");
        std::fs::write(&file, "root middle leaf").unwrap();
        let doc = db.register_document(&file).unwrap();
        let notebook = db.create_notebook("Study").unwrap();

        let root = db
            .create_excerpt(&excerpt_input(&doc.id, &notebook.id, None))
            .unwrap();
        let middle = db
            .create_excerpt(&excerpt_input(&doc.id, &notebook.id, Some(&root.node.id)))
            .unwrap();
        let leaf = db
            .create_excerpt(&excerpt_input(&doc.id, &notebook.id, Some(&middle.node.id)))
            .unwrap();

        // Give `middle` custom notes, tags, layout, and an extra cross-link edge.
        let updated_middle = db
            .update_card(
                &middle.card.id,
                &CardPatch {
                    title: Some("Edited middle".to_owned()),
                    markdown_notes: Some("Important synthesis note".to_owned()),
                    tags: Some(vec!["key".to_owned(), "synthesis".to_owned()]),
                },
            )
            .unwrap();
        db.update_node_layout(
            &middle.node.id,
            &NodeLayoutPatch {
                pos_x: 123.5,
                pos_y: 456.25,
                is_collapsed: true,
            },
        )
        .unwrap();
        let cross_edge = db
            .create_edge(
                &notebook.id,
                &leaf.node.id,
                &middle.node.id,
                Some("supports"),
            )
            .unwrap();

        // Delete middle: removes middle card, middle node, and all 3 edges touching middle;
        // re-roots leaf (does not delete leaf); keeps middle's highlight in annotations.
        let deleted = db.delete_card(&middle.card.id).unwrap();
        assert_eq!(deleted.card_id, middle.card.id);
        assert_eq!(deleted.node_ids, vec![middle.node.id.clone()]);
        assert_eq!(deleted.rerooted_child_node_ids, vec![leaf.node.id.clone()]);
        assert_eq!(deleted.edge_ids.len(), 3);

        let graph = db.load_notebook_graph(&notebook.id).unwrap();
        assert_eq!(graph.annotations.len(), 3);
        assert!(
            graph
                .annotations
                .iter()
                .any(|a| a.id == middle.annotation.id)
        );
        assert_eq!(graph.cards.len(), 2);
        assert!(graph.cards.iter().all(|c| c.id != middle.card.id));
        assert_eq!(graph.nodes.len(), 2);
        let leaf_node = graph.nodes.iter().find(|n| n.id == leaf.node.id).unwrap();
        assert_eq!(leaf_node.parent_node_id, None);
        assert!(graph.edges.is_empty());

        // Deleting a nonexistent card returns a stable `not_found` error.
        let err = db.delete_card(&middle.card.id).unwrap_err();
        assert_eq!(err.code(), "not_found");

        // Undo brings back the card (with notes & tags), node (position, parent, collapsed),
        // edges (parent, child, cross-link), and re-attaches leaf's parent_node_id.
        let restored = db.restore_card(&middle.card.id).unwrap();
        assert_eq!(restored.card, updated_middle);
        assert_eq!(restored.nodes.len(), 1);
        assert_eq!(restored.nodes[0].id, middle.node.id);
        assert_eq!(restored.nodes[0].parent_node_id, Some(root.node.id.clone()));
        assert_eq!(restored.nodes[0].pos_x, 123.5);
        assert_eq!(restored.nodes[0].pos_y, 456.25);
        assert!(restored.nodes[0].is_collapsed);
        assert_eq!(restored.edges.len(), 3);
        assert!(
            restored
                .edges
                .iter()
                .any(|e| e.id == cross_edge.id && e.label.as_deref() == Some("supports"))
        );
        assert_eq!(restored.reparented_children.len(), 1);
        assert_eq!(restored.reparented_children[0].id, leaf.node.id);
        assert_eq!(
            restored.reparented_children[0].parent_node_id,
            Some(middle.node.id.clone())
        );

        let after_restore = db.load_notebook_graph(&notebook.id).unwrap();
        assert_eq!(after_restore.cards.len(), 3);
        assert_eq!(after_restore.nodes.len(), 3);
        assert_eq!(after_restore.edges.len(), 3);

        // Restoring again returns `not_found`.
        let err = db.restore_card(&middle.card.id).unwrap_err();
        assert_eq!(err.code(), "not_found");
    }

    #[test]
    fn delete_card_handles_source_removed_cards_and_purges_snapshots_on_relaunch() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("cards.sqlite3");
        let file = dir.path().join("book.txt");
        std::fs::write(&file, "orphaned source").unwrap();

        let (notebook_id, card_id) = {
            let mut db = Database::open(&db_path).unwrap();
            let doc = db.register_document(&file).unwrap();
            let notebook = db.create_notebook("Study").unwrap();
            let created = db
                .create_excerpt(&excerpt_input(&doc.id, &notebook.id, None))
                .unwrap();

            // Delete the highlight so the card becomes "Source removed".
            db.delete_annotation(&created.annotation.id).unwrap();
            let graph = db.load_notebook_graph(&notebook.id).unwrap();
            assert!(graph.cards[0].annotation_ids.is_empty());

            // Deleting the "Source removed" card succeeds.
            db.delete_card(&created.card.id).unwrap();
            let graph = db.load_notebook_graph(&notebook.id).unwrap();
            assert!(graph.cards.is_empty());
            assert!(graph.nodes.is_empty());

            // Undo within the same session restores the card, and then undoing the highlight
            // re-links it.
            let restored = db.restore_card(&created.card.id).unwrap();
            assert!(restored.card.annotation_ids.is_empty());
            let restored_ann = db.restore_annotation(&created.annotation.id).unwrap();
            assert_eq!(
                restored_ann.cards[0].annotation_ids,
                vec![created.annotation.id.clone()]
            );

            // Delete the card again and close the database without undoing.
            db.delete_card(&created.card.id).unwrap();
            (notebook.id, created.card.id)
        };

        // Reopening purges ephemeral card undo snapshots.
        let mut reopened = Database::open(&db_path).unwrap();
        let graph = reopened.load_notebook_graph(&notebook_id).unwrap();
        assert!(graph.cards.is_empty());
        assert_eq!(
            reopened.restore_card(&card_id).unwrap_err().code(),
            "not_found"
        );
    }

    #[test]
    fn workspace_session_persists_and_sanitizes_pane_layout() {
        let db = Database::open_in_memory().unwrap();
        let default_session = db.get_workspace_session().unwrap();
        assert_eq!(default_session.pane_layout, WorkspacePaneLayout::default());

        let saved = db
            .save_workspace_session(&WorkspaceSession {
                open_document_ids: vec![],
                active_document_id: None,
                immersive: false,
                pane_layout: WorkspacePaneLayout {
                    mind_map_open: true,
                    inspector_open: true,
                    mind_map_size: Some(42.5),
                    inspector_size: Some(24.0),
                },
            })
            .unwrap();
        assert!(saved.pane_layout.mind_map_open);
        assert!(saved.pane_layout.inspector_open);
        assert_eq!(saved.pane_layout.mind_map_size, Some(42.5));
        assert_eq!(saved.pane_layout.inspector_size, Some(24.0));
        assert_eq!(db.get_workspace_session().unwrap(), saved);

        // Out-of-range widths are dropped rather than collapsing the reader.
        let sanitized = db
            .save_workspace_session(&WorkspaceSession {
                open_document_ids: vec![],
                active_document_id: None,
                immersive: true,
                pane_layout: WorkspacePaneLayout {
                    mind_map_open: true,
                    inspector_open: false,
                    mind_map_size: Some(10.0),
                    inspector_size: Some(95.0),
                },
            })
            .unwrap();
        assert_eq!(sanitized.pane_layout.mind_map_size, None);
        assert_eq!(sanitized.pane_layout.inspector_size, None);
        assert!(sanitized.immersive);
    }

    #[test]
    fn staged_hash_commits_recheck_format_and_hash_collisions_under_transaction() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = Database::open(&dir.path().join("staged.sqlite3")).unwrap();

        let unsupported = dir.path().join("archive.zip");
        std::fs::write(&unsupported, "zip").unwrap();
        assert!(matches!(
            db.register_document_with_hash(&unsupported, "deadbeef"),
            Err(CoreError::UnsupportedFormat(_))
        ));

        let first_path = dir.path().join("first.txt");
        let second_path = dir.path().join("second.txt");
        let replacement_path = dir.path().join("replacement.txt");
        let wrong_format_path = dir.path().join("other.pdf");
        std::fs::write(&first_path, "first content").unwrap();
        std::fs::write(&second_path, "second content").unwrap();
        std::fs::write(&replacement_path, "replacement content").unwrap();
        std::fs::write(&wrong_format_path, "pdf bytes").unwrap();

        let first_hash = hash_document_for_registration(&first_path).unwrap();
        let first = db
            .register_document_with_hash(&first_path, &first_hash)
            .unwrap();
        assert_eq!(first.file_hash, first_hash);

        // Compute hash + fingerprint for `replacement_path` outside the DB, then simulate another
        // registration winning the race with the same content (and its own record) before commit.
        let replacement_hashed =
            hash_document_for_relink_with_fingerprint(first.format, &replacement_path).unwrap();
        let raced = db
            .register_document_with_hash(&replacement_path, &replacement_hashed.hash)
            .unwrap();
        db.create_bookmark(&CreateBookmarkInput {
            document_id: raced.id.clone(),
            anchor: txt_anchor(),
            label: Some("Protected".to_owned()),
            expected_file_hash: None,
        })
        .unwrap();

        assert!(matches!(
            db.relink_document_with_hashed_file(
                &first.id,
                &replacement_path,
                &replacement_hashed,
                None,
                true,
            ),
            Err(CoreError::InvalidGraph(_))
        ));
        assert!(matches!(
            db.relink_document_with_hashed_file(
                &first.id,
                &wrong_format_path,
                &replacement_hashed,
                None,
                true,
            ),
            Err(CoreError::UnsupportedFormat(_))
        ));
        // Original record remains untouched after failed relink commits.
        assert_eq!(db.get_document(&first.id).unwrap().file_hash, first_hash);

        // Freshly written file with `content_reverified = false` requests an off-lock
        // content verification without writing, then commits cleanly once reverified.
        let second_hashed =
            hash_document_for_relink_with_fingerprint(first.format, &second_path).unwrap();
        let first_attempt = db
            .relink_document_with_hashed_file(&first.id, &second_path, &second_hashed, None, false)
            .unwrap();
        let relinked = match first_attempt {
            RelinkCommitOutcome::Completed(result) => *result,
            RelinkCommitOutcome::NeedsOffLockContentVerification => {
                assert_eq!(db.get_document(&first.id).unwrap().file_hash, first_hash);
                let reverified =
                    hash_document_for_relink_with_fingerprint(first.format, &second_path).unwrap();
                assert_eq!(reverified, second_hashed);
                match db
                    .relink_document_with_hashed_file(
                        &first.id,
                        &second_path,
                        &second_hashed,
                        None,
                        true,
                    )
                    .unwrap()
                {
                    RelinkCommitOutcome::Completed(result) => *result,
                    other => panic!("expected Completed after off-lock reverify, got {other:?}"),
                }
            }
            other => panic!("unexpected relink outcome: {other:?}"),
        };
        assert!(relinked.content_changed);
        assert_eq!(relinked.document.file_hash, second_hashed.hash);
        assert_eq!(relinked.document.title, "second");

        // Lock-free file verification matches the committed record.
        let verified = verify_document_file(&relinked.document).unwrap();
        assert_eq!(verified.state, DocumentSourceState::Ok);
        assert_eq!(
            verified.current_file_hash.as_deref(),
            Some(second_hashed.hash.as_str())
        );
    }

    #[test]
    fn registration_rejects_directories_with_is_directory_code() {
        use crate::domain::{DroppedDocumentError, DroppedDocumentsPayload};

        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("dirs.sqlite3")).unwrap();

        let plain_folder = dir.path().join("CourseNotes");
        let pdf_named_folder = dir.path().join("LooksLikeBook.pdf");
        std::fs::create_dir(&plain_folder).unwrap();
        std::fs::create_dir(&pdf_named_folder).unwrap();

        let plain_err = hash_document_for_registration(&plain_folder).unwrap_err();
        assert!(matches!(plain_err, CoreError::IsDirectory(_)));
        assert_eq!(plain_err.code(), "is_directory");

        let pdf_err = db.register_document(&pdf_named_folder).unwrap_err();
        assert!(matches!(pdf_err, CoreError::IsDirectory(_)));
        assert_eq!(pdf_err.code(), "is_directory");

        let payload = DroppedDocumentsPayload {
            documents: Vec::new(),
            errors: vec![DroppedDocumentError {
                file_name: "CourseNotes".to_owned(),
                code: "is_directory".to_owned(),
                message: plain_err.to_string(),
            }],
            batch_seq: Some(7),
            detached_document_ids: Vec::new(),
        };
        let encoded = serde_json::to_value(&payload).unwrap();
        assert_eq!(encoded["errors"][0]["fileName"], "CourseNotes");
        assert_eq!(encoded["errors"][0]["code"], "is_directory");
        assert_eq!(encoded["batchSeq"], 7);
        let decoded: DroppedDocumentsPayload = serde_json::from_value(encoded).unwrap();
        assert_eq!(decoded, payload);
    }

    #[test]
    fn import_document_creates_with_sanitized_title_null_last_opened_and_preserves_md_r2_01() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("synapse.sqlite3");
        let mut db = Database::open(&db_path).unwrap();
        let lib = db.managed_library().unwrap().clone();

        let bytes = b"# Research Notes\nHello world\n";
        let hash = hash_file(&{
            let tmp = dir.path().join("seed.md");
            std::fs::write(&tmp, bytes).unwrap();
            tmp
        })
        .unwrap();

        let mut staged = lib
            .begin_stage(DocumentFormat::Txt, "md", &hash, bytes.len() as u64)
            .unwrap();
        staged.write_chunk(bytes).unwrap();
        let managed_path = staged.finish().unwrap();
        assert!(managed_path.ends_with(format!("{hash}.md")));

        let result = db
            .import_document(
                &managed_path,
                &hash,
                " \u{202E}Research Notes\u{0007} ",
                DocumentFormat::Txt,
            )
            .unwrap();
        let ImportDocumentResult::Created(doc) = result else {
            panic!("expected Created, got {result:?}");
        };
        assert_eq!(doc.title, "Research Notes");
        assert_ne!(doc.title, hash);
        assert_eq!(doc.format, DocumentFormat::Txt);
        assert_eq!(doc.file_path, managed_path.to_string_lossy());
        assert_eq!(doc.last_opened_at, None);
    }

    #[test]
    fn import_document_leaves_healthy_record_untouched_t21() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = Database::open(&dir.path().join("synapse.sqlite3")).unwrap();

        let original_path = dir.path().join("original.txt");
        std::fs::write(&original_path, "healthy local content").unwrap();
        let original = db.register_document(&original_path).unwrap();
        assert!(original.last_opened_at.is_some());

        let cursor = AnchorLocation::Txt {
            start_byte_offset: 0,
            end_byte_offset: 7,
            line_index: 0,
        };
        db.update_document_cursor(&original.id, &cursor, Some(0.4))
            .unwrap();

        let managed_copy = dir
            .path()
            .join("library")
            .join(format!("{}.txt", original.file_hash));
        std::fs::create_dir_all(managed_copy.parent().unwrap()).unwrap();
        std::fs::write(&managed_copy, "healthy local content").unwrap();

        let result = db
            .import_document(
                &managed_copy,
                &original.file_hash,
                "Peer Title Should Not Overwrite",
                DocumentFormat::Txt,
            )
            .unwrap();
        let ImportDocumentResult::AlreadyPresent(returned) = result else {
            panic!("expected AlreadyPresent, got {result:?}");
        };
        assert_eq!(returned.id, original.id);
        assert_eq!(returned.file_path, original.file_path);
        assert_eq!(returned.title, original.title);
        assert_eq!(returned.last_opened_at, original.last_opened_at);
        assert_eq!(returned.last_cursor_anchor, Some(cursor));
        assert_eq!(returned.last_progress, Some(0.4));
    }

    #[test]
    fn import_document_repairs_missing_file_without_dropping_study_records_t23() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = Database::open(&dir.path().join("synapse.sqlite3")).unwrap();

        let original_path = dir.path().join("missing-soon.md");
        std::fs::write(&original_path, "# My Book\nChapter 1\n").unwrap();
        let original = db.register_document(&original_path).unwrap();
        let notebook = db.create_notebook("Notes").unwrap();

        let cursor = AnchorLocation::Txt {
            start_byte_offset: 0,
            end_byte_offset: 9,
            line_index: 0,
        };
        db.update_document_cursor(&original.id, &cursor, Some(0.25))
            .unwrap();
        let bookmark = db
            .create_bookmark(&CreateBookmarkInput {
                document_id: original.id.clone(),
                anchor: cursor.clone(),
                label: Some("Start".to_owned()),
                expected_file_hash: None,
            })
            .unwrap();
        let excerpt = db
            .create_excerpt(&CreateExcerptInput {
                document_id: original.id.clone(),
                notebook_id: notebook.id.clone(),
                anchor: cursor.clone(),
                excerpt_text: Some("My Book".to_owned()),
                excerpt_image_png: None,
                color: "#fde68a".to_owned(),
                parent_node_id: None,
                pos_x: 10.0,
                pos_y: 20.0,
                location_label: None,
                expected_file_hash: None,
            })
            .unwrap();

        // Remove the original file so the local record is now Missing.
        std::fs::remove_file(&original_path).unwrap();

        let replacement_path = dir
            .path()
            .join("library")
            .join(format!("{}.md", original.file_hash));
        std::fs::create_dir_all(replacement_path.parent().unwrap()).unwrap();
        std::fs::write(&replacement_path, "# My Book\nChapter 1\n").unwrap();

        let result = db
            .import_document(
                &replacement_path,
                &original.file_hash,
                "Different Peer Title",
                DocumentFormat::Txt,
            )
            .unwrap();
        let ImportDocumentResult::Repaired(repaired) = result else {
            panic!("expected Repaired, got {result:?}");
        };

        assert_eq!(repaired.id, original.id);
        assert_eq!(repaired.file_path, replacement_path.to_string_lossy());
        assert_eq!(repaired.title, original.title);
        assert_eq!(repaired.format, original.format);
        assert_eq!(repaired.last_opened_at, original.last_opened_at);
        assert_eq!(repaired.last_cursor_anchor, Some(cursor));
        assert_eq!(repaired.last_progress, Some(0.25));

        // Bookmarks, annotations, and cards stay attached.
        let bookmarks = db.list_bookmarks().unwrap();
        assert_eq!(bookmarks.len(), 1);
        assert_eq!(bookmarks[0].id, bookmark.id);
        let graph = db.load_notebook_graph(&notebook.id).unwrap();
        assert_eq!(graph.annotations.len(), 1);
        assert_eq!(graph.annotations[0].id, excerpt.annotation.id);
        assert_eq!(graph.cards.len(), 1);
        assert_eq!(graph.cards[0].id, excerpt.card.id);
    }

    #[test]
    fn import_document_resolves_file_hash_unique_races_cleanly_t26() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("race.sqlite3");
        let mut db = Database::open(&db_path).unwrap();

        let file_path = dir.path().join("shared.txt");
        std::fs::write(&file_path, "race content").unwrap();
        let hash = hash_file(&file_path).unwrap();

        let first = db
            .import_document(&file_path, &hash, "Shared Book", DocumentFormat::Txt)
            .unwrap();
        let ImportDocumentResult::Created(first_doc) = first else {
            panic!("expected Created");
        };

        // Deterministic simulation of a concurrent writer winning between SELECT and INSERT.
        let race_result =
            insert_imported_document_row(&db.conn, &file_path, &hash, "Raced", DocumentFormat::Txt)
                .unwrap();
        let ImportDocumentResult::AlreadyPresent(raced_doc) = race_result else {
            panic!("expected AlreadyPresent on UNIQUE race, got {race_result:?}");
        };
        assert_eq!(raced_doc.id, first_doc.id);

        // Multi-threaded race against the same on-disk SQLite database.
        let file2 = dir.path().join("concurrent.txt");
        std::fs::write(&file2, "concurrent content").unwrap();
        let hash2 = hash_file(&file2).unwrap();

        let barrier = std::sync::Arc::new(std::sync::Barrier::new(2));
        let mut handles = Vec::new();
        for idx in 0..2 {
            let db_path = db_path.clone();
            let file2 = file2.clone();
            let hash2 = hash2.clone();
            let barrier = std::sync::Arc::clone(&barrier);
            handles.push(std::thread::spawn(move || {
                let mut thread_db = Database::open(&db_path).unwrap();
                barrier.wait();
                thread_db
                    .import_document(&file2, &hash2, &format!("Book {idx}"), DocumentFormat::Txt)
                    .unwrap()
            }));
        }
        let outcomes: Vec<ImportDocumentResult> = handles
            .into_iter()
            .map(|handle| handle.join().unwrap())
            .collect();
        let created_count = outcomes
            .iter()
            .filter(|res| matches!(res, ImportDocumentResult::Created(_)))
            .count();
        let already_count = outcomes
            .iter()
            .filter(|res| matches!(res, ImportDocumentResult::AlreadyPresent(_)))
            .count();
        assert_eq!(created_count, 1);
        assert_eq!(already_count, 1);
        assert_eq!(outcomes[0].document().id, outcomes[1].document().id);
    }

    #[test]
    fn export_reads_omit_file_path_and_last_opened_at_t14() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = Database::open(&dir.path().join("export.sqlite3")).unwrap();

        let secret_path = dir.path().join("private-notes.md");
        std::fs::write(&secret_path, "# Secret\nLine 2\n").unwrap();
        let doc = db.register_document(&secret_path).unwrap();
        assert!(doc.last_opened_at.is_some());

        let cursor = AnchorLocation::Txt {
            start_byte_offset: 0,
            end_byte_offset: 8,
            line_index: 0,
        };
        db.update_document_cursor(&doc.id, &cursor, Some(0.5))
            .unwrap();
        db.create_bookmark(&CreateBookmarkInput {
            document_id: doc.id.clone(),
            anchor: cursor.clone(),
            label: Some("Intro".to_owned()),
            expected_file_hash: None,
        })
        .unwrap();

        let catalog = db.export_catalog_books().unwrap();
        assert_eq!(catalog.len(), 1);
        assert_eq!(catalog[0].document_id, doc.id);
        assert_eq!(catalog[0].file_hash, doc.file_hash);
        assert_eq!(catalog[0].format, DocumentFormat::Txt);
        assert_eq!(catalog[0].extension, "md");
        assert!(catalog[0].has_position);
        assert_eq!(catalog[0].bookmark_count, 1);

        let position = db.export_document_position(&doc.id).unwrap().unwrap();
        assert_eq!(position.anchor, cursor);
        assert_eq!(position.progress, Some(0.5));

        let bookmarks = db.export_document_bookmarks(&doc.id).unwrap();
        assert_eq!(bookmarks.len(), 1);
        assert_eq!(bookmarks[0].label, "Intro");
        assert_eq!(bookmarks[0].anchor, cursor);

        // Verify serialized export payloads never leak local paths or last_opened_at.
        let catalog_json = serde_json::to_string(&catalog).unwrap();
        let position_json = serde_json::to_string(&position).unwrap();
        let bookmarks_json = serde_json::to_string(&bookmarks).unwrap();
        for payload in [&catalog_json, &position_json, &bookmarks_json] {
            assert!(!payload.contains("filePath"));
            assert!(!payload.contains("file_path"));
            assert!(!payload.contains("lastOpenedAt"));
            assert!(!payload.contains("last_opened_at"));
            assert!(!payload.contains("private-notes.md"));
        }

        assert!(matches!(
            db.export_document_position("missing-id"),
            Err(CoreError::NotFound { .. })
        ));
        assert!(matches!(
            db.export_document_bookmarks("missing-id"),
            Err(CoreError::NotFound { .. })
        ));
    }

    #[test]
    fn sole_connection_reconciliation_protects_concurrent_instance_r3_01_r3_08() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("synapse.sqlite3");

        let mut first = Database::open(&db_path).unwrap();
        assert!(first.is_sole_connection());
        let lib = first.managed_library().unwrap().clone();

        // Simulate an active transfer (.part) and a freshly published file not yet committed,
        // plus a committed `.md` file and an unreferenced `.txt` file sharing the same hash.
        let bytes = b"# Sole connection test";
        let hash = hash_file(&{
            let seed = dir.path().join("seed.md");
            std::fs::write(&seed, bytes).unwrap();
            seed
        })
        .unwrap();

        let mut staged_md = lib
            .begin_stage(DocumentFormat::Txt, "md", &hash, bytes.len() as u64)
            .unwrap();
        staged_md.write_chunk(bytes).unwrap();
        let kept_md = staged_md.finish().unwrap();
        first
            .import_document(&kept_md, &hash, "Kept Markdown", DocumentFormat::Txt)
            .unwrap();

        let unreferenced_txt = lib.library_dir().join(format!("{hash}.txt"));
        std::fs::write(&unreferenced_txt, bytes).unwrap();

        std::fs::create_dir_all(lib.staging_dir()).unwrap();
        let in_flight_part = lib.staging_dir().join("in-flight.part");
        std::fs::write(&in_flight_part, b"partial").unwrap();

        // Opening a second connection while `first` is alive must NOT reconcile.
        {
            let second = Database::open(&db_path).unwrap();
            assert!(!second.is_sole_connection());
            assert!(in_flight_part.exists());
            assert!(unreferenced_txt.exists());
            assert!(kept_md.exists());
        }

        // Once all connections close, the next sole-connection open reconciles cleanly.
        drop(first);
        let reopened = Database::open(&db_path).unwrap();
        assert!(reopened.is_sole_connection());
        assert!(!in_flight_part.exists());
        assert!(!unreferenced_txt.exists());
        assert!(kept_md.exists());
    }

    #[cfg(unix)]
    #[test]
    fn database_open_does_not_traverse_symlinked_sync_staging_directory_t19() {
        let app_data = tempfile::tempdir().unwrap();
        let external = tempfile::tempdir().unwrap();
        let external_file = external.path().join("do-not-delete.txt");
        std::fs::write(&external_file, b"precious user file").unwrap();

        std::os::unix::fs::symlink(external.path(), app_data.path().join("sync-staging")).unwrap();

        let db = Database::open(&app_data.path().join("synapse.sqlite3")).unwrap();
        assert!(db.is_sole_connection());
        assert!(external_file.exists());
        assert_eq!(
            std::fs::read(&external_file).unwrap(),
            b"precious user file"
        );
    }

    #[cfg(unix)]
    #[test]
    fn database_open_does_not_traverse_symlinked_library_directory_t19() {
        let app_data = tempfile::tempdir().unwrap();
        let external = tempfile::tempdir().unwrap();
        let external_file = external.path().join("do-not-delete.pdf");
        std::fs::write(&external_file, b"%PDF-1.7 precious").unwrap();

        std::os::unix::fs::symlink(external.path(), app_data.path().join("library")).unwrap();

        let db = Database::open(&app_data.path().join("synapse.sqlite3")).unwrap();
        assert!(db.is_sole_connection());
        assert!(external_file.exists());
        assert_eq!(std::fs::read(&external_file).unwrap(), b"%PDF-1.7 precious");
    }

    #[test]
    fn hide_document_from_recent_persists_preserves_study_records_and_clears_on_reopen() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("recent-hide.sqlite3");
        let file = dir.path().join("study.txt");
        std::fs::write(&file, "hello study world").unwrap();

        let (doc_id, annotation_id, bookmark_id, card_id, notebook_id) = {
            let mut db = Database::open(&db_path).unwrap();
            let doc = db.register_document(&file).unwrap();
            assert_eq!(doc.hidden_from_recent_at, None);

            db.update_document_cursor(&doc.id, &txt_anchor(), Some(0.4))
                .unwrap();
            let notebook = db.create_notebook("Study").unwrap();
            let created = db
                .create_excerpt(&CreateExcerptInput {
                    document_id: doc.id.clone(),
                    notebook_id: notebook.id.clone(),
                    anchor: txt_anchor(),
                    excerpt_text: Some("hello".to_owned()),
                    excerpt_image_png: None,
                    color: "#fde047".to_owned(),
                    parent_node_id: None,
                    pos_x: 10.0,
                    pos_y: 20.0,
                    location_label: None,
                    expected_file_hash: None,
                })
                .unwrap();
            let bookmark = db
                .create_bookmark(&CreateBookmarkInput {
                    document_id: doc.id.clone(),
                    anchor: txt_anchor(),
                    label: Some("Start".to_owned()),
                    expected_file_hash: None,
                })
                .unwrap();

            let hidden = db.hide_document_from_recent(&doc.id).unwrap();
            assert!(hidden.hidden_from_recent_at.is_some());

            // list_documents keeps the row and all study records stay untouched.
            let docs = db.list_documents().unwrap();
            assert_eq!(docs.len(), 1);
            assert_eq!(docs[0].hidden_from_recent_at, hidden.hidden_from_recent_at);
            assert_eq!(docs[0].last_cursor_anchor, Some(txt_anchor()));
            assert_eq!(docs[0].last_progress, Some(0.4));

            let graph = db.load_notebook_graph(&notebook.id).unwrap();
            assert_eq!(graph.annotations.len(), 1);
            assert_eq!(graph.annotations[0].id, created.annotation.id);
            assert_eq!(graph.cards.len(), 1);
            assert_eq!(graph.cards[0].id, created.card.id);
            let bookmarks = db.list_bookmarks().unwrap();
            assert_eq!(bookmarks.len(), 1);
            assert_eq!(bookmarks[0].id, bookmark.id);

            (
                doc.id,
                created.annotation.id,
                bookmark.id,
                created.card.id,
                notebook.id,
            )
        };

        // Flag persists across database reopen and study records remain intact.
        let mut reopened = Database::open(&db_path).unwrap();
        let docs = reopened.list_documents().unwrap();
        assert_eq!(docs.len(), 1);
        assert!(docs[0].hidden_from_recent_at.is_some());
        let graph = reopened.load_notebook_graph(&notebook_id).unwrap();
        assert_eq!(graph.annotations.len(), 1);
        assert_eq!(graph.annotations[0].id, annotation_id);
        assert_eq!(graph.cards.len(), 1);
        assert_eq!(graph.cards[0].id, card_id);
        let bookmarks = reopened.list_bookmarks().unwrap();
        assert_eq!(bookmarks.len(), 1);
        assert_eq!(bookmarks[0].id, bookmark_id);

        // touch_document_opened clears the flag.
        let touched = reopened.touch_document_opened(&doc_id).unwrap();
        assert_eq!(touched.hidden_from_recent_at, None);

        // Hiding again, then re-registering the same file clears the flag.
        let hidden_again = reopened.hide_document_from_recent(&doc_id).unwrap();
        assert!(hidden_again.hidden_from_recent_at.is_some());
        let registered_again = reopened.register_document(&file).unwrap();
        assert_eq!(registered_again.id, doc_id);
        assert_eq!(registered_again.hidden_from_recent_at, None);

        // Hiding again, then relinking clears the flag.
        let hidden_before_relink = reopened.hide_document_from_recent(&doc_id).unwrap();
        assert!(hidden_before_relink.hidden_from_recent_at.is_some());
        let moved = dir.path().join("study-moved.txt");
        std::fs::rename(&file, &moved).unwrap();
        let relinked = reopened.relink_document(&doc_id, &moved).unwrap();
        assert_eq!(relinked.document.hidden_from_recent_at, None);

        // Unknown document id returns NotFound.
        assert!(matches!(
            reopened.hide_document_from_recent("missing-document"),
            Err(CoreError::NotFound {
                entity: "document",
                ..
            })
        ));
    }

    #[test]
    fn lan_import_paths_and_restore_clear_hidden_from_recent_225() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = Database::open(&dir.path().join("lan-unhide.sqlite3")).unwrap();
        let lib = db.managed_library().unwrap().clone();

        let content = b"managed book content for issue 225";
        let external_source = dir.path().join("src.txt");
        std::fs::write(&external_source, content).unwrap();
        let file_hash = hash_file(&external_source).unwrap();
        let managed_path = lib
            .target_path(DocumentFormat::Txt, &file_hash, "txt")
            .unwrap();
        std::fs::create_dir_all(managed_path.parent().unwrap()).unwrap();
        std::fs::write(&managed_path, content).unwrap();

        let ImportDocumentResult::Created(doc) = db
            .import_document(
                &managed_path,
                &file_hash,
                "Synced Book",
                DocumentFormat::Txt,
            )
            .unwrap()
        else {
            panic!("expected Created");
        };
        assert!(doc.is_managed_copy);
        assert_eq!(doc.hidden_from_recent_at, None);

        // External documents are never marked as managed copies.
        let other_ext = dir.path().join("external.txt");
        std::fs::write(&other_ext, "external book").unwrap();
        let ext_doc = db.register_document(&other_ext).unwrap();
        assert!(!ext_doc.is_managed_copy);

        // 1. restore_document_to_recent clears hidden_from_recent_at without setting last_opened_at.
        let hidden = db.hide_document_from_recent(&doc.id).unwrap();
        assert!(hidden.hidden_from_recent_at.is_some());
        let restored = db.restore_document_to_recent(&doc.id).unwrap();
        assert_eq!(restored.hidden_from_recent_at, None);
        assert_eq!(restored.last_opened_at, None);
        assert!(restored.is_managed_copy);

        // 2. restore_document_to_recent_for_target verifies hash and path before unhiding.
        db.hide_document_from_recent(&doc.id).unwrap();
        assert!(matches!(
            db.restore_document_to_recent_for_target(&doc.id, "wrong-hash", &doc.file_path),
            Err(CoreError::LanHashMismatch(_))
        ));
        assert!(
            db.get_document(&doc.id)
                .unwrap()
                .hidden_from_recent_at
                .is_some()
        );
        let (restored_target, was_hidden) = db
            .restore_document_to_recent_for_target(&doc.id, &file_hash, &doc.file_path)
            .unwrap();
        assert!(was_hidden);
        assert_eq!(restored_target.hidden_from_recent_at, None);

        // 3. import_document (AlreadyPresent) clears hidden_from_recent_at on a hidden book.
        db.hide_document_from_recent(&doc.id).unwrap();
        let ImportDocumentResult::AlreadyPresent(reimported) = db
            .import_document(
                &managed_path,
                &file_hash,
                "Synced Book",
                DocumentFormat::Txt,
            )
            .unwrap()
        else {
            panic!("expected AlreadyPresent");
        };
        assert_eq!(reimported.hidden_from_recent_at, None);
        assert!(reimported.is_managed_copy);

        // 4. import_document (Repaired) clears hidden_from_recent_at when restoring a missing file.
        db.hide_document_from_recent(&doc.id).unwrap();
        std::fs::remove_file(&managed_path).unwrap();
        std::fs::write(&managed_path, content).unwrap();
        // Temporarily remove managed_path, import from replacement path so Repaired runs.
        std::fs::remove_file(&managed_path).unwrap();
        let replacement = lib.library_dir().join(format!("{file_hash}.txt"));
        // Verify Repaired path when file was missing before write:
        let missing_before = db.hide_document_from_recent(&doc.id).unwrap();
        assert!(missing_before.hidden_from_recent_at.is_some());
        let alt_path = dir.path().join("repaired.txt");
        std::fs::write(&alt_path, content).unwrap();
        let ImportDocumentResult::Repaired(repaired) = db
            .import_document(&alt_path, &file_hash, "Synced Book", DocumentFormat::Txt)
            .unwrap()
        else {
            panic!("expected Repaired");
        };
        assert_eq!(repaired.hidden_from_recent_at, None);
        // Move back to managed_path for the remaining checks.
        std::fs::remove_file(&alt_path).unwrap();
        std::fs::write(&replacement, content).unwrap();
        let ImportDocumentResult::Repaired(back_managed) = db
            .import_document(&replacement, &file_hash, "Synced Book", DocumentFormat::Txt)
            .unwrap()
        else {
            panic!("expected Repaired back to managed library");
        };
        assert!(back_managed.is_managed_copy);

        // 5. replace_cursor_if clears hidden_from_recent_at.
        db.hide_document_from_recent(&doc.id).unwrap();
        let expected_cursor = CursorSnapshot::default();
        let next_cursor = CursorSnapshot {
            anchor: Some(txt_anchor()),
            progress: Some(0.5),
        };
        let cas = db
            .replace_cursor_if(&doc.id, &expected_cursor, &next_cursor)
            .unwrap();
        assert_eq!(cas, ReplaceCursorResult::Replaced);
        assert_eq!(
            db.get_document(&doc.id).unwrap().hidden_from_recent_at,
            None
        );

        // 6. import_bookmarks clears hidden_from_recent_at.
        db.hide_document_from_recent(&doc.id).unwrap();
        let bm_report = db
            .import_bookmarks(
                &doc.id,
                &[ImportBookmarkEntry {
                    anchor: txt_anchor(),
                    label: Some("Synced mark".to_owned()),
                    created_at: None,
                }],
                &ImportLimits::default(),
            )
            .unwrap();
        assert_eq!(bm_report.inserted, 1);
        assert_eq!(
            db.get_document(&doc.id).unwrap().hidden_from_recent_at,
            None
        );
    }

    #[test]
    fn delete_managed_document_copy_reclaims_space_and_preserves_annotations_225() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = Database::open(&dir.path().join("managed-delete.sqlite3")).unwrap();
        let lib = db.managed_library().unwrap().clone();
        let notebook = db.create_notebook("Notes").unwrap();

        // 1. External files are refused and never deleted.
        let external_path = dir.path().join("user-owned.txt");
        std::fs::write(&external_path, "do not delete me").unwrap();
        let external_doc = db.register_document(&external_path).unwrap();
        assert!(!external_doc.is_managed_copy);
        assert!(matches!(
            db.delete_managed_document_copy(&external_doc.id),
            Err(CoreError::InvalidGraph(_))
        ));
        assert!(external_path.exists());
        assert!(db.get_document(&external_doc.id).is_ok());

        // 2. Managed book with zero annotations (and a bookmark):
        //    deletes row, cascades bookmark, scrubs session, and removes disk file.
        let plain_bytes = b"plain synced book";
        let plain_tmp = dir.path().join("plain-src.txt");
        std::fs::write(&plain_tmp, plain_bytes).unwrap();
        let plain_hash = hash_file(&plain_tmp).unwrap();
        let plain_managed = lib
            .target_path(DocumentFormat::Txt, &plain_hash, "txt")
            .unwrap();
        std::fs::create_dir_all(plain_managed.parent().unwrap()).unwrap();
        std::fs::write(&plain_managed, plain_bytes).unwrap();
        let ImportDocumentResult::Created(plain_doc) = db
            .import_document(
                &plain_managed,
                &plain_hash,
                "Plain Synced",
                DocumentFormat::Txt,
            )
            .unwrap()
        else {
            panic!("expected Created");
        };
        db.create_bookmark(&CreateBookmarkInput {
            document_id: plain_doc.id.clone(),
            anchor: txt_anchor(),
            label: Some("Mark".to_owned()),
            expected_file_hash: None,
        })
        .unwrap();
        db.save_workspace_session(&WorkspaceSession {
            open_document_ids: vec![external_doc.id.clone(), plain_doc.id.clone()],
            active_document_id: Some(plain_doc.id.clone()),
            immersive: false,
            pane_layout: WorkspacePaneLayout::default(),
        })
        .unwrap();

        // While a shared publish lease is held, deletion returns a busy error without mutating DB or disk.
        {
            let _shared_lease = lib.acquire_publish_shared_lock().unwrap();
            assert!(matches!(
                db.delete_managed_document_copy(&plain_doc.id),
                Err(CoreError::InvalidGraph(_))
            ));
            assert!(plain_managed.exists());
            assert!(db.get_document(&plain_doc.id).is_ok());
        }

        let deleted_plain = db.delete_managed_document_copy(&plain_doc.id).unwrap();
        assert!(deleted_plain.document_deleted);
        assert!(deleted_plain.file_deleted);
        assert_eq!(deleted_plain.preserved_annotations, 0);
        assert_eq!(deleted_plain.document, None);
        assert!(!plain_managed.exists());
        assert!(matches!(
            db.get_document(&plain_doc.id),
            Err(CoreError::NotFound { .. })
        ));
        assert!(db.list_bookmarks().unwrap().is_empty());
        let session = db.get_workspace_session().unwrap();
        assert_eq!(session.open_document_ids, vec![external_doc.id.clone()]);
        assert_eq!(session.active_document_id, Some(external_doc.id));

        // 3. Managed book WITH live highlights/cards: keeps row & study records, hides from Recent,
        //    and removes only the managed file on disk so space is freed safely.
        let annotated_bytes = b"annotated synced book";
        let ann_tmp = dir.path().join("ann-src.txt");
        std::fs::write(&ann_tmp, annotated_bytes).unwrap();
        let ann_hash = hash_file(&ann_tmp).unwrap();
        let ann_managed = lib
            .target_path(DocumentFormat::Txt, &ann_hash, "txt")
            .unwrap();
        std::fs::write(&ann_managed, annotated_bytes).unwrap();
        let ImportDocumentResult::Created(ann_doc) = db
            .import_document(
                &ann_managed,
                &ann_hash,
                "Annotated Synced",
                DocumentFormat::Txt,
            )
            .unwrap()
        else {
            panic!("expected Created");
        };
        let excerpt = db
            .create_excerpt(&CreateExcerptInput {
                document_id: ann_doc.id.clone(),
                notebook_id: notebook.id.clone(),
                anchor: txt_anchor(),
                excerpt_text: Some("annotated".to_owned()),
                excerpt_image_png: None,
                color: "#fde047".to_owned(),
                parent_node_id: None,
                pos_x: 0.0,
                pos_y: 0.0,
                location_label: None,
                expected_file_hash: None,
            })
            .unwrap();

        let deleted_ann = db.delete_managed_document_copy(&ann_doc.id).unwrap();
        assert!(!deleted_ann.document_deleted);
        assert!(deleted_ann.file_deleted);
        assert_eq!(deleted_ann.preserved_annotations, 1);
        let kept_doc = deleted_ann.document.expect("kept document returned");
        assert_eq!(kept_doc.id, ann_doc.id);
        assert!(kept_doc.is_managed_copy);
        assert!(kept_doc.hidden_from_recent_at.is_some());
        assert!(!ann_managed.exists());

        // Highlights and MindMap cards stay intact.
        let graph = db.load_notebook_graph(&notebook.id).unwrap();
        assert_eq!(graph.annotations.len(), 1);
        assert_eq!(graph.annotations[0].id, excerpt.annotation.id);
        assert_eq!(graph.cards.len(), 1);
        assert_eq!(graph.cards[0].id, excerpt.card.id);

        // Re-importing the managed file repairs the missing file and restores Recent visibility.
        std::fs::write(&ann_managed, annotated_bytes).unwrap();
        let ImportDocumentResult::AlreadyPresent(restored) = db
            .import_document(
                &ann_managed,
                &ann_hash,
                "Annotated Synced",
                DocumentFormat::Txt,
            )
            .unwrap()
        else {
            panic!("expected AlreadyPresent when file restored in place");
        };
        assert_eq!(restored.id, ann_doc.id);
        assert_eq!(restored.hidden_from_recent_at, None);
    }

    #[test]
    fn delete_managed_document_copy_rolls_back_on_file_or_db_failure_225() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = Database::open(&dir.path().join("atomic-delete.sqlite3")).unwrap();
        let lib = db.managed_library().unwrap().clone();
        let notebook = db.create_notebook("Notes").unwrap();

        let seed_managed = |db: &mut Database, name: &str, bytes: &[u8]| -> (Document, PathBuf) {
            let tmp = dir.path().join(name);
            std::fs::write(&tmp, bytes).unwrap();
            let hash = hash_file(&tmp).unwrap();
            let managed = lib.target_path(DocumentFormat::Txt, &hash, "txt").unwrap();
            std::fs::create_dir_all(managed.parent().unwrap()).unwrap();
            std::fs::write(&managed, bytes).unwrap();
            let ImportDocumentResult::Created(doc) = db
                .import_document(&managed, &hash, name, DocumentFormat::Txt)
                .unwrap()
            else {
                panic!("expected Created");
            };
            (doc, managed)
        };

        let (plain_doc, plain_managed) = seed_managed(&mut db, "plain-book", b"plain synced text");
        let (ann_doc, ann_managed) =
            seed_managed(&mut db, "annotated-book", b"annotated synced text");

        let cursor = txt_anchor();
        db.update_document_cursor(&plain_doc.id, &cursor, Some(0.6))
            .unwrap();
        db.create_bookmark(&CreateBookmarkInput {
            document_id: plain_doc.id.clone(),
            anchor: cursor.clone(),
            label: Some("Saved mark".to_owned()),
            expected_file_hash: None,
        })
        .unwrap();
        db.update_document_cursor(&ann_doc.id, &cursor, Some(0.4))
            .unwrap();
        db.create_excerpt(&CreateExcerptInput {
            document_id: ann_doc.id.clone(),
            notebook_id: notebook.id.clone(),
            anchor: cursor.clone(),
            excerpt_text: Some("annotated".to_owned()),
            excerpt_image_png: None,
            color: "#fde047".to_owned(),
            parent_node_id: None,
            pos_x: 0.0,
            pos_y: 0.0,
            location_label: None,
            expected_file_hash: None,
        })
        .unwrap();
        db.save_workspace_session(&WorkspaceSession {
            open_document_ids: vec![plain_doc.id.clone(), ann_doc.id.clone()],
            active_document_id: Some(plain_doc.id.clone()),
            immersive: false,
            pane_layout: WorkspacePaneLayout::default(),
        })
        .unwrap();

        // A. File move error (read-only library directory on Unix) leaves DB and disk intact, and retry succeeds.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let lib_dir = lib.library_dir();
            std::fs::set_permissions(&lib_dir, std::fs::Permissions::from_mode(0o555)).unwrap();

            let plain_err = db.delete_managed_document_copy(&plain_doc.id).unwrap_err();
            assert_eq!(plain_err.code(), "io");
            let ann_err = db.delete_managed_document_copy(&ann_doc.id).unwrap_err();
            assert_eq!(ann_err.code(), "io");

            std::fs::set_permissions(&lib_dir, std::fs::Permissions::from_mode(0o755)).unwrap();

            // Original documents, bookmarks, reading positions, session, and files remain intact.
            let plain_after = db.get_document(&plain_doc.id).unwrap();
            assert_eq!(plain_after.last_cursor_anchor, Some(cursor.clone()));
            assert_eq!(plain_after.last_progress, Some(0.6));
            assert_eq!(plain_after.hidden_from_recent_at, None);
            assert_eq!(db.list_bookmarks().unwrap().len(), 1);
            assert!(plain_managed.is_file());

            let ann_after = db.get_document(&ann_doc.id).unwrap();
            assert_eq!(ann_after.hidden_from_recent_at, None);
            assert!(ann_managed.is_file());
            assert_eq!(
                db.get_workspace_session().unwrap().open_document_ids,
                vec![plain_doc.id.clone(), ann_doc.id.clone()]
            );
        }

        // B. Injected DB commit failure after staging rolls back the staged file to library/ and keeps DB untouched.
        for (doc_id, managed_path) in [(&plain_doc.id, &plain_managed), (&ann_doc.id, &ann_managed)]
        {
            let err = db
                .delete_managed_document_copy_with_hook(doc_id, || {
                    // At hook time, the file has been staged out of library/.
                    assert!(!managed_path.exists());
                    Err(CoreError::Io(std::io::Error::other("injected commit fail")))
                })
                .unwrap_err();
            assert_eq!(err.code(), "io");
            assert!(
                managed_path.is_file(),
                "staged file must be moved back to library/ when commit fails"
            );
            let staging_entries = std::fs::read_dir(lib.staging_dir())
                .unwrap()
                .filter_map(Result::ok)
                .count();
            assert_eq!(
                staging_entries, 0,
                "staging directory must be clean after rollback"
            );
        }

        // Both documents, bookmarks, reading positions, and session are still untouched.
        let plain_before_retry = db.get_document(&plain_doc.id).unwrap();
        assert_eq!(plain_before_retry.last_progress, Some(0.6));
        assert_eq!(db.list_bookmarks().unwrap().len(), 1);
        assert_eq!(
            db.get_document(&ann_doc.id).unwrap().hidden_from_recent_at,
            None
        );

        // C. Retrying after failure resolves succeeds and frees disk space for both copies.
        let retry_plain = db.delete_managed_document_copy(&plain_doc.id).unwrap();
        assert!(retry_plain.document_deleted);
        assert!(retry_plain.file_deleted);
        assert!(!plain_managed.exists());
        assert!(db.list_bookmarks().unwrap().is_empty());

        let retry_ann = db.delete_managed_document_copy(&ann_doc.id).unwrap();
        assert!(!retry_ann.document_deleted);
        assert!(retry_ann.file_deleted);
        assert_eq!(retry_ann.preserved_annotations, 1);
        assert!(!ann_managed.exists());
        assert!(
            db.get_document(&ann_doc.id)
                .unwrap()
                .hidden_from_recent_at
                .is_some()
        );
    }

    #[test]
    fn delete_managed_document_copy_preserves_undoable_annotations_captures_and_card_links_225() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = Database::open(&dir.path().join("undo-delete.sqlite3")).unwrap();
        let lib = db.managed_library().unwrap().clone();
        let notebook = db.create_notebook("Notes").unwrap();

        // Synced book with a capture excerpt linked to a MindMap card.
        let bytes1 = b"synced book with capture excerpt";
        let tmp1 = dir.path().join("book1.txt");
        std::fs::write(&tmp1, bytes1).unwrap();
        let hash1 = hash_file(&tmp1).unwrap();
        let managed1 = lib.target_path(DocumentFormat::Txt, &hash1, "txt").unwrap();
        std::fs::create_dir_all(managed1.parent().unwrap()).unwrap();
        std::fs::write(&managed1, bytes1).unwrap();
        let ImportDocumentResult::Created(doc1) = db
            .import_document(&managed1, &hash1, "Synced With Undo", DocumentFormat::Txt)
            .unwrap()
        else {
            panic!("expected Created");
        };

        // Second book with its own undoable deletion to verify cross-book Undo stays intact.
        let path2 = dir.path().join("book2.txt");
        std::fs::write(&path2, "second book content").unwrap();
        let doc2 = db.register_document(&path2).unwrap();

        let excerpt1 = db
            .create_excerpt(&CreateExcerptInput {
                document_id: doc1.id.clone(),
                notebook_id: notebook.id.clone(),
                anchor: txt_anchor(),
                excerpt_text: Some("synced".to_owned()),
                excerpt_image_png: Some(PNG_BASE64.to_owned()),
                color: "#fde047".to_owned(),
                parent_node_id: None,
                pos_x: 0.0,
                pos_y: 0.0,
                location_label: None,
                expected_file_hash: None,
            })
            .unwrap();
        let capture_rel = excerpt1
            .annotation
            .excerpt_image_path
            .clone()
            .expect("capture path");
        let capture_abs = db
            .capture_path(&excerpt1.annotation.id)
            .unwrap()
            .expect("resolved capture path");
        assert!(capture_abs.is_file());

        let ann2 = db
            .create_annotation(&CreateAnnotationInput {
                document_id: doc2.id.clone(),
                notebook_id: notebook.id.clone(),
                anchor: txt_anchor(),
                excerpt_text: Some("second".to_owned()),
                excerpt_image_png: None,
                note: None,
                color: "#fde047".to_owned(),
                style: AnnotationStyle::Highlight,
                location_label: None,
                expected_file_hash: None,
            })
            .unwrap();

        // Delete the last (only) annotation on doc1 and the annotation on doc2.
        db.delete_annotation(&excerpt1.annotation.id).unwrap();
        db.delete_annotation(&ann2.id).unwrap();

        // Deleting doc1's local copy frees the managed file but preserves the document row,
        // soft-deleted annotation, capture PNG, and card link so Undo still works.
        let deleted = db.delete_managed_document_copy(&doc1.id).unwrap();
        assert!(!deleted.document_deleted);
        assert!(deleted.file_deleted);
        assert_eq!(deleted.preserved_annotations, 1);
        assert!(!managed1.exists());
        assert!(capture_abs.is_file());

        // Undo restores doc1's annotation, capture PNG, and card link cleanly.
        let restored1 = db.restore_annotation(&excerpt1.annotation.id).unwrap();
        assert_eq!(restored1.annotation.id, excerpt1.annotation.id);
        assert_eq!(
            restored1.annotation.excerpt_image_path.as_deref(),
            Some(capture_rel.as_str())
        );
        assert_eq!(restored1.cards.len(), 1);
        assert_eq!(restored1.cards[0].id, excerpt1.card.id);
        assert_eq!(
            restored1.cards[0].annotation_ids,
            vec![excerpt1.annotation.id]
        );

        // Second book's Undo history also remains intact.
        let restored2 = db.restore_annotation(&ann2.id).unwrap();
        assert_eq!(restored2.annotation.id, ann2.id);
    }

    #[test]
    fn delete_managed_document_copy_crash_recovery_before_and_after_commit_225() {
        const ENV_DB: &str = "SYNAPSE_TEST_CRASH_DB";
        const ENV_DOC: &str = "SYNAPSE_TEST_CRASH_DOC";
        const ENV_STAGE: &str = "SYNAPSE_TEST_CRASH_STAGE";
        const CRASH_EXIT_CODE: i32 = 99;

        // Child subprocess entrypoint: runs `delete_managed_document_copy_with_hooks`
        // and exits abruptly without unwinding or Drop at the requested stage.
        if let (Ok(db_path), Ok(doc_id), Ok(stage)) = (
            std::env::var(ENV_DB),
            std::env::var(ENV_DOC),
            std::env::var(ENV_STAGE),
        ) {
            let mut db = Database::open(Path::new(&db_path)).unwrap();
            let _ = match stage.as_str() {
                "before_commit" => db.delete_managed_document_copy_with_hooks(
                    &doc_id,
                    || std::process::exit(CRASH_EXIT_CODE),
                    || {},
                ),
                "after_commit" => db.delete_managed_document_copy_with_hooks(
                    &doc_id,
                    || Ok(()),
                    || std::process::exit(CRASH_EXIT_CODE),
                ),
                other => panic!("unexpected crash stage: {other}"),
            };
            panic!("child process should have exited before returning");
        }

        let spawn_crash_child = |db_path: &Path, doc_id: &str, stage: &str| {
            let exe = std::env::current_exe().unwrap();
            let status = std::process::Command::new(exe)
                .arg("--exact")
                .arg("db::tests::delete_managed_document_copy_crash_recovery_before_and_after_commit_225")
                .env(ENV_DB, db_path)
                .env(ENV_DOC, doc_id)
                .env(ENV_STAGE, stage)
                .status()
                .unwrap();
            assert_eq!(
                status.code(),
                Some(CRASH_EXIT_CODE),
                "expected child crash exit {CRASH_EXIT_CODE} at stage {stage}"
            );
        };

        let seed_managed_book =
            |db_path: &Path, bytes: &[u8], title: &str, annotated: bool, hidden: bool| {
                let mut db = Database::open(db_path).unwrap();
                let lib = db.managed_library().unwrap().clone();
                let tmp = db_path.parent().unwrap().join(format!("{title}.tmp.txt"));
                std::fs::write(&tmp, bytes).unwrap();
                let hash = hash_file(&tmp).unwrap();
                let _ = std::fs::remove_file(&tmp);
                let managed = lib.target_path(DocumentFormat::Txt, &hash, "txt").unwrap();
                std::fs::create_dir_all(managed.parent().unwrap()).unwrap();
                std::fs::write(&managed, bytes).unwrap();
                let ImportDocumentResult::Created(doc) = db
                    .import_document(&managed, &hash, title, DocumentFormat::Txt)
                    .unwrap()
                else {
                    panic!("expected Created");
                };
                db.update_document_cursor(&doc.id, &txt_anchor(), Some(0.55))
                    .unwrap();
                db.create_bookmark(&CreateBookmarkInput {
                    document_id: doc.id.clone(),
                    anchor: txt_anchor(),
                    label: Some("Saved place".to_owned()),
                    expected_file_hash: None,
                })
                .unwrap();
                if annotated {
                    let nb = db.create_notebook("Notes").unwrap();
                    db.create_excerpt(&CreateExcerptInput {
                        document_id: doc.id.clone(),
                        notebook_id: nb.id,
                        anchor: txt_anchor(),
                        excerpt_text: Some("important".to_owned()),
                        excerpt_image_png: Some(PNG_BASE64.to_owned()),
                        color: "#fde047".to_owned(),
                        parent_node_id: None,
                        pos_x: 0.0,
                        pos_y: 0.0,
                        location_label: None,
                        expected_file_hash: None,
                    })
                    .unwrap();
                }
                if hidden {
                    db.hide_document_from_recent(&doc.id).unwrap();
                }
                (doc.id, managed, lib)
            };

        let count_staging = |lib: &ManagedLibrary| -> usize {
            if !lib.staging_dir().exists() {
                return 0;
            }
            std::fs::read_dir(lib.staging_dir())
                .unwrap()
                .filter_map(Result::ok)
                .count()
        };

        // 1. Unannotated book: crash AFTER staging, BEFORE SQLite commit.
        //    Verify failed restore (read-only library/) preserves staging files for retry,
        //    then next startup restores the original file cleanly.
        {
            let dir = tempfile::tempdir().unwrap();
            let db_path = dir.path().join("crash-unann-before.sqlite3");
            let bytes = b"unannotated copy crashed before commit";
            let (doc_id, managed, lib) =
                seed_managed_book(&db_path, bytes, "UnannBefore", false, false);

            spawn_crash_child(&db_path, &doc_id, "before_commit");
            assert!(
                !managed.exists(),
                "child moved managed file into sync-staging before exiting"
            );
            assert_eq!(
                count_staging(&lib),
                2,
                "both .trash payload and .intent.json manifest must exist after pre-commit crash"
            );

            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let lib_dir = lib.library_dir();
                let orig_mode = std::fs::metadata(&lib_dir).unwrap().permissions().mode();
                std::fs::set_permissions(&lib_dir, std::fs::Permissions::from_mode(0o555)).unwrap();

                // First restart with read-only library/ must NOT delete the staged copy!
                let db_readonly = Database::open(&db_path).unwrap();
                assert!(db_readonly.get_document(&doc_id).is_ok());
                assert!(!managed.exists());
                assert_eq!(
                    count_staging(&lib),
                    2,
                    "failed startup restore must preserve staged file and intent manifest for retry"
                );
                drop(db_readonly);

                std::fs::set_permissions(&lib_dir, std::fs::Permissions::from_mode(orig_mode))
                    .unwrap();
            }

            // Next restart restores the original file back into library/ with exact bytes.
            let db_recovered = Database::open(&db_path).unwrap();
            assert!(
                managed.is_file(),
                "uncommitted staged deletion must restore original managed file on startup"
            );
            assert_eq!(std::fs::read(&managed).unwrap(), bytes);
            assert_eq!(count_staging(&lib), 0);
            let doc = db_recovered.get_document(&doc_id).unwrap();
            assert_eq!(doc.last_progress, Some(0.55));
            assert_eq!(db_recovered.list_bookmarks().unwrap().len(), 1);
        }

        // 2. Annotated book (already hidden): crash AFTER staging, BEFORE SQLite commit ->
        //    startup must restore the managed file even though the document row stays in both states.
        {
            let dir = tempfile::tempdir().unwrap();
            let db_path = dir.path().join("crash-ann-before.sqlite3");
            let bytes = b"annotated hidden copy crashed before commit";
            let (doc_id, managed, lib) =
                seed_managed_book(&db_path, bytes, "AnnBefore", true, true);

            spawn_crash_child(&db_path, &doc_id, "before_commit");
            assert!(!managed.exists());
            assert_eq!(count_staging(&lib), 2);

            let db_recovered = Database::open(&db_path).unwrap();
            assert!(
                managed.is_file(),
                "uncommitted deletion of annotated hidden book must restore its file on startup"
            );
            assert_eq!(std::fs::read(&managed).unwrap(), bytes);
            assert_eq!(count_staging(&lib), 0);
            assert!(
                db_recovered
                    .get_document(&doc_id)
                    .unwrap()
                    .hidden_from_recent_at
                    .is_some()
            );
        }

        // 3. Unannotated book: crash AFTER SQLite commit, BEFORE purge ->
        //    startup sees commit token, purges staging files, and keeps book + file deleted.
        {
            let dir = tempfile::tempdir().unwrap();
            let db_path = dir.path().join("crash-unann-after.sqlite3");
            let bytes = b"unannotated copy crashed after commit";
            let (doc_id, managed, lib) =
                seed_managed_book(&db_path, bytes, "UnannAfter", false, false);

            spawn_crash_child(&db_path, &doc_id, "after_commit");
            assert!(!managed.exists());
            assert_eq!(
                count_staging(&lib),
                2,
                "staged files still present right after commit before purge"
            );

            let db_recovered = Database::open(&db_path).unwrap();
            assert!(
                !managed.exists(),
                "committed deletion must NOT restore file on startup"
            );
            assert_eq!(count_staging(&lib), 0);
            assert!(db_recovered.get_document(&doc_id).is_err());
            assert!(db_recovered.list_bookmarks().unwrap().is_empty());
        }

        // 4. Annotated book (already hidden): crash AFTER SQLite commit, BEFORE purge ->
        //    startup sees commit token, purges staging files, does NOT restore file,
        //    and preserves document row + annotations + cards.
        {
            let dir = tempfile::tempdir().unwrap();
            let db_path = dir.path().join("crash-ann-after.sqlite3");
            let bytes = b"annotated hidden copy crashed after commit";
            let (doc_id, managed, lib) = seed_managed_book(&db_path, bytes, "AnnAfter", true, true);

            spawn_crash_child(&db_path, &doc_id, "after_commit");
            assert!(!managed.exists());
            assert_eq!(count_staging(&lib), 2);

            let db_recovered = Database::open(&db_path).unwrap();
            assert!(
                !managed.exists(),
                "committed deletion of annotated book must NOT restore file on startup"
            );
            assert_eq!(count_staging(&lib), 0);
            let doc = db_recovered.get_document(&doc_id).unwrap();
            assert!(doc.hidden_from_recent_at.is_some());
            let notebooks = db_recovered.list_notebooks().unwrap();
            let graph = db_recovered.load_notebook_graph(&notebooks[0].id).unwrap();
            assert_eq!(graph.annotations.len(), 1);
            assert_eq!(graph.cards.len(), 1);
        }
    }

    #[test]
    fn delete_managed_document_copy_startup_recovery_preserves_conflicts_and_recovers_after_clear_225()
     {
        let spawn_pre_commit_crash = |db_path: &Path, doc_id: &str| {
            let exe = std::env::current_exe().unwrap();
            let status = std::process::Command::new(exe)
                .arg("--exact")
                .arg("db::tests::delete_managed_document_copy_crash_recovery_before_and_after_commit_225")
                .env("SYNAPSE_TEST_CRASH_DB", db_path)
                .env("SYNAPSE_TEST_CRASH_DOC", doc_id)
                .env("SYNAPSE_TEST_CRASH_STAGE", "before_commit")
                .status()
                .unwrap();
            assert_eq!(status.code(), Some(99));
        };

        let seed_and_crash = |dir: &Path, name: &str, bytes: &[u8]| {
            let db_path = dir.join(format!("{name}.sqlite3"));
            let (doc_id, managed, lib) = {
                let mut db = Database::open(&db_path).unwrap();
                let lib = db.managed_library().unwrap().clone();
                let tmp = dir.join(format!("{name}.seed.txt"));
                std::fs::write(&tmp, bytes).unwrap();
                let hash = hash_file(&tmp).unwrap();
                let _ = std::fs::remove_file(&tmp);
                let managed = lib.target_path(DocumentFormat::Txt, &hash, "txt").unwrap();
                std::fs::create_dir_all(managed.parent().unwrap()).unwrap();
                std::fs::write(&managed, bytes).unwrap();
                let ImportDocumentResult::Created(doc) = db
                    .import_document(&managed, &hash, name, DocumentFormat::Txt)
                    .unwrap()
                else {
                    panic!("expected Created");
                };
                (doc.id, managed, lib)
            };
            spawn_pre_commit_crash(&db_path, &doc_id);
            assert!(!managed.exists());
            (db_path, doc_id, managed, lib)
        };

        let count_staging = |lib: &ManagedLibrary| -> usize {
            if !lib.staging_dir().exists() {
                return 0;
            }
            std::fs::read_dir(lib.staging_dir())
                .unwrap()
                .filter_map(Result::ok)
                .count()
        };

        // Case A: Directory occupying original path -> preserve directory, staged copy, and intent;
        // once directory is removed, next startup restores the original book cleanly.
        {
            let dir = tempfile::tempdir().unwrap();
            let orig_bytes = b"original book protected against directory occupation";
            let (db_path, doc_id, managed, lib) =
                seed_and_crash(dir.path(), "DirConflict", orig_bytes);

            std::fs::create_dir(&managed).unwrap();
            let sentinel = managed.join("keep-me.txt");
            std::fs::write(&sentinel, b"user data inside dir").unwrap();

            let db_conflict = Database::open(&db_path).unwrap();
            assert!(db_conflict.get_document(&doc_id).is_ok());
            assert!(managed.is_dir());
            assert_eq!(std::fs::read(&sentinel).unwrap(), b"user data inside dir");
            assert_eq!(
                count_staging(&lib),
                2,
                "directory conflict must preserve staged book and intent manifest"
            );
            drop(db_conflict);

            std::fs::remove_dir_all(&managed).unwrap();
            let db_recovered = Database::open(&db_path).unwrap();
            assert!(db_recovered.get_document(&doc_id).is_ok());
            assert!(managed.is_file());
            assert_eq!(std::fs::read(&managed).unwrap(), orig_bytes);
            assert_eq!(count_staging(&lib), 0);
        }

        // Case B: Regular file with different contents (same length) at original path ->
        // preserve conflicting file, staged copy, and intent; recover after clearing conflict.
        {
            let dir = tempfile::tempdir().unwrap();
            let orig_bytes = b"original book bytes AAA";
            let other_bytes = b"original book bytes BBB";
            let (db_path, doc_id, managed, lib) =
                seed_and_crash(dir.path(), "DiffFileConflict", orig_bytes);

            std::fs::write(&managed, other_bytes).unwrap();

            let db_conflict = Database::open(&db_path).unwrap();
            assert!(db_conflict.get_document(&doc_id).is_ok());
            assert_eq!(std::fs::read(&managed).unwrap(), other_bytes);
            assert_eq!(
                count_staging(&lib),
                2,
                "different-content file conflict must preserve staged book and intent manifest"
            );
            drop(db_conflict);

            std::fs::remove_file(&managed).unwrap();
            let db_recovered = Database::open(&db_path).unwrap();
            assert!(db_recovered.get_document(&doc_id).is_ok());
            assert_eq!(std::fs::read(&managed).unwrap(), orig_bytes);
            assert_eq!(count_staging(&lib), 0);
        }

        // Case C: Symlink (both pointing to identical bytes and dangling) at original path ->
        // never follow, overwrite, or delete symlink; preserve staged copy and recover after clear.
        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let dir = tempfile::tempdir().unwrap();
            let orig_bytes = b"original book protected against symlink conflict";
            let (db_path, doc_id, managed, lib) =
                seed_and_crash(dir.path(), "SymlinkConflict", orig_bytes);

            // C1: Symlink pointing to an external file with identical bytes must STILL be treated as conflict.
            let external = dir.path().join("external-identical.txt");
            std::fs::write(&external, orig_bytes).unwrap();
            symlink(&external, &managed).unwrap();

            let db_symlink = Database::open(&db_path).unwrap();
            assert!(db_symlink.get_document(&doc_id).is_ok());
            assert!(
                std::fs::symlink_metadata(&managed)
                    .unwrap()
                    .file_type()
                    .is_symlink(),
                "conflicting symlink must stay untouched"
            );
            assert_eq!(count_staging(&lib), 2);
            drop(db_symlink);

            // C2: Dangling symlink at original path must ALSO be preserved (not swept as unreferenced).
            std::fs::remove_file(&managed).unwrap();
            symlink(dir.path().join("does-not-exist.txt"), &managed).unwrap();

            let db_dangling = Database::open(&db_path).unwrap();
            assert!(db_dangling.get_document(&doc_id).is_ok());
            assert!(
                std::fs::symlink_metadata(&managed)
                    .unwrap()
                    .file_type()
                    .is_symlink(),
                "dangling symlink at conflict path must stay untouched"
            );
            assert_eq!(count_staging(&lib), 2);
            drop(db_dangling);

            std::fs::remove_file(&managed).unwrap();
            let db_recovered = Database::open(&db_path).unwrap();
            assert!(db_recovered.get_document(&doc_id).is_ok());
            let meta = std::fs::symlink_metadata(&managed).unwrap();
            assert!(!meta.file_type().is_symlink() && meta.is_file());
            assert_eq!(std::fs::read(&managed).unwrap(), orig_bytes);
            assert_eq!(count_staging(&lib), 0);
        }

        // Case D: Unreadable regular file at original path -> preserve target + staged copy + intent;
        // recover once conflict is removed.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let dir = tempfile::tempdir().unwrap();
            let orig_bytes = b"original book protected against unreadable file";
            let (db_path, doc_id, managed, lib) =
                seed_and_crash(dir.path(), "UnreadableConflict", orig_bytes);

            std::fs::write(&managed, orig_bytes).unwrap();
            std::fs::set_permissions(&managed, std::fs::Permissions::from_mode(0o000)).unwrap();

            // Skip assertion only if running as root (where chmod 000 is still readable).
            let unreadable = std::fs::File::open(&managed).is_err();
            if unreadable {
                let db_unreadable = Database::open(&db_path).unwrap();
                assert!(db_unreadable.get_document(&doc_id).is_ok());
                assert_eq!(
                    count_staging(&lib),
                    2,
                    "unreadable target file must preserve staged book and intent manifest"
                );
                drop(db_unreadable);
            }

            std::fs::set_permissions(&managed, std::fs::Permissions::from_mode(0o644)).unwrap();
            std::fs::remove_file(&managed).unwrap();
            let db_recovered = Database::open(&db_path).unwrap();
            assert!(db_recovered.get_document(&doc_id).is_ok());
            assert_eq!(std::fs::read(&managed).unwrap(), orig_bytes);
            assert_eq!(count_staging(&lib), 0);
        }

        // Case E: Byte-for-byte identical regular non-symlink file already at original path ->
        // cleans up staged copy and intent manifest while keeping the identical file intact.
        {
            let dir = tempfile::tempdir().unwrap();
            let orig_bytes = b"original book already restored identically";
            let (db_path, doc_id, managed, lib) =
                seed_and_crash(dir.path(), "IdenticalCopy", orig_bytes);

            std::fs::write(&managed, orig_bytes).unwrap();

            let db_clean = Database::open(&db_path).unwrap();
            assert!(db_clean.get_document(&doc_id).is_ok());
            assert_eq!(std::fs::read(&managed).unwrap(), orig_bytes);
            assert_eq!(
                count_staging(&lib),
                0,
                "identical regular file at original path allows cleaning staged copy and intent"
            );
        }
    }

    #[test]
    fn delete_managed_document_copy_in_process_rollback_respects_target_conflicts_225() {
        let count_staging = |lib: &ManagedLibrary| -> usize {
            if !lib.staging_dir().exists() {
                return 0;
            }
            std::fs::read_dir(lib.staging_dir())
                .unwrap()
                .filter_map(Result::ok)
                .count()
        };

        let seed = |dir: &Path, name: &str, bytes: &[u8]| {
            let db_path = dir.join(format!("{name}.sqlite3"));
            let mut db = Database::open(&db_path).unwrap();
            let lib = db.managed_library().unwrap().clone();
            let tmp = dir.join(format!("{name}.seed.txt"));
            std::fs::write(&tmp, bytes).unwrap();
            let hash = hash_file(&tmp).unwrap();
            let _ = std::fs::remove_file(&tmp);
            let managed = lib.target_path(DocumentFormat::Txt, &hash, "txt").unwrap();
            std::fs::create_dir_all(managed.parent().unwrap()).unwrap();
            std::fs::write(&managed, bytes).unwrap();
            let ImportDocumentResult::Created(doc) = db
                .import_document(&managed, &hash, name, DocumentFormat::Txt)
                .unwrap()
            else {
                panic!("expected Created");
            };
            (db_path, db, doc.id, managed, lib)
        };

        // 1. Different-content file placed at original path before in-process rollback ->
        //    must NOT overwrite conflicting file; keeps staged copy + intent; next startup recovers.
        {
            let dir = tempfile::tempdir().unwrap();
            let orig_bytes = b"in-process rollback original content";
            let conflict_bytes = b"conflicting content must not be clobbered";
            let (db_path, mut db, doc_id, managed, lib) =
                seed(dir.path(), "RollbackDiffFile", orig_bytes);

            let managed_clone = managed.clone();
            let err = db
                .delete_managed_document_copy_with_hook(&doc_id, move || {
                    std::fs::write(&managed_clone, conflict_bytes).unwrap();
                    Err(CoreError::Io(std::io::Error::other("injected db error")))
                })
                .unwrap_err();
            assert_eq!(err.code(), "io");
            assert_eq!(
                std::fs::read(&managed).unwrap(),
                conflict_bytes,
                "in-process rollback must not clobber conflicting file at original path"
            );
            assert_eq!(count_staging(&lib), 2);
            drop(db);

            std::fs::remove_file(&managed).unwrap();
            let db_recovered = Database::open(&db_path).unwrap();
            assert!(db_recovered.get_document(&doc_id).is_ok());
            assert_eq!(std::fs::read(&managed).unwrap(), orig_bytes);
            assert_eq!(count_staging(&lib), 0);
        }

        // 2. Directory placed at original path before in-process rollback -> preserves dir + staging.
        {
            let dir = tempfile::tempdir().unwrap();
            let orig_bytes = b"in-process rollback dir conflict";
            let (db_path, mut db, doc_id, managed, lib) =
                seed(dir.path(), "RollbackDir", orig_bytes);

            let managed_clone = managed.clone();
            let _ = db
                .delete_managed_document_copy_with_hook(&doc_id, move || {
                    std::fs::create_dir(&managed_clone).unwrap();
                    Err(CoreError::Io(std::io::Error::other("injected db error")))
                })
                .unwrap_err();
            assert!(managed.is_dir());
            assert_eq!(count_staging(&lib), 2);
            drop(db);

            std::fs::remove_dir(&managed).unwrap();
            let db_recovered = Database::open(&db_path).unwrap();
            assert!(db_recovered.get_document(&doc_id).is_ok());
            assert_eq!(std::fs::read(&managed).unwrap(), orig_bytes);
            assert_eq!(count_staging(&lib), 0);
        }

        // 3. Symlink placed at original path before in-process rollback -> never clobbers/follows.
        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let dir = tempfile::tempdir().unwrap();
            let orig_bytes = b"in-process rollback symlink conflict";
            let (db_path, mut db, doc_id, managed, lib) =
                seed(dir.path(), "RollbackSymlink", orig_bytes);

            let ext = dir.path().join("ext.txt");
            std::fs::write(&ext, orig_bytes).unwrap();
            let managed_clone = managed.clone();
            let ext_clone = ext.clone();
            let _ = db
                .delete_managed_document_copy_with_hook(&doc_id, move || {
                    symlink(&ext_clone, &managed_clone).unwrap();
                    Err(CoreError::Io(std::io::Error::other("injected db error")))
                })
                .unwrap_err();
            assert!(
                std::fs::symlink_metadata(&managed)
                    .unwrap()
                    .file_type()
                    .is_symlink()
            );
            assert_eq!(count_staging(&lib), 2);
            drop(db);

            std::fs::remove_file(&managed).unwrap();
            let db_recovered = Database::open(&db_path).unwrap();
            assert!(db_recovered.get_document(&doc_id).is_ok());
            assert_eq!(std::fs::read(&managed).unwrap(), orig_bytes);
            assert_eq!(count_staging(&lib), 0);
        }

        // 4. Identical regular file placed at original path before in-process rollback ->
        //    cleans staged copy + intent while leaving the identical file intact.
        {
            let dir = tempfile::tempdir().unwrap();
            let orig_bytes = b"in-process rollback identical file";
            let (_db_path, mut db, doc_id, managed, lib) =
                seed(dir.path(), "RollbackIdentical", orig_bytes);

            let managed_clone = managed.clone();
            let _ = db
                .delete_managed_document_copy_with_hook(&doc_id, move || {
                    std::fs::write(&managed_clone, orig_bytes).unwrap();
                    Err(CoreError::Io(std::io::Error::other("injected db error")))
                })
                .unwrap_err();
            assert!(managed.is_file());
            assert_eq!(std::fs::read(&managed).unwrap(), orig_bytes);
            assert_eq!(count_staging(&lib), 0);
        }
    }

    #[test]
    fn set_document_display_title_sanitizes_persists_and_clears_only_on_content_relink() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("display-titles.sqlite3");
        let file = dir.path().join("pg1342-images-3.txt");
        std::fs::write(&file, "It is a truth universally acknowledged.").unwrap();

        let (doc_id, original_hash) = {
            let db = Database::open(&db_path).unwrap();
            let doc = db.register_document(&file).unwrap();
            assert_eq!(doc.title, "pg1342-images-3");
            assert_eq!(doc.display_title, None);

            // Sanitizes controls, bidi formatting, and multiline input; preserves file stem `title`.
            let updated = db
                .set_document_display_title(
                    &doc.id,
                    Some("\n\x00\u{202E}  Pride and\u{2066} Prejudice \x1F\nSecond Line"),
                    &doc.file_hash,
                )
                .unwrap()
                .unwrap();
            assert_eq!(updated.title, "pg1342-images-3");
            assert_eq!(
                updated.display_title.as_deref(),
                Some("Pride and Prejudice")
            );

            // Truncates at 512 chars with ellipsis.
            let long_title = "书".repeat(600);
            let truncated = db
                .set_document_display_title(&doc.id, Some(&long_title), &doc.file_hash)
                .unwrap()
                .unwrap();
            let stored = truncated.display_title.as_deref().unwrap();
            assert_eq!(stored.chars().count(), 512);
            assert!(stored.ends_with('…'));

            // Whitespace / controls-only becomes None (NULL).
            let blank = db
                .set_document_display_title(&doc.id, Some(" \n\u{202E}\x00 "), &doc.file_hash)
                .unwrap()
                .unwrap();
            assert_eq!(blank.display_title, None);

            // Setting back to a meaningful title persists across reopen.
            db.set_document_display_title(&doc.id, Some("Pride and Prejudice"), &doc.file_hash)
                .unwrap()
                .unwrap();

            // Mismatched hash returns Ok(None) and leaves display_title untouched.
            let mismatch = db
                .set_document_display_title(&doc.id, Some("Wrong Source"), "deadbeef")
                .unwrap();
            assert_eq!(mismatch, None);
            assert_eq!(
                db.get_document(&doc.id).unwrap().display_title.as_deref(),
                Some("Pride and Prejudice")
            );

            (doc.id, doc.file_hash)
        };

        let mut reopened = Database::open(&db_path).unwrap();
        let loaded = reopened.get_document(&doc_id).unwrap();
        assert_eq!(loaded.title, "pg1342-images-3");
        assert_eq!(loaded.display_title.as_deref(), Some("Pride and Prejudice"));

        // Same-hash relink (moved/renamed file) keeps `display_title`.
        let moved = dir.path().join("renamed-file.txt");
        std::fs::rename(&file, &moved).unwrap();
        let same_hash = reopened.relink_document(&doc_id, &moved).unwrap();
        assert!(!same_hash.content_changed);
        assert_eq!(same_hash.document.title, "renamed-file");
        assert_eq!(
            same_hash.document.display_title.as_deref(),
            Some("Pride and Prejudice")
        );

        // Content-changing relink clears `display_title`, and stale hash write returns None.
        std::fs::write(&moved, "A different edition with different bytes.").unwrap();
        let changed = reopened.relink_document(&doc_id, &moved).unwrap();
        assert!(changed.content_changed);
        assert_eq!(changed.document.display_title, None);
        let stale_write = reopened
            .set_document_display_title(&doc_id, Some("Old Edition Title"), &original_hash)
            .unwrap();
        assert_eq!(stale_write, None);
        assert_eq!(reopened.get_document(&doc_id).unwrap().display_title, None);

        // Passing None explicitly clears `display_title`.
        reopened
            .set_document_display_title(
                &doc_id,
                Some("Temporary Title"),
                &changed.document.file_hash,
            )
            .unwrap()
            .unwrap();
        let cleared = reopened
            .set_document_display_title(&doc_id, None, &changed.document.file_hash)
            .unwrap()
            .unwrap();
        assert_eq!(cleared.display_title, None);

        // Unknown document id returns NotFound.
        assert!(matches!(
            reopened.set_document_display_title("missing-doc", Some("Title"), "deadbeef"),
            Err(CoreError::NotFound {
                entity: "document",
                ..
            })
        ));
    }

    #[test]
    fn annotation_location_label_sanitizes_persists_names_captures_and_migrates() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("location-labels.sqlite3");

        // 1. Seed a schema-v17 database with a pre-existing annotation (no location_label column).
        {
            let mut conn = Connection::open(&db_path).unwrap();
            for (version, sql) in (1_u32..).zip(&MIGRATIONS[..17]) {
                let tx = conn.transaction().unwrap();
                tx.execute_batch(sql).unwrap();
                tx.pragma_update(None, "user_version", version).unwrap();
                tx.commit().unwrap();
            }
            conn.execute(
                "INSERT INTO documents (id, title, file_path, file_hash, format, encoding)
                 VALUES ('doc-old', 'old-book', '/tmp/old-book.txt', 'hash-old', 'txt', 'utf-8')",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO study_notebooks (id, title) VALUES ('nb-1', 'Study')",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO annotations (id, document_id, notebook_id, anchor_type, anchor_payload_json, excerpt_text, color)
                 VALUES ('ann-old', 'doc-old', 'nb-1', 'txt',
                     '{\"format\":\"txt\",\"startByteOffset\":0,\"endByteOffset\":4,\"lineIndex\":0}',
                     'legacy excerpt', '#fde047')",
                [],
            )
            .unwrap();
        }

        // 2. Opening migrates to the latest schema and reads legacy annotations with `location_label: None`.
        let mut db = Database::open(&db_path).unwrap();
        assert_eq!(db.schema_version().unwrap() as usize, MIGRATIONS.len());
        let initial_graph = db.load_notebook_graph("nb-1").unwrap();
        assert_eq!(initial_graph.annotations.len(), 1);
        assert_eq!(initial_graph.annotations[0].id, "ann-old");
        assert_eq!(initial_graph.annotations[0].location_label, None);

        // 3. New excerpts sanitize control chars / newlines and cap length.
        let txt_file = dir.path().join("notes.txt");
        std::fs::write(&txt_file, "hello world").unwrap();
        let txt_doc = db.register_document(&txt_file).unwrap();
        let long_label = format!("  \u{202E}{}\nsecond line", "章".repeat(200));
        let excerpt = db
            .create_excerpt(&CreateExcerptInput {
                document_id: txt_doc.id.clone(),
                notebook_id: "nb-1".to_owned(),
                anchor: txt_anchor(),
                excerpt_text: Some("hello".to_owned()),
                excerpt_image_png: None,
                color: "#fde047".to_owned(),
                parent_node_id: None,
                pos_x: 0.0,
                pos_y: 0.0,
                location_label: Some(long_label),
                expected_file_hash: None,
            })
            .unwrap();
        let stored_label = excerpt.annotation.location_label.as_deref().unwrap();
        assert_eq!(stored_label.chars().count(), LOCATION_LABEL_MAX_CHARS);
        assert!(stored_label.ends_with('…'));
        assert!(!stored_label.contains('\u{202E}'));

        // Blank / control-only labels normalize to None.
        let blank_ann = db
            .create_annotation(&CreateAnnotationInput {
                document_id: txt_doc.id.clone(),
                notebook_id: "nb-1".to_owned(),
                anchor: txt_anchor(),
                excerpt_text: Some("hello".to_owned()),
                excerpt_image_png: None,
                note: None,
                color: "#fde047".to_owned(),
                style: AnnotationStyle::Highlight,
                location_label: Some("  \u{0007}\t\n  ".to_owned()),
                expected_file_hash: None,
            })
            .unwrap();
        assert_eq!(blank_ann.location_label, None);

        // 4. Captures use `"Figure · <label>"` when location_label is present, else `"Image excerpt"`.
        let pdf_file = dir.path().join("book.pdf");
        std::fs::write(&pdf_file, "pdf bytes").unwrap();
        let pdf_doc = db.register_document(&pdf_file).unwrap();
        let pdf_anchor = AnchorLocation::Pdf {
            page_index: 11,
            rects: vec![NormalizedRect {
                x: 0.1,
                y: 0.1,
                width: 0.4,
                height: 0.3,
            }],
            page_spans: None,
        };
        let capture_with_label = db
            .create_excerpt(&CreateExcerptInput {
                document_id: pdf_doc.id.clone(),
                notebook_id: "nb-1".to_owned(),
                anchor: pdf_anchor.clone(),
                excerpt_text: None,
                excerpt_image_png: Some(PNG_BASE64.to_owned()),
                color: "#fde047".to_owned(),
                parent_node_id: None,
                pos_x: 10.0,
                pos_y: 20.0,
                location_label: Some("p. 12".to_owned()),
                expected_file_hash: None,
            })
            .unwrap();
        assert_eq!(capture_with_label.card.title, "Figure · p. 12");
        assert_eq!(
            capture_with_label.annotation.location_label.as_deref(),
            Some("p. 12")
        );

        let capture_without_label = db
            .create_excerpt(&CreateExcerptInput {
                document_id: pdf_doc.id.clone(),
                notebook_id: "nb-1".to_owned(),
                anchor: pdf_anchor,
                excerpt_text: None,
                excerpt_image_png: Some(PNG_BASE64.to_owned()),
                color: "#fde047".to_owned(),
                parent_node_id: None,
                pos_x: 30.0,
                pos_y: 40.0,
                location_label: None,
                expected_file_hash: None,
            })
            .unwrap();
        assert_eq!(capture_without_label.card.title, "Image excerpt");
        assert_eq!(capture_without_label.annotation.location_label, None);

        // 5. Soft-delete + restore preserves location_label.
        db.delete_annotation(&capture_with_label.annotation.id)
            .unwrap();
        let restored = db
            .restore_annotation(&capture_with_label.annotation.id)
            .unwrap();
        assert_eq!(restored.annotation.location_label.as_deref(), Some("p. 12"));
    }

    #[test]
    fn relink_clears_annotation_location_labels_only_when_content_changes() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("relink-locations.sqlite3");
        let original = dir.path().join("original.txt");
        let other = dir.path().join("other.txt");
        std::fs::write(&original, "Old chapter\nLine one\nLine two\n").unwrap();
        std::fs::write(&other, "Unrelated book content\n").unwrap();

        let (doc_id, nb_id, active_id, deleted_id, other_ann_id) = {
            let mut db = Database::open(&db_path).unwrap();
            let doc = db.register_document(&original).unwrap();
            let other_doc = db.register_document(&other).unwrap();
            let nb = db.create_notebook("Study").unwrap();

            let active = db
                .create_excerpt(&CreateExcerptInput {
                    document_id: doc.id.clone(),
                    notebook_id: nb.id.clone(),
                    anchor: txt_anchor(),
                    excerpt_text: Some("Old chapter".to_owned()),
                    excerpt_image_png: None,
                    color: "#fde047".to_owned(),
                    parent_node_id: None,
                    pos_x: 0.0,
                    pos_y: 0.0,
                    location_label: Some("Old chapter · Line 1".to_owned()),
                    expected_file_hash: None,
                })
                .unwrap();
            let to_delete = db
                .create_excerpt(&CreateExcerptInput {
                    document_id: doc.id.clone(),
                    notebook_id: nb.id.clone(),
                    anchor: txt_anchor(),
                    excerpt_text: Some("Line one".to_owned()),
                    excerpt_image_png: None,
                    color: "#fde047".to_owned(),
                    parent_node_id: None,
                    pos_x: 10.0,
                    pos_y: 20.0,
                    location_label: Some("Old chapter · Line 2".to_owned()),
                    expected_file_hash: None,
                })
                .unwrap();
            let other_excerpt = db
                .create_excerpt(&CreateExcerptInput {
                    document_id: other_doc.id.clone(),
                    notebook_id: nb.id.clone(),
                    anchor: txt_anchor(),
                    excerpt_text: Some("Unrelated".to_owned()),
                    excerpt_image_png: None,
                    color: "#fde047".to_owned(),
                    parent_node_id: None,
                    pos_x: 30.0,
                    pos_y: 40.0,
                    location_label: Some("Other · Line 1".to_owned()),
                    expected_file_hash: None,
                })
                .unwrap();

            // Soft-delete one annotation before relinking.
            db.delete_annotation(&to_delete.annotation.id).unwrap();

            // 1. Same-hash rename preserves location_label on active and soft-deleted rows.
            let renamed = dir.path().join("renamed.txt");
            std::fs::rename(&original, &renamed).unwrap();
            let same_hash = db.relink_document(&doc.id, &renamed).unwrap();
            assert!(!same_hash.content_changed);
            let after_rename = db.load_notebook_graph(&nb.id).unwrap();
            assert_eq!(
                after_rename
                    .annotations
                    .iter()
                    .find(|a| a.id == active.annotation.id)
                    .unwrap()
                    .location_label
                    .as_deref(),
                Some("Old chapter · Line 1")
            );

            // 2. Content-changing relink clears location_label for this document (including soft-deleted),
            //    leaving unrelated documents untouched.
            let revised = dir.path().join("revised.txt");
            std::fs::write(&revised, "Completely rewritten edition.\n").unwrap();
            let changed = db.relink_document(&doc.id, &revised).unwrap();
            assert!(changed.content_changed);

            let after_change = db.load_notebook_graph(&nb.id).unwrap();
            assert_eq!(
                after_change
                    .annotations
                    .iter()
                    .find(|a| a.id == active.annotation.id)
                    .unwrap()
                    .location_label,
                None
            );
            assert_eq!(
                after_change
                    .annotations
                    .iter()
                    .find(|a| a.id == other_excerpt.annotation.id)
                    .unwrap()
                    .location_label
                    .as_deref(),
                Some("Other · Line 1")
            );

            // Restoring the soft-deleted annotation after content-changing relink returns None.
            let restored = db.restore_annotation(&to_delete.annotation.id).unwrap();
            assert_eq!(restored.annotation.location_label, None);

            (
                doc.id,
                nb.id,
                active.annotation.id,
                to_delete.annotation.id,
                other_excerpt.annotation.id,
            )
        };

        // 3. Reopening the database preserves the cleared labels and the unrelated doc's label.
        let reopened = Database::open(&db_path).unwrap();
        assert_eq!(reopened.get_document(&doc_id).unwrap().title, "revised");
        let graph = reopened.load_notebook_graph(&nb_id).unwrap();
        assert_eq!(
            graph
                .annotations
                .iter()
                .find(|a| a.id == active_id)
                .unwrap()
                .location_label,
            None
        );
        assert_eq!(
            graph
                .annotations
                .iter()
                .find(|a| a.id == deleted_id)
                .unwrap()
                .location_label,
            None
        );
        assert_eq!(
            graph
                .annotations
                .iter()
                .find(|a| a.id == other_ann_id)
                .unwrap()
                .location_label
                .as_deref(),
            Some("Other · Line 1")
        );

        // 4. Stale expected_file_hash is rejected in both create_excerpt and create_annotation.
        let mut reopened_mut = reopened;
        let current_hash = reopened_mut.get_document(&doc_id).unwrap().file_hash;
        assert!(matches!(
            reopened_mut.create_excerpt(&CreateExcerptInput {
                document_id: doc_id.clone(),
                notebook_id: nb_id.clone(),
                anchor: txt_anchor(),
                excerpt_text: Some("stale".to_owned()),
                excerpt_image_png: None,
                color: "#fde047".to_owned(),
                parent_node_id: None,
                pos_x: 0.0,
                pos_y: 0.0,
                location_label: Some("Old chapter · Line 1".to_owned()),
                expected_file_hash: Some("stale-hash".to_owned()),
            }),
            Err(CoreError::InvalidAnchor(_))
        ));
        assert!(matches!(
            reopened_mut.create_annotation(&CreateAnnotationInput {
                document_id: doc_id.clone(),
                notebook_id: nb_id.clone(),
                anchor: txt_anchor(),
                excerpt_text: Some("stale".to_owned()),
                excerpt_image_png: None,
                note: None,
                color: "#fde047".to_owned(),
                style: AnnotationStyle::Highlight,
                location_label: Some("Old chapter · Line 1".to_owned()),
                expected_file_hash: Some("stale-hash".to_owned()),
            }),
            Err(CoreError::InvalidAnchor(_))
        ));
        // Matching expected_file_hash succeeds.
        let fresh = reopened_mut
            .create_excerpt(&CreateExcerptInput {
                document_id: doc_id,
                notebook_id: nb_id,
                anchor: txt_anchor(),
                excerpt_text: Some("fresh".to_owned()),
                excerpt_image_png: None,
                color: "#fde047".to_owned(),
                parent_node_id: None,
                pos_x: 0.0,
                pos_y: 0.0,
                location_label: Some("Revised · Line 1".to_owned()),
                expected_file_hash: Some(current_hash),
            })
            .unwrap();
        assert_eq!(
            fresh.annotation.location_label.as_deref(),
            Some("Revised · Line 1")
        );
    }

    #[test]
    fn create_card_for_annotation_links_existing_highlight_seeds_note_and_validates() {
        let mut db = Database::open_in_memory().unwrap();
        let file = tempfile::Builder::new().suffix(".txt").tempfile().unwrap();
        std::fs::write(file.path(), "The quick brown fox jumps over the lazy dog.").unwrap();
        let doc = db.register_document(file.path()).unwrap();
        let nb = db.create_notebook("Study").unwrap();
        let other_nb = db.create_notebook("Other").unwrap();

        let highlight = db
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
                note: Some("  Key claim\nSecond line  ".to_owned()),
                color: "#fde047".to_owned(),
                style: AnnotationStyle::Highlight,
                location_label: Some("Line 1".to_owned()),
                expected_file_hash: None,
            })
            .unwrap();

        let root = db
            .create_card_for_annotation(&CreateCardForAnnotationInput {
                annotation_id: highlight.id.clone(),
                notebook_id: nb.id.clone(),
                parent_node_id: None,
                pos_x: 10.0,
                pos_y: 20.0,
            })
            .unwrap();
        assert_eq!(root.card.title, "quick brown fox");
        assert_eq!(root.card.markdown_notes, "Key claim\nSecond line");
        assert_eq!(root.card.annotation_ids, vec![highlight.id.clone()]);
        assert_eq!(root.node.card_id, root.card.id);
        assert_eq!(root.node.parent_node_id, None);
        assert_eq!(root.node.pos_x, 10.0);
        assert_eq!(root.node.pos_y, 20.0);
        assert!(root.edge.is_none());

        // No duplicate annotation was created.
        let graph = db.load_notebook_graph(&nb.id).unwrap();
        assert_eq!(graph.annotations.len(), 1);
        assert_eq!(graph.cards.len(), 1);
        assert_eq!(graph.nodes.len(), 1);

        // Promoting an already-linked annotation is rejected without partial writes.
        assert!(matches!(
            db.create_card_for_annotation(&CreateCardForAnnotationInput {
                annotation_id: highlight.id.clone(),
                notebook_id: nb.id.clone(),
                parent_node_id: None,
                pos_x: 0.0,
                pos_y: 0.0,
            }),
            Err(CoreError::InvalidGraph(_))
        ));

        // Promoting an underline under a parent node preserves style and creates the edge.
        let underline = db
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
                note: None,
                color: "#86efac".to_owned(),
                style: AnnotationStyle::Underline,
                location_label: Some("Line 1".to_owned()),
                expected_file_hash: None,
            })
            .unwrap();
        let child = db
            .create_card_for_annotation(&CreateCardForAnnotationInput {
                annotation_id: underline.id.clone(),
                notebook_id: nb.id.clone(),
                parent_node_id: Some(root.node.id.clone()),
                pos_x: 320.0,
                pos_y: 20.0,
            })
            .unwrap();
        assert_eq!(child.card.title, "lazy dog");
        assert_eq!(child.card.markdown_notes, "");
        assert_eq!(child.card.annotation_ids, vec![underline.id.clone()]);
        assert_eq!(
            child.node.parent_node_id.as_deref(),
            Some(root.node.id.as_str())
        );
        let edge = child.edge.expect("parent edge should be created");
        assert_eq!(edge.source_node_id, root.node.id);
        assert_eq!(edge.target_node_id, child.node.id);

        // Validation errors: non-finite coords, missing notebook/annotation, wrong notebook, bad parent.
        let extra = db
            .create_annotation(&CreateAnnotationInput {
                document_id: doc.id.clone(),
                notebook_id: nb.id.clone(),
                anchor: AnchorLocation::Txt {
                    start_byte_offset: 0,
                    end_byte_offset: 3,
                    line_index: 0,
                },
                excerpt_text: Some("The".to_owned()),
                excerpt_image_png: None,
                note: None,
                color: "#fde047".to_owned(),
                style: AnnotationStyle::Highlight,
                location_label: None,
                expected_file_hash: None,
            })
            .unwrap();

        assert!(matches!(
            db.create_card_for_annotation(&CreateCardForAnnotationInput {
                annotation_id: extra.id.clone(),
                notebook_id: nb.id.clone(),
                parent_node_id: None,
                pos_x: f64::NAN,
                pos_y: 0.0,
            }),
            Err(CoreError::InvalidGraph(_))
        ));
        assert!(matches!(
            db.create_card_for_annotation(&CreateCardForAnnotationInput {
                annotation_id: "missing-ann".to_owned(),
                notebook_id: nb.id.clone(),
                parent_node_id: None,
                pos_x: 0.0,
                pos_y: 0.0,
            }),
            Err(CoreError::NotFound {
                entity: "annotation",
                ..
            })
        ));
        assert!(matches!(
            db.create_card_for_annotation(&CreateCardForAnnotationInput {
                annotation_id: extra.id.clone(),
                notebook_id: other_nb.id.clone(),
                parent_node_id: None,
                pos_x: 0.0,
                pos_y: 0.0,
            }),
            Err(CoreError::InvalidGraph(_))
        ));
        assert!(matches!(
            db.create_card_for_annotation(&CreateCardForAnnotationInput {
                annotation_id: extra.id.clone(),
                notebook_id: nb.id.clone(),
                parent_node_id: Some("missing-node".to_owned()),
                pos_x: 0.0,
                pos_y: 0.0,
            }),
            Err(CoreError::NotFound { entity: "node", .. })
        ));

        // Soft-deleted annotation cannot be promoted, and soft-deleting + restoring a
        // promoted highlight preserves its card link (#97/#112).
        db.delete_annotation(&extra.id).unwrap();
        assert!(matches!(
            db.create_card_for_annotation(&CreateCardForAnnotationInput {
                annotation_id: extra.id.clone(),
                notebook_id: nb.id.clone(),
                parent_node_id: None,
                pos_x: 0.0,
                pos_y: 0.0,
            }),
            Err(CoreError::NotFound {
                entity: "annotation",
                ..
            })
        ));

        db.delete_annotation(&highlight.id).unwrap();
        let after_delete = db.load_notebook_graph(&nb.id).unwrap();
        assert!(
            after_delete
                .cards
                .iter()
                .find(|c| c.id == root.card.id)
                .unwrap()
                .annotation_ids
                .is_empty()
        );
        let restored = db.restore_annotation(&highlight.id).unwrap();
        assert_eq!(restored.cards.len(), 1);
        assert_eq!(restored.cards[0].id, root.card.id);
        assert_eq!(restored.cards[0].annotation_ids, vec![highlight.id.clone()]);

        // Deleting the card unlinks the highlight so it can be promoted again later.
        db.delete_card(&root.card.id).unwrap();
        let repromoted = db
            .create_card_for_annotation(&CreateCardForAnnotationInput {
                annotation_id: highlight.id.clone(),
                notebook_id: nb.id.clone(),
                parent_node_id: None,
                pos_x: 40.0,
                pos_y: 50.0,
            })
            .unwrap();
        assert_eq!(repromoted.card.annotation_ids, vec![highlight.id]);
    }

    #[test]
    fn migration_0019_adds_card_origin_and_preserves_existing_cards_as_excerpt() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("legacy_v18.sqlite3");

        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
            for (version, sql) in (1_u32..).zip(&MIGRATIONS[..18]) {
                conn.execute_batch(sql).unwrap();
                conn.pragma_update(None, "user_version", version).unwrap();
            }
            conn.execute(
                "INSERT INTO study_notebooks (id, title) VALUES ('nb-1', 'Study')",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO note_cards (id, notebook_id, title, markdown_notes)
                 VALUES ('card-1', 'nb-1', 'Existing excerpt card', 'notes')",
                [],
            )
            .unwrap();
        }

        let db = Database::open(&db_path).unwrap();
        assert_eq!(db.schema_version().unwrap() as usize, MIGRATIONS.len());
        let graph = db.load_notebook_graph("nb-1").unwrap();
        assert_eq!(graph.cards.len(), 1);
        assert_eq!(graph.cards[0].id, "card-1");
        assert_eq!(graph.cards[0].origin, CardOrigin::Excerpt);
        assert_eq!(graph.cards[0].markdown_notes, "notes");
    }

    #[test]
    fn create_card_creates_own_cards_validates_nests_excerpts_and_survives_relaunch_and_undo() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("own_cards.sqlite3");
        let doc_path = dir.path().join("habits.txt");
        std::fs::write(&doc_path, "Cue, craving, response, reward.").unwrap();

        let (notebook_id, own_card_id, own_node_id, excerpt_node_id) = {
            let mut db = Database::open(&db_path).unwrap();
            let doc = db.register_document(&doc_path).unwrap();
            let nb = db.create_notebook("Habits").unwrap();
            let other_nb = db.create_notebook("Other").unwrap();

            // Validation: blank title, non-finite coords, unknown notebook, unknown/cross-notebook parent.
            assert!(matches!(
                db.create_card(&CreateCardInput {
                    notebook_id: nb.id.clone(),
                    title: "   \n\t  ".to_owned(),
                    parent_node_id: None,
                    pos_x: 0.0,
                    pos_y: 0.0,
                }),
                Err(CoreError::InvalidGraph(_))
            ));
            assert!(matches!(
                db.create_card(&CreateCardInput {
                    notebook_id: nb.id.clone(),
                    title: "Topic".to_owned(),
                    parent_node_id: None,
                    pos_x: f64::NAN,
                    pos_y: 0.0,
                }),
                Err(CoreError::InvalidGraph(_))
            ));
            assert!(matches!(
                db.create_card(&CreateCardInput {
                    notebook_id: "missing-nb".to_owned(),
                    title: "Topic".to_owned(),
                    parent_node_id: None,
                    pos_x: 0.0,
                    pos_y: 0.0,
                }),
                Err(CoreError::NotFound {
                    entity: "notebook",
                    ..
                })
            ));
            assert!(matches!(
                db.create_card(&CreateCardInput {
                    notebook_id: nb.id.clone(),
                    title: "Topic".to_owned(),
                    parent_node_id: Some("missing-node".to_owned()),
                    pos_x: 0.0,
                    pos_y: 0.0,
                }),
                Err(CoreError::NotFound { entity: "node", .. })
            ));

            let other_root = db
                .create_card(&CreateCardInput {
                    notebook_id: other_nb.id.clone(),
                    title: "Foreign root".to_owned(),
                    parent_node_id: None,
                    pos_x: 0.0,
                    pos_y: 0.0,
                })
                .unwrap();
            assert!(matches!(
                db.create_card(&CreateCardInput {
                    notebook_id: nb.id.clone(),
                    title: "Cross-notebook child".to_owned(),
                    parent_node_id: Some(other_root.node.id.clone()),
                    pos_x: 0.0,
                    pos_y: 0.0,
                }),
                Err(CoreError::InvalidGraph(_))
            ));

            // Create a root own card; surrounding whitespace is trimmed.
            let own = db
                .create_card(&CreateCardInput {
                    notebook_id: nb.id.clone(),
                    title: "  Why do habits stick?  ".to_owned(),
                    parent_node_id: None,
                    pos_x: 120.0,
                    pos_y: 80.0,
                })
                .unwrap();
            assert_eq!(own.card.title, "Why do habits stick?");
            assert_eq!(own.card.origin, CardOrigin::Own);
            assert!(own.card.annotation_ids.is_empty());
            assert_eq!(own.node.parent_node_id, None);
            assert_eq!(own.node.pos_x, 120.0);
            assert_eq!(own.node.pos_y, 80.0);
            assert!(own.edge.is_none());

            // Nest both a child own card and an excerpt under the own card.
            let nested_own = db
                .create_card(&CreateCardInput {
                    notebook_id: nb.id.clone(),
                    title: "Loop stages".to_owned(),
                    parent_node_id: Some(own.node.id.clone()),
                    pos_x: 440.0,
                    pos_y: 80.0,
                })
                .unwrap();
            assert_eq!(nested_own.card.origin, CardOrigin::Own);
            assert_eq!(nested_own.node.parent_node_id, Some(own.node.id.clone()));
            let nested_edge = nested_own.edge.as_ref().unwrap();
            assert_eq!(nested_edge.source_node_id, own.node.id);
            assert_eq!(nested_edge.target_node_id, nested_own.node.id);

            let excerpt = db
                .create_excerpt(&CreateExcerptInput {
                    document_id: doc.id,
                    notebook_id: nb.id.clone(),
                    anchor: txt_anchor(),
                    excerpt_text: Some("Cue, craving".to_owned()),
                    excerpt_image_png: None,
                    color: "#fde047".to_owned(),
                    parent_node_id: Some(own.node.id.clone()),
                    pos_x: 440.0,
                    pos_y: 220.0,
                    location_label: None,
                    expected_file_hash: None,
                })
                .unwrap();
            assert_eq!(excerpt.card.origin, CardOrigin::Excerpt);
            assert_eq!(excerpt.node.parent_node_id, Some(own.node.id.clone()));

            // Update notes/tags on the own card, delete it, then restore via Undo.
            db.update_card(
                &own.card.id,
                &CardPatch {
                    title: None,
                    markdown_notes: Some("My synthesis".to_owned()),
                    tags: Some(vec!["habits".to_owned()]),
                },
            )
            .unwrap();
            let deleted = db.delete_card(&own.card.id).unwrap();
            assert_eq!(deleted.rerooted_child_node_ids.len(), 2);

            let restored = db.restore_card(&own.card.id).unwrap();
            assert_eq!(restored.card.origin, CardOrigin::Own);
            assert_eq!(restored.card.markdown_notes, "My synthesis");
            assert_eq!(restored.card.tags, vec!["habits"]);
            assert!(restored.card.annotation_ids.is_empty());
            assert_eq!(restored.reparented_children.len(), 2);
            assert_eq!(restored.edges.len(), 2);

            (nb.id, own.card.id, own.node.id, excerpt.node.id)
        };

        // Reopen database (relaunch): own card keeps origin = Own and its children.
        let reopened = Database::open(&db_path).unwrap();
        let graph = reopened.load_notebook_graph(&notebook_id).unwrap();
        let own_card = graph.cards.iter().find(|c| c.id == own_card_id).unwrap();
        assert_eq!(own_card.origin, CardOrigin::Own);
        assert!(own_card.annotation_ids.is_empty());
        assert_eq!(own_card.markdown_notes, "My synthesis");
        let excerpt_node = graph
            .nodes
            .iter()
            .find(|n| n.id == excerpt_node_id)
            .unwrap();
        assert_eq!(
            excerpt_node.parent_node_id.as_deref(),
            Some(own_node_id.as_str())
        );
    }

    #[test]
    fn migration_0020_adds_edge_undo_snapshots_from_v19() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("legacy_v19.sqlite3");

        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
            for (version, sql) in (1_u32..).zip(&MIGRATIONS[..19]) {
                conn.execute_batch(sql).unwrap();
                conn.pragma_update(None, "user_version", version).unwrap();
            }
        }

        let db = Database::open(&db_path).unwrap();
        assert_eq!(db.schema_version().unwrap() as usize, MIGRATIONS.len());
    }

    #[test]
    fn delete_edge_and_restore_edge_handle_cross_links_nesting_errors_and_relaunch() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("edges.sqlite3");
        let file = dir.path().join("book.txt");
        std::fs::write(&file, "parent child peer").unwrap();

        let (notebook_id, unlinked_edge_id) =
            {
                let mut db = Database::open(&db_path).unwrap();
                let doc = db.register_document(&file).unwrap();
                let nb = db.create_notebook("Study").unwrap();

                let parent = db
                    .create_excerpt(&excerpt_input(&doc.id, &nb.id, None))
                    .unwrap();
                let child = db
                    .create_excerpt(&excerpt_input(&doc.id, &nb.id, Some(&parent.node.id)))
                    .unwrap();
                let peer = db
                    .create_excerpt(&excerpt_input(&doc.id, &nb.id, None))
                    .unwrap();

                // 1. Cross-link delete + restore preserves id/label/endpoints without altering parent_node_id.
                let cross = db
                    .create_edge(&nb.id, &child.node.id, &peer.node.id, Some("supports"))
                    .unwrap();
                let deleted_cross = db.delete_edge(&cross.id).unwrap();
                assert_eq!(deleted_cross.edge_id, cross.id);
                assert_eq!(deleted_cross.unnested_node_id, None);

                let restored_cross = db.restore_edge(&cross.id).unwrap();
                assert_eq!(restored_cross.edge, cross);
                assert_eq!(restored_cross.reparented_node, None);
                assert_eq!(db.restore_edge(&cross.id).unwrap_err().code(), "not_found");

                // 2. Nesting-link delete clears target's parent_node_id; restore brings back both.
                let nesting_edge = child.edge.clone().unwrap();
                let deleted_nesting = db.delete_edge(&nesting_edge.id).unwrap();
                assert_eq!(deleted_nesting.edge_id, nesting_edge.id);
                assert_eq!(
                    deleted_nesting.unnested_node_id.as_deref(),
                    Some(child.node.id.as_str())
                );
                let after_unnest = db.load_notebook_graph(&nb.id).unwrap();
                assert_eq!(
                    after_unnest
                        .nodes
                        .iter()
                        .find(|n| n.id == child.node.id)
                        .unwrap()
                        .parent_node_id,
                    None
                );

                let restored_nesting = db.restore_edge(&nesting_edge.id).unwrap();
                assert_eq!(restored_nesting.edge, nesting_edge);
                assert_eq!(
                    restored_nesting
                        .reparented_node
                        .as_ref()
                        .and_then(|n| n.parent_node_id.as_deref()),
                    Some(parent.node.id.as_str())
                );

                // 3. Re-linking the same endpoints before Undo reuses the existing edge
                //    and consumes the old snapshot without leaving duplicate edges.
                //    3a. Cross-link delete -> re-link -> restore reuses replacement and keeps parent_node_id None.
                db.delete_edge(&cross.id).unwrap();
                let replacement = db
                    .create_edge(&nb.id, &child.node.id, &peer.node.id, None)
                    .unwrap();
                let restored_reused_cross = db.restore_edge(&cross.id).unwrap();
                assert_eq!(restored_reused_cross.edge, replacement);
                assert_eq!(restored_reused_cross.reparented_node, None);
                assert_eq!(db.restore_edge(&cross.id).unwrap_err().code(), "not_found");
                let graph_after_cross = db.load_notebook_graph(&nb.id).unwrap();
                assert_eq!(
                    graph_after_cross
                        .edges
                        .iter()
                        .filter(|e| e.source_node_id == child.node.id
                            && e.target_node_id == peer.node.id)
                        .count(),
                    1
                );
                assert_eq!(
                    graph_after_cross
                        .nodes
                        .iter()
                        .find(|n| n.id == peer.node.id)
                        .unwrap()
                        .parent_node_id,
                    None
                );

                //    3b. Nesting-link delete -> re-link -> restore reuses replacement edge and restores parent_node_id.
                db.delete_edge(&nesting_edge.id).unwrap();
                let replacement_nesting = db
                    .create_edge(&nb.id, &parent.node.id, &child.node.id, None)
                    .unwrap();
                let restored_reused_nesting = db.restore_edge(&nesting_edge.id).unwrap();
                assert_eq!(restored_reused_nesting.edge, replacement_nesting);
                assert_eq!(
                    restored_reused_nesting
                        .reparented_node
                        .as_ref()
                        .and_then(|n| n.parent_node_id.as_deref()),
                    Some(parent.node.id.as_str())
                );
                assert_eq!(
                    db.restore_edge(&nesting_edge.id).unwrap_err().code(),
                    "not_found"
                );
                let graph_after_nesting = db.load_notebook_graph(&nb.id).unwrap();
                assert_eq!(
                    graph_after_nesting
                        .edges
                        .iter()
                        .filter(|e| e.source_node_id == parent.node.id
                            && e.target_node_id == child.node.id)
                        .count(),
                    1
                );
                assert_eq!(
                    graph_after_nesting
                        .nodes
                        .iter()
                        .find(|n| n.id == child.node.id)
                        .unwrap()
                        .parent_node_id
                        .as_deref(),
                    Some(parent.node.id.as_str())
                );

                db.delete_edge(&replacement.id).unwrap();

                // 4. Missing endpoint node returns NotFound on restore.
                db.delete_card(&peer.card.id).unwrap();
                assert!(matches!(
                    db.restore_edge(&replacement.id),
                    Err(CoreError::NotFound { entity: "node", .. })
                ));
                db.restore_card(&peer.card.id).unwrap();

                // Leave `replacement` snapshot un-restored before closing to verify relaunch purge.
                (nb.id, replacement.id)
            };

        let mut reopened = Database::open(&db_path).unwrap();
        let graph = reopened.load_notebook_graph(&notebook_id).unwrap();
        assert_eq!(graph.edges.len(), 1);
        assert_eq!(
            reopened.restore_edge(&unlinked_edge_id).unwrap_err().code(),
            "not_found"
        );
    }

    #[test]
    fn anchor_source_file_hash_migrates_tracks_relink_and_reanchors_safely() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("anchor_drift.sqlite");
        let file_path = dir.path().join("notes.txt");
        let original_bytes = "Line 1\nThe quick brown fox.\n";
        std::fs::write(&file_path, original_bytes).unwrap();

        // 1. Create a v20 database with an annotation and bookmark, then migrate to latest.
        let (doc_id, original_hash, notebook_id, ann_id) = {
            let mut conn = Connection::open(&db_path).unwrap();
            conn.pragma_update(None, "foreign_keys", true).unwrap();
            for (version, sql) in (1_u32..).zip(&MIGRATIONS[..20]) {
                let tx = conn.transaction().unwrap();
                tx.execute_batch(sql).unwrap();
                tx.pragma_update(None, "user_version", version).unwrap();
                tx.commit().unwrap();
            }
            let hash = hash_file(&file_path).unwrap();
            conn.execute(
                "INSERT INTO documents (id, title, file_path, file_hash, format, encoding)
                 VALUES ('doc-1', 'notes', ?1, ?2, 'txt', 'utf-8')",
                params![file_path.to_string_lossy(), hash],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO study_notebooks (id, title) VALUES ('nb-1', 'Study')",
                [],
            )
            .unwrap();
            let anchor_json = serde_json::to_string(&AnchorLocation::Txt {
                start_byte_offset: 7,
                end_byte_offset: 27,
                line_index: 1,
            })
            .unwrap();
            conn.execute(
                "INSERT INTO annotations (id, document_id, notebook_id, anchor_type,
                     anchor_payload_json, excerpt_text, color, style, location_label)
                 VALUES ('ann-1', 'doc-1', 'nb-1', 'txt', ?1, 'The quick brown fox.', '#fde047', 'highlight', 'Line 2')",
                params![anchor_json],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO bookmarks (id, document_id, anchor_type, anchor_payload_json,
                     location_key, label)
                 VALUES ('bm-1', 'doc-1', 'txt', ?1, 'txt:7', 'Line 2 · The quick brown fox.')",
                params![anchor_json],
            )
            .unwrap();
            (
                "doc-1".to_owned(),
                hash,
                "nb-1".to_owned(),
                "ann-1".to_owned(),
            )
        };

        let mut db = Database::open(&db_path).unwrap();
        assert_eq!(db.schema_version().unwrap() as usize, MIGRATIONS.len());

        // 1. Pre-v21 rows stay unknown provenance (`None`) rather than being
        //    blindly trusted as belonging to the current `documents.file_hash` (#181).
        let graph = db.load_notebook_graph(&notebook_id).unwrap();
        assert_eq!(graph.annotations[0].source_file_hash, None);
        let bookmarks = db.list_bookmarks().unwrap();
        assert_eq!(bookmarks[0].source_file_hash, None);

        // 1b. Newly created annotations and bookmarks on v21 stamp the document's current `file_hash`.
        let v21_ann = db
            .create_annotation(&CreateAnnotationInput {
                document_id: doc_id.clone(),
                notebook_id: notebook_id.clone(),
                anchor: AnchorLocation::Txt {
                    start_byte_offset: 0,
                    end_byte_offset: 6,
                    line_index: 0,
                },
                excerpt_text: Some("Line 1".to_owned()),
                excerpt_image_png: None,
                note: None,
                color: "#fde047".to_owned(),
                style: AnnotationStyle::Highlight,
                location_label: Some("Line 1".to_owned()),
                expected_file_hash: Some(original_hash.clone()),
            })
            .unwrap();
        assert_eq!(
            v21_ann.source_file_hash.as_deref(),
            Some(original_hash.as_str())
        );
        let v21_bm = db
            .create_bookmark(&CreateBookmarkInput {
                document_id: doc_id.clone(),
                anchor: AnchorLocation::Txt {
                    start_byte_offset: 0,
                    end_byte_offset: 6,
                    line_index: 0,
                },
                label: Some("Line 1 · Line 1".to_owned()),
                expected_file_hash: None,
            })
            .unwrap();
        assert_eq!(
            v21_bm.source_file_hash.as_deref(),
            Some(original_hash.as_str())
        );

        // 2. Content-changing relink updates document.file_hash while preserving
        //    both known (`Some(A)`) and unknown (`None`) anchor source hashes.
        std::fs::write(&file_path, "Preface added.\nLine 1\nThe quick brown fox.\n").unwrap();
        let relinked = db.relink_document(&doc_id, &file_path).unwrap();
        assert!(relinked.content_changed);
        let new_hash = relinked.document.file_hash.clone();
        assert_ne!(new_hash, original_hash);

        let after_relink = db.load_notebook_graph(&notebook_id).unwrap();
        let legacy_ann = after_relink
            .annotations
            .iter()
            .find(|a| a.id == ann_id)
            .unwrap();
        let stamped_ann = after_relink
            .annotations
            .iter()
            .find(|a| a.id == v21_ann.id)
            .unwrap();
        assert_eq!(legacy_ann.source_file_hash, None);
        assert_eq!(
            stamped_ann.source_file_hash.as_deref(),
            Some(original_hash.as_str()),
            "relinking to changed bytes preserves each annotation's original source_file_hash"
        );
        let bookmarks_after_relink = db.list_bookmarks().unwrap();
        assert_eq!(
            bookmarks_after_relink
                .iter()
                .find(|b| b.id == "bm-1")
                .unwrap()
                .source_file_hash,
            None
        );
        assert_eq!(
            bookmarks_after_relink
                .iter()
                .find(|b| b.id == v21_bm.id)
                .unwrap()
                .source_file_hash
                .as_deref(),
            Some(original_hash.as_str())
        );

        // 3. Stale expected_file_hash and blank excerpt_text are rejected on reanchor_annotation.
        let shifted_anchor = AnchorLocation::Txt {
            start_byte_offset: 22,
            end_byte_offset: 42,
            line_index: 2,
        };
        assert_eq!(
            db.reanchor_annotation(&ReanchorAnnotationInput {
                annotation_id: ann_id.clone(),
                anchor: shifted_anchor.clone(),
                location_label: Some("Line 3".to_owned()),
                expected_file_hash: original_hash.clone(),
                excerpt_text: None,
            })
            .unwrap_err()
            .code(),
            "invalid_anchor"
        );
        assert_eq!(
            db.reanchor_annotation(&ReanchorAnnotationInput {
                annotation_id: ann_id.clone(),
                anchor: shifted_anchor.clone(),
                location_label: Some("Line 3".to_owned()),
                expected_file_hash: new_hash.clone(),
                excerpt_text: Some("   ".to_owned()),
            })
            .unwrap_err()
            .code(),
            "invalid_anchor"
        );

        // 4. Valid reanchor updates anchor, location_label, source_file_hash, and optional excerpt_text.
        let reanchored = db
            .reanchor_annotation(&ReanchorAnnotationInput {
                annotation_id: ann_id.clone(),
                anchor: shifted_anchor.clone(),
                location_label: Some("Line 3".to_owned()),
                expected_file_hash: new_hash.clone(),
                excerpt_text: Some("The Quick Brown Fox.".to_owned()),
            })
            .unwrap();
        assert_eq!(reanchored.anchor, shifted_anchor);
        assert_eq!(reanchored.location_label.as_deref(), Some("Line 3"));
        assert_eq!(
            reanchored.excerpt_text.as_deref(),
            Some("The Quick Brown Fox.")
        );
        assert_eq!(
            reanchored.source_file_hash.as_deref(),
            Some(new_hash.as_str())
        );

        // 5. Creating a new bookmark at the same location_key on file B must not
        //    overwrite file A's bookmark, stale cross-version bookmark writes carrying
        //    file A's expected_file_hash must be rejected inside the transaction, and
        //    deleting + restoring a drifted bookmark preserves its original id and hash.
        assert_eq!(
            db.create_bookmark(&CreateBookmarkInput {
                document_id: doc_id.clone(),
                anchor: AnchorLocation::Txt {
                    start_byte_offset: 0,
                    end_byte_offset: 6,
                    line_index: 0,
                },
                label: Some("Line 1 · Stale from A".to_owned()),
                expected_file_hash: Some(original_hash.clone()),
            })
            .unwrap_err()
            .code(),
            "invalid_anchor"
        );
        assert!(
            !db.list_bookmarks()
                .unwrap()
                .iter()
                .any(|b| b.label == "Line 1 · Stale from A"),
            "stale cross-version bookmark write must not be persisted under B's hash"
        );

        let bm_on_b = db
            .create_bookmark(&CreateBookmarkInput {
                document_id: doc_id.clone(),
                anchor: AnchorLocation::Txt {
                    start_byte_offset: 0,
                    end_byte_offset: 6,
                    line_index: 0,
                },
                label: Some("Line 1 · Preface added.".to_owned()),
                expected_file_hash: Some(new_hash.clone()),
            })
            .unwrap();
        assert_ne!(bm_on_b.id, v21_bm.id);
        assert_eq!(bm_on_b.source_file_hash.as_deref(), Some(new_hash.as_str()));
        assert_eq!(db.list_bookmarks().unwrap().len(), 3);

        // LAN export and catalog count on file B must ONLY include bookmarks verified
        // against file B's hash (excluding both A's old bookmark and legacy `None` bm-1).
        let catalog = db.export_catalog_books().unwrap();
        assert_eq!(catalog[0].bookmark_count, 1);
        let exported = db.export_document_bookmarks(&doc_id).unwrap();
        assert_eq!(exported.len(), 1);
        assert_eq!(exported[0].label, "Line 1 · Preface added.");

        // Soft-delete and restore A's drifted bookmark: keeps its original id and hashA!
        db.delete_bookmark(&v21_bm.id).unwrap();
        assert!(
            !db.list_bookmarks()
                .unwrap()
                .iter()
                .any(|b| b.id == v21_bm.id)
        );
        let restored_bm = db.restore_bookmark(&v21_bm.id).unwrap();
        assert_eq!(restored_bm.id, v21_bm.id);
        assert_eq!(
            restored_bm.source_file_hash.as_deref(),
            Some(original_hash.as_str())
        );
        assert_eq!(restored_bm.label, "Line 1 · Line 1");

        // Soft-delete and restore legacy `None` bookmark: keeps `source_file_hash == None`!
        db.delete_bookmark("bm-1").unwrap();
        let restored_legacy = db.restore_bookmark("bm-1").unwrap();
        assert_eq!(restored_legacy.id, "bm-1");
        assert_eq!(restored_legacy.source_file_hash, None);

        // Same-version same-location conflict on Undo preserves the newly created live
        // bookmark instead of hard-deleting it, and keeps the deleted bookmark recoverable
        // once the conflicting bookmark is removed (#181).
        db.delete_bookmark(&bm_on_b.id).unwrap();
        let replacement_on_b = db
            .create_bookmark(&CreateBookmarkInput {
                document_id: doc_id.clone(),
                anchor: AnchorLocation::Txt {
                    start_byte_offset: 0,
                    end_byte_offset: 6,
                    line_index: 0,
                },
                label: Some("Line 1 · Replacement on B".to_owned()),
                expected_file_hash: None,
            })
            .unwrap();
        assert_ne!(replacement_on_b.id, bm_on_b.id);
        assert_eq!(
            db.restore_bookmark(&bm_on_b.id).unwrap_err().code(),
            "invalid_graph"
        );
        // The newly created live bookmark on B is still intact!
        assert!(
            db.list_bookmarks()
                .unwrap()
                .iter()
                .any(|b| b.id == replacement_on_b.id && b.label == "Line 1 · Replacement on B")
        );
        // Removing the conflicting B bookmark allows retrying Undo to recover bm_on_b.
        db.delete_bookmark(&replacement_on_b.id).unwrap();
        let recovered_b = db.restore_bookmark(&bm_on_b.id).unwrap();
        assert_eq!(recovered_b.id, bm_on_b.id);
        assert_eq!(recovered_b.label, "Line 1 · Preface added.");
        assert_eq!(
            recovered_b.source_file_hash.as_deref(),
            Some(new_hash.as_str())
        );

        // 6. Relinking back to original bytes restores document.file_hash == original_hash
        //    so A's bookmark is intact and exportable again while B's is excluded.
        std::fs::write(&file_path, original_bytes).unwrap();
        let restored_relink = db.relink_document(&doc_id, &file_path).unwrap();
        assert_eq!(restored_relink.document.file_hash, original_hash);
        let catalog_back_on_a = db.export_catalog_books().unwrap();
        assert_eq!(catalog_back_on_a[0].bookmark_count, 1);
        let exported_back_on_a = db.export_document_bookmarks(&doc_id).unwrap();
        assert_eq!(exported_back_on_a.len(), 1);
        assert_eq!(exported_back_on_a[0].label, "Line 1 · Line 1");
    }

    #[test]
    fn v20_database_already_relinked_a_to_b_keeps_unknown_provenance_on_upgrade() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("v20-relinked.sqlite3");
        let file_path = dir.path().join("doc.txt");
        let bytes_a = "alpha\n";
        let bytes_b = "other\n";
        std::fs::write(&file_path, bytes_a).unwrap();
        let hash_a = hash_file(&file_path).unwrap();
        // Simulate pre-v21 app relinking document from A -> B before migration 0021.
        std::fs::write(&file_path, bytes_b).unwrap();
        let hash_b = hash_file(&file_path).unwrap();
        assert_ne!(hash_a, hash_b);

        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
            for (index, sql) in MIGRATIONS.iter().take(20).enumerate() {
                conn.execute_batch(sql).unwrap();
                conn.pragma_update(None, "user_version", (index + 1) as i64)
                    .unwrap();
            }
            conn.execute(
                "INSERT INTO documents (id, title, file_path, file_hash, format, encoding)
                 VALUES ('doc-1', 'doc', ?1, ?2, 'txt', 'utf-8')",
                params![file_path.to_string_lossy(), hash_b],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO study_notebooks (id, title) VALUES ('nb-1', 'Study')",
                [],
            )
            .unwrap();
            let anchor_json = serde_json::to_string(&AnchorLocation::Txt {
                start_byte_offset: 0,
                end_byte_offset: 5,
                line_index: 0,
            })
            .unwrap();
            conn.execute(
                "INSERT INTO annotations (id, document_id, notebook_id, anchor_type,
                     anchor_payload_json, excerpt_text, color, style)
                 VALUES ('ann-1', 'doc-1', 'nb-1', 'txt', ?1, 'alpha', '#fde047', 'highlight')",
                params![anchor_json],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO bookmarks (id, document_id, anchor_type, anchor_payload_json,
                     location_key, label)
                 VALUES ('bm-1', 'doc-1', 'txt', ?1, 'txt:0', 'Line 1 · alpha')",
                params![anchor_json],
            )
            .unwrap();
        }

        let mut db = Database::open(&db_path).unwrap();
        let graph = db.load_notebook_graph("nb-1").unwrap();
        assert_eq!(
            graph.annotations[0].source_file_hash, None,
            "v20 annotation from A must NOT be backfilled with B's hash"
        );
        let bookmarks = db.list_bookmarks().unwrap();
        assert_eq!(
            bookmarks[0].source_file_hash, None,
            "v20 bookmark from A must NOT be backfilled with B's hash"
        );
        // Unknown-provenance bookmark is also excluded from LAN export for B.
        assert_eq!(db.export_catalog_books().unwrap()[0].bookmark_count, 0);
        assert!(db.export_document_bookmarks("doc-1").unwrap().is_empty());

        // Relinking back to A preserves unknown provenance without stamping B.
        std::fs::write(&file_path, bytes_a).unwrap();
        let relinked_back = db.relink_document("doc-1", &file_path).unwrap();
        assert_eq!(relinked_back.document.file_hash, hash_a);
        assert_eq!(
            db.load_notebook_graph("nb-1").unwrap().annotations[0].source_file_hash,
            None
        );
        assert_eq!(db.list_bookmarks().unwrap()[0].source_file_hash, None);
    }

    /// Issue #214: re-registering a known path whose bytes changed in place must
    /// return the existing document with its stored hash intact (no duplicate),
    /// so source verification reports `Changed` and `relink_document` preserves
    /// all annotations, bookmarks, and cards.
    #[test]
    fn registering_known_path_with_changed_bytes_reuses_document_and_preserves_hash() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = Database::open(&dir.path().join("reopen-edited.sqlite3")).unwrap();
        let notes = dir.path().join("notes.md");
        std::fs::write(&notes, "# Lecture 1\n\nOriginal paragraph.\n").unwrap();

        let original = db.register_document(&notes).unwrap();
        let notebook = db.create_notebook("Study").unwrap();
        let excerpt = db
            .create_excerpt(&excerpt_input(&original.id, &notebook.id, None))
            .unwrap();
        let bookmark = db
            .create_bookmark(&CreateBookmarkInput {
                document_id: original.id.clone(),
                anchor: txt_anchor(),
                label: Some("Line 1".to_owned()),
                expected_file_hash: Some(original.file_hash.clone()),
            })
            .unwrap();

        // Edit the file in place (same path, new bytes).
        std::fs::write(
            &notes,
            "# Lecture 1\n\nEdited paragraph with extra notes.\n",
        )
        .unwrap();

        let reopened = db.register_document(&notes).unwrap();
        assert_eq!(reopened.id, original.id);
        assert_eq!(
            reopened.file_hash, original.file_hash,
            "stored hash must stay unchanged so source verification shows the recovery screen"
        );
        assert_eq!(db.list_documents().unwrap().len(), 1);

        let status = db.verify_document_source(&original.id).unwrap();
        assert_eq!(status.state, DocumentSourceState::Changed);

        // Confirming in-place relink updates the hash and keeps all user records.
        let relinked = db.relink_document(&original.id, &notes).unwrap();
        assert!(relinked.content_changed);
        assert_eq!(relinked.removed_document_id, None);
        assert_eq!(relinked.previous_file_hash, original.file_hash);
        assert_eq!(
            Some(relinked.document.file_hash.as_str()),
            status.current_file_hash.as_deref()
        );
        let graph = db.load_notebook_graph(&notebook.id).unwrap();
        assert_eq!(graph.annotations.len(), 1);
        assert_eq!(graph.annotations[0].id, excerpt.annotation.id);
        assert_eq!(graph.cards.len(), 1);
        assert_eq!(db.list_bookmarks().unwrap()[0].id, bookmark.id);
    }

    /// Issue #214: when a library already has a colliding document on relink,
    /// an empty duplicate (no highlights, bookmarks, or cards) is removed in the
    /// same transaction, whereas a duplicate holding any records (including
    /// soft-deleted undoable rows) is never removed and reports which entry
    /// holds the file.
    #[test]
    fn relink_collision_removes_empty_duplicate_and_rejects_duplicate_with_records() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = Database::open(&dir.path().join("relink-collision.sqlite3")).unwrap();
        let notes = dir.path().join("notes.md");
        std::fs::write(&notes, "version one").unwrap();

        let original = db.register_document(&notes).unwrap();
        let notebook = db.create_notebook("Study").unwrap();
        let excerpt = db
            .create_excerpt(&excerpt_input(&original.id, &notebook.id, None))
            .unwrap();

        // 1. Seed a pre-fix empty duplicate at the same path holding v2's hash
        //    (and also add a bookmark on `original` to verify all record types).
        let bookmark = db
            .create_bookmark(&CreateBookmarkInput {
                document_id: original.id.clone(),
                anchor: txt_anchor(),
                label: Some("Keep bookmark".to_owned()),
                expected_file_hash: Some(original.file_hash.clone()),
            })
            .unwrap();
        std::fs::write(&notes, "version two").unwrap();
        let hash_v2 = hash_file(&notes).unwrap();
        db.conn
            .execute(
                "INSERT INTO documents (id, title, file_path, file_hash, format, encoding)
                 VALUES ('empty-dup', 'notes', ?1, ?2, 'txt', 'utf-8')",
                params![notes.to_string_lossy(), hash_v2],
            )
            .unwrap();
        assert_eq!(db.list_documents().unwrap().len(), 2);

        // Blocker #1: registering again from a pre-fix legacy DB must select
        // the annotated/bookmarked original (keeping its old hash) instead of
        // opening the empty duplicate as `Ok`.
        let picked = db.register_document(&notes).unwrap();
        assert_eq!(picked.id, original.id);
        assert_eq!(picked.file_hash, original.file_hash);
        assert_eq!(
            db.verify_document_source(&original.id).unwrap().state,
            DocumentSourceState::Changed
        );

        // "Use updated file" on the original removes the same-source empty duplicate atomically.
        let relinked = db.confirm_relink_in_place(&original.id).unwrap();
        assert!(relinked.content_changed);
        assert_eq!(relinked.document.id, original.id);
        assert_eq!(relinked.document.file_hash, hash_v2);
        assert_eq!(relinked.removed_document_id.as_deref(), Some("empty-dup"));
        assert_eq!(db.list_documents().unwrap().len(), 1);
        let graph = db.load_notebook_graph(&notebook.id).unwrap();
        assert_eq!(graph.annotations[0].id, excerpt.annotation.id);
        assert_eq!(graph.cards.len(), 1);
        assert_eq!(db.list_bookmarks().unwrap()[0].id, bookmark.id);

        // 2. Relinking to a different independent file (even if empty) NEVER deletes it.
        let independent_empty = dir.path().join("independent-empty.md");
        std::fs::write(&independent_empty, "version three-empty").unwrap();
        let empty_independent_doc = db.register_document(&independent_empty).unwrap();
        let indep_err = db
            .relink_document(&original.id, &independent_empty)
            .unwrap_err();
        match indep_err {
            CoreError::InvalidGraph(message) => {
                assert!(
                    message.contains("independent-empty"),
                    "error must name which entry holds the file: {message}"
                );
            }
            other => panic!("expected InvalidGraph, got {other:?}"),
        }
        assert!(db.get_document(&empty_independent_doc.id).is_ok());

        // 3. Same-source duplicate holding its own highlight is NEVER removed and names the entry.
        std::fs::write(&notes, "version three").unwrap();
        let hash_v3 = hash_file(&notes).unwrap();
        db.conn
            .execute(
                "INSERT INTO documents (id, title, file_path, file_hash, format, encoding)
                 VALUES ('annotated-dup', 'notes-annotated', ?1, ?2, 'txt', 'utf-8')",
                params![notes.to_string_lossy(), hash_v3],
            )
            .unwrap();
        db.create_annotation(&CreateAnnotationInput {
            document_id: "annotated-dup".to_owned(),
            notebook_id: notebook.id.clone(),
            anchor: txt_anchor(),
            excerpt_text: Some("version".to_owned()),
            excerpt_image_png: None,
            note: None,
            color: "#fde047".to_owned(),
            style: AnnotationStyle::Highlight,
            location_label: None,
            expected_file_hash: None,
        })
        .unwrap();

        let err = db.confirm_relink_in_place(&original.id).unwrap_err();
        match err {
            CoreError::InvalidGraph(message) => {
                assert!(
                    message.contains("notes-annotated"),
                    "error must name which entry holds the file: {message}"
                );
            }
            other => panic!("expected InvalidGraph, got {other:?}"),
        }
        assert!(db.get_document("annotated-dup").is_ok());
        assert_eq!(db.get_document(&original.id).unwrap().file_hash, hash_v2);

        // 4. Soft-deleted (undoable) highlight on a same-source duplicate also protects it.
        std::fs::write(&notes, "version four").unwrap();
        let hash_v4 = hash_file(&notes).unwrap();
        db.conn
            .execute(
                "INSERT INTO documents (id, title, file_path, file_hash, format, encoding)
                 VALUES ('soft-dup', 'notes-undoable', ?1, ?2, 'txt', 'utf-8')",
                params![notes.to_string_lossy(), hash_v4],
            )
            .unwrap();
        let ann = db
            .create_annotation(&CreateAnnotationInput {
                document_id: "soft-dup".to_owned(),
                notebook_id: notebook.id.clone(),
                anchor: txt_anchor(),
                excerpt_text: Some("version".to_owned()),
                excerpt_image_png: None,
                note: None,
                color: "#fde047".to_owned(),
                style: AnnotationStyle::Highlight,
                location_label: None,
                expected_file_hash: None,
            })
            .unwrap();
        db.delete_annotation(&ann.id).unwrap();

        let soft_err = db.confirm_relink_in_place(&original.id).unwrap_err();
        assert!(matches!(soft_err, CoreError::InvalidGraph(_)));
        assert!(db.get_document("soft-dup").is_ok());

        // 5. Same-source duplicate holding a bookmark is also protected.
        std::fs::write(&notes, "version five").unwrap();
        let hash_v5 = hash_file(&notes).unwrap();
        db.conn
            .execute(
                "INSERT INTO documents (id, title, file_path, file_hash, format, encoding)
                 VALUES ('bm-dup', 'notes-bookmarked', ?1, ?2, 'txt', 'utf-8')",
                params![notes.to_string_lossy(), hash_v5],
            )
            .unwrap();
        db.create_bookmark(&CreateBookmarkInput {
            document_id: "bm-dup".to_owned(),
            anchor: txt_anchor(),
            label: Some("Saved place".to_owned()),
            expected_file_hash: None,
        })
        .unwrap();
        let bm_err = db.confirm_relink_in_place(&original.id).unwrap_err();
        assert!(matches!(bm_err, CoreError::InvalidGraph(_)));
        assert!(db.get_document("bm-dup").is_ok());

        // 6. PDF layout protection:
        //    (a) Independent PDF `b.pdf` with saved 90° rotation is NEVER deleted when relinking `a.pdf` to `b.pdf`.
        let pdf_a = dir.path().join("a.pdf");
        let pdf_b = dir.path().join("b.pdf");
        std::fs::write(&pdf_a, b"%PDF-1.4\npdf-a").unwrap();
        std::fs::write(&pdf_b, b"%PDF-1.4\npdf-b").unwrap();
        let doc_a = db.register_document(&pdf_a).unwrap();
        let doc_b = db.register_document(&pdf_b).unwrap();
        let rotated_layout = PdfLayout {
            rotation: 90,
            ..PdfLayout::default()
        };
        db.save_pdf_layout(&doc_b.id, &rotated_layout).unwrap();

        let pdf_err = db.relink_document(&doc_a.id, &pdf_b).unwrap_err();
        assert!(matches!(pdf_err, CoreError::InvalidGraph(_)));
        assert_eq!(db.get_document(&doc_b.id).unwrap().id, doc_b.id);
        assert_eq!(db.get_pdf_layout(&doc_b.id).unwrap(), rotated_layout);
        assert_eq!(
            db.get_document(&doc_a.id).unwrap().file_hash,
            doc_a.file_hash
        );

        //    (b) Same-source PDF duplicate with identical layout auto-recovers without prompting.
        let pdf_a_bm = db
            .create_bookmark(&CreateBookmarkInput {
                document_id: doc_a.id.clone(),
                anchor: AnchorLocation::Pdf {
                    page_index: 0,
                    rects: vec![NormalizedRect {
                        x: 0.1,
                        y: 0.1,
                        width: 0.2,
                        height: 0.05,
                    }],
                    page_spans: None,
                },
                label: Some("Page 1".to_owned()),
                expected_file_hash: Some(doc_a.file_hash.clone()),
            })
            .unwrap();
        let default_a_layout = db.get_pdf_layout(&doc_a.id).unwrap();
        assert_eq!(default_a_layout, PdfLayout::default());

        std::fs::write(&pdf_a, b"%PDF-1.4\npdf-a-v2-same-layout").unwrap();
        let hash_a_v2 = hash_file(&pdf_a).unwrap();
        db.conn
            .execute(
                "INSERT INTO documents (id, title, file_path, file_hash, format, encoding)
                 VALUES ('pdf-a-same-layout-dup', 'a', ?1, ?2, 'pdf', 'utf-8')",
                params![pdf_a.to_string_lossy(), hash_a_v2],
            )
            .unwrap();
        let _ = db
            .save_pdf_layout("pdf-a-same-layout-dup", &PdfLayout::default())
            .unwrap();
        let same_layout_recovered = db.confirm_relink_in_place(&doc_a.id).unwrap();
        assert_eq!(same_layout_recovered.layout_conflict, None);
        assert_eq!(
            same_layout_recovered.removed_document_id.as_deref(),
            Some("pdf-a-same-layout-dup")
        );
        assert_eq!(same_layout_recovered.document.file_hash, hash_a_v2);

        //    (c) Timing 1 (formerly false block): `c.pdf` saves two-page -> legacy duplicate
        //        inherits two-page -> later `c.pdf` saves 90° rotation (moving `c.pdf`'s rowid
        //        after the duplicate). Reopening still selects `doc_a` (`Changed`); confirming
        //        without a layout choice pauses with `layout_conflict` (leaving both records &
        //        layouts intact on cancel), and choosing `KeepOriginal` atomically merges while
        //        keeping `doc_a`'s ID, bookmark, and default layout.
        let pdf_c = dir.path().join("c.pdf");
        std::fs::write(&pdf_c, b"%PDF-1.4\npdf-c").unwrap();
        let doc_c = db.register_document(&pdf_c).unwrap();
        let two_page_layout = PdfLayout {
            display_mode: PdfDisplayMode::TwoPage,
            ..PdfLayout::default()
        };
        db.save_pdf_layout(&doc_c.id, &two_page_layout).unwrap();

        std::fs::write(&pdf_a, b"%PDF-1.4\npdf-a-v3").unwrap();
        let hash_a_v3 = hash_file(&pdf_a).unwrap();
        db.conn
            .execute(
                "INSERT INTO documents (id, title, file_path, file_hash, format, encoding)
                 VALUES ('pdf-a-inherited-dup', 'a', ?1, ?2, 'pdf', 'utf-8')",
                params![pdf_a.to_string_lossy(), hash_a_v3],
            )
            .unwrap();
        assert_eq!(
            db.get_pdf_layout("pdf-a-inherited-dup").unwrap(),
            two_page_layout
        );
        // Now rotate `doc_c`, moving its rowid AFTER `pdf-a-inherited-dup`.
        let c_rotated = PdfLayout {
            display_mode: PdfDisplayMode::TwoPage,
            rotation: 90,
            ..PdfLayout::default()
        };
        db.save_pdf_layout(&doc_c.id, &c_rotated).unwrap();

        // Reopening `a.pdf` selects the bookmarked original (keeping old hash) -> `Changed`.
        let reopened_pdf_a = db.register_document(&pdf_a).unwrap();
        assert_eq!(reopened_pdf_a.id, doc_a.id);
        assert_eq!(reopened_pdf_a.file_hash, hash_a_v2);
        assert_eq!(
            db.verify_document_source(&doc_a.id).unwrap().state,
            DocumentSourceState::Changed
        );

        // First call without a choice pauses cleanly without modifying DB (cancel preserves both).
        let paused = db.confirm_relink_in_place(&doc_a.id).unwrap();
        let conflict = paused
            .layout_conflict
            .expect("differing duplicate PDF layout must ask the reader to choose");
        assert_eq!(conflict.duplicate_document_id, "pdf-a-inherited-dup");
        assert_eq!(conflict.original_layout, PdfLayout::default());
        assert_eq!(conflict.duplicate_layout, two_page_layout);
        assert_eq!(db.get_document(&doc_a.id).unwrap().file_hash, hash_a_v2);
        assert!(db.get_document("pdf-a-inherited-dup").is_ok());
        assert_eq!(
            db.get_pdf_layout("pdf-a-inherited-dup").unwrap(),
            two_page_layout
        );

        // Choosing `KeepOriginal` bound to the shown conflict snapshot commits atomically,
        // removes the duplicate, and preserves bookmark & default layout.
        let kept_original = db
            .confirm_relink_in_place_with_layout_resolution(
                &doc_a.id,
                Some(&DuplicatePdfLayoutResolution {
                    choice: DuplicatePdfLayoutChoice::KeepOriginal,
                    original_file_hash: conflict.original_file_hash.clone(),
                    target_file_hash: conflict.target_file_hash.clone(),
                    duplicate_document_id: conflict.duplicate_document_id.clone(),
                    original_layout: conflict.original_layout.clone(),
                    duplicate_layout: conflict.duplicate_layout.clone(),
                }),
            )
            .unwrap();
        assert_eq!(kept_original.layout_conflict, None);
        assert_eq!(kept_original.document.id, doc_a.id);
        assert_eq!(kept_original.document.file_hash, hash_a_v3);
        assert_eq!(
            kept_original.removed_document_id.as_deref(),
            Some("pdf-a-inherited-dup")
        );
        assert_eq!(
            kept_original.resolved_pdf_layout,
            Some(PdfLayout::default())
        );
        assert_eq!(db.get_pdf_layout(&doc_a.id).unwrap(), PdfLayout::default());
        assert!(db.get_document("pdf-a-inherited-dup").is_err());
        assert!(
            db.list_bookmarks()
                .unwrap()
                .iter()
                .any(|b| b.id == pdf_a_bm.id)
        );

        //    (d) Timing 2 (formerly false delete): legacy duplicate first opens with default layout,
        //        then `c.pdf` is switched to two-page, and the user manually switches the duplicate
        //        to two-page as well. Relink must NOT silently delete the duplicate; choosing
        //        `KeepDuplicate` updates `doc_a`'s layout to two-page, removes the duplicate, and
        //        preserves `doc_a`'s ID and bookmark.
        std::fs::write(&pdf_a, b"%PDF-1.4\npdf-a-v4").unwrap();
        let hash_a_v4 = hash_file(&pdf_a).unwrap();
        db.conn
            .execute(
                "INSERT INTO documents (id, title, file_path, file_hash, format, encoding)
                 VALUES ('pdf-a-manual-twopage-dup', 'a', ?1, ?2, 'pdf', 'utf-8')",
                params![pdf_a.to_string_lossy(), hash_a_v4],
            )
            .unwrap();
        db.save_pdf_layout("pdf-a-manual-twopage-dup", &PdfLayout::default())
            .unwrap();
        db.save_pdf_layout(&doc_c.id, &two_page_layout).unwrap();
        db.save_pdf_layout("pdf-a-manual-twopage-dup", &two_page_layout)
            .unwrap();

        let reopened_manual = db.register_document(&pdf_a).unwrap();
        assert_eq!(reopened_manual.id, doc_a.id);
        assert_eq!(reopened_manual.file_hash, hash_a_v3);

        // Without choice -> pauses instead of silently deleting the manually saved two-page layout!
        let paused_manual = db.confirm_relink_in_place(&doc_a.id).unwrap();
        let manual_conflict = paused_manual
            .layout_conflict
            .expect("manually saved two-page duplicate must not be silently deleted");
        assert_eq!(
            manual_conflict.duplicate_document_id,
            "pdf-a-manual-twopage-dup"
        );
        assert_eq!(manual_conflict.original_layout, PdfLayout::default());
        assert_eq!(manual_conflict.duplicate_layout, two_page_layout);
        assert!(db.get_document("pdf-a-manual-twopage-dup").is_ok());

        // Choosing `KeepDuplicate` bound to the shown conflict snapshot applies two-page
        // to `doc_a`, removes the duplicate, and preserves ID & bookmark.
        let kept_duplicate = db
            .confirm_relink_in_place_with_layout_resolution(
                &doc_a.id,
                Some(&DuplicatePdfLayoutResolution {
                    choice: DuplicatePdfLayoutChoice::KeepDuplicate,
                    original_file_hash: manual_conflict.original_file_hash.clone(),
                    target_file_hash: manual_conflict.target_file_hash.clone(),
                    duplicate_document_id: manual_conflict.duplicate_document_id.clone(),
                    original_layout: manual_conflict.original_layout.clone(),
                    duplicate_layout: manual_conflict.duplicate_layout.clone(),
                }),
            )
            .unwrap();
        assert_eq!(kept_duplicate.layout_conflict, None);
        assert_eq!(kept_duplicate.document.id, doc_a.id);
        assert_eq!(kept_duplicate.document.file_hash, hash_a_v4);
        assert_eq!(
            kept_duplicate.removed_document_id.as_deref(),
            Some("pdf-a-manual-twopage-dup")
        );
        assert_eq!(
            kept_duplicate.resolved_pdf_layout.as_ref(),
            Some(&two_page_layout)
        );
        assert_eq!(db.get_pdf_layout(&doc_a.id).unwrap(), two_page_layout);
        assert!(db.get_document("pdf-a-manual-twopage-dup").is_err());
        assert!(
            db.list_bookmarks()
                .unwrap()
                .iter()
                .any(|b| b.id == pdf_a_bm.id)
        );
    }

    /// Issue #214: confirming a PDF layout conflict is bound to the exact conflict
    /// snapshot shown in the dialog (original hash, target hash, duplicate ID, and
    /// both layouts) and re-checked inside the same transaction so a stale choice
    /// can never delete another duplicate or apply an unseen layout.
    #[test]
    fn relink_pdf_layout_resolution_rejects_stale_conflict_snapshot_without_writes() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("stale-conflict.sqlite3");
        let mut db = Database::open(&db_path).unwrap();

        let paper = dir.path().join("paper.pdf");
        std::fs::write(&paper, b"%PDF-1.4\nversion-a").unwrap();
        let original = db.register_document(&paper).unwrap();
        let hash_a = original.file_hash.clone();
        let bookmark = db
            .create_bookmark(&CreateBookmarkInput {
                document_id: original.id.clone(),
                anchor: AnchorLocation::Pdf {
                    page_index: 0,
                    rects: vec![NormalizedRect {
                        x: 0.1,
                        y: 0.1,
                        width: 0.2,
                        height: 0.05,
                    }],
                    page_spans: None,
                },
                label: Some("Original Page 1".to_owned()),
                expected_file_hash: None,
            })
            .unwrap();

        // Seed two legacy empty duplicates at the same path with distinct hashes & layouts:
        // B has two-page layout; C has 90° rotation.
        std::fs::write(&paper, b"%PDF-1.4\nversion-b").unwrap();
        let hash_b = hash_file(&paper).unwrap();
        std::fs::write(&paper, b"%PDF-1.4\nversion-c").unwrap();
        let hash_c = hash_file(&paper).unwrap();

        let layout_b = PdfLayout {
            display_mode: PdfDisplayMode::TwoPage,
            ..PdfLayout::default()
        };
        let layout_c = PdfLayout {
            rotation: 90,
            ..PdfLayout::default()
        };
        db.conn
            .execute(
                "INSERT INTO documents (id, title, file_path, file_hash, format, encoding)
                 VALUES ('dup-b', 'paper', ?1, ?2, 'pdf', 'utf-8')",
                params![paper.to_string_lossy(), hash_b],
            )
            .unwrap();
        db.save_pdf_layout("dup-b", &layout_b).unwrap();
        db.conn
            .execute(
                "INSERT INTO documents (id, title, file_path, file_hash, format, encoding)
                 VALUES ('dup-c', 'paper', ?1, ?2, 'pdf', 'utf-8')",
                params![paper.to_string_lossy(), hash_c],
            )
            .unwrap();
        db.save_pdf_layout("dup-c", &layout_c).unwrap();

        // 1) File on disk holds B: dialog presents conflict for `dup-b` (two-page).
        std::fs::write(&paper, b"%PDF-1.4\nversion-b").unwrap();
        let paused_b = db.confirm_relink_in_place(&original.id).unwrap();
        let conflict_b = paused_b
            .layout_conflict
            .expect("initial relink against B must pause with B's layout conflict");
        assert_eq!(conflict_b.original_file_hash, hash_a);
        assert_eq!(conflict_b.target_file_hash, hash_b);
        assert_eq!(conflict_b.duplicate_document_id, "dup-b");
        assert_eq!(conflict_b.original_layout, PdfLayout::default());
        assert_eq!(conflict_b.duplicate_layout, layout_b);

        // 2) While the dialog is open, the file on disk is overwritten with C's bytes.
        //    Submitting "Use copy's layout" bound to B's snapshot must NOT delete C or
        //    write C's 90° rotation onto `original`; it must re-present C's fresh conflict.
        std::fs::write(&paper, b"%PDF-1.4\nversion-c").unwrap();
        let stale_b_resolution = DuplicatePdfLayoutResolution {
            choice: DuplicatePdfLayoutChoice::KeepDuplicate,
            original_file_hash: conflict_b.original_file_hash.clone(),
            target_file_hash: conflict_b.target_file_hash.clone(),
            duplicate_document_id: conflict_b.duplicate_document_id.clone(),
            original_layout: conflict_b.original_layout.clone(),
            duplicate_layout: conflict_b.duplicate_layout.clone(),
        };
        let refreshed_c = db
            .confirm_relink_in_place_with_layout_resolution(&original.id, Some(&stale_b_resolution))
            .unwrap();
        assert!(!refreshed_c.content_changed);
        assert_eq!(refreshed_c.removed_document_id, None);
        let conflict_c = refreshed_c
            .layout_conflict
            .expect("stale B confirmation must re-present C's conflict instead of writing");
        assert_eq!(conflict_c.original_file_hash, hash_a);
        assert_eq!(conflict_c.target_file_hash, hash_c);
        assert_eq!(conflict_c.duplicate_document_id, "dup-c");
        assert_eq!(conflict_c.duplicate_layout, layout_c);
        // Zero writes occurred: original, dup-b, and dup-c are all untouched.
        assert_eq!(db.get_document(&original.id).unwrap().file_hash, hash_a);
        assert_eq!(
            db.get_pdf_layout(&original.id).unwrap(),
            PdfLayout::default()
        );
        assert!(db.get_document("dup-b").is_ok());
        assert!(db.get_document("dup-c").is_ok());
        assert_eq!(db.get_pdf_layout("dup-c").unwrap(), layout_c);

        // 3) Same duplicate ID (`dup-c`) and same file bytes (C), but `dup-c`'s layout is
        //    edited while the dialog is open (90° -> 180°). Submitting the stale C snapshot
        //    must write nothing and re-present the updated 180° conflict.
        let layout_c_v2 = PdfLayout {
            rotation: 180,
            ..PdfLayout::default()
        };
        db.save_pdf_layout("dup-c", &layout_c_v2).unwrap();
        let stale_c_resolution = DuplicatePdfLayoutResolution {
            choice: DuplicatePdfLayoutChoice::KeepDuplicate,
            original_file_hash: conflict_c.original_file_hash.clone(),
            target_file_hash: conflict_c.target_file_hash.clone(),
            duplicate_document_id: conflict_c.duplicate_document_id.clone(),
            original_layout: conflict_c.original_layout.clone(),
            duplicate_layout: conflict_c.duplicate_layout.clone(),
        };
        let refreshed_c_v2 = db
            .confirm_relink_in_place_with_layout_resolution(&original.id, Some(&stale_c_resolution))
            .unwrap();
        assert!(!refreshed_c_v2.content_changed);
        assert_eq!(refreshed_c_v2.removed_document_id, None);
        let conflict_c_v2 = refreshed_c_v2
            .layout_conflict
            .expect("mutated duplicate layout must re-present updated conflict without writing");
        assert_eq!(conflict_c_v2.duplicate_document_id, "dup-c");
        assert_eq!(conflict_c_v2.duplicate_layout, layout_c_v2);
        assert_eq!(db.get_document(&original.id).unwrap().file_hash, hash_a);
        assert_eq!(
            db.get_pdf_layout(&original.id).unwrap(),
            PdfLayout::default()
        );
        assert!(db.get_document("dup-c").is_ok());

        // 4) If the file changes to brand-new bytes D (no duplicate conflict anymore),
        //    submitting a stale layout resolution fails without modifying anything.
        std::fs::write(&paper, b"%PDF-1.4\nversion-d").unwrap();
        let err = db
            .confirm_relink_in_place_with_layout_resolution(&original.id, Some(&stale_c_resolution))
            .unwrap_err();
        assert!(
            matches!(err, CoreError::InvalidGraph(_)),
            "stale resolution with no remaining conflict must fail with InvalidGraph, got: {err:?}"
        );
        assert_eq!(db.get_document(&original.id).unwrap().file_hash, hash_a);
        assert!(db.get_document("dup-b").is_ok());
        assert!(db.get_document("dup-c").is_ok());

        // 5) Restoring C on disk and confirming the fresh `conflict_c_v2` snapshot commits
        //    atomically: deletes `dup-c`, leaves `dup-b` intact, writes 180°, keeps bookmark.
        std::fs::write(&paper, b"%PDF-1.4\nversion-c").unwrap();
        let committed = db
            .confirm_relink_in_place_with_layout_resolution(
                &original.id,
                Some(&DuplicatePdfLayoutResolution {
                    choice: DuplicatePdfLayoutChoice::KeepDuplicate,
                    original_file_hash: conflict_c_v2.original_file_hash.clone(),
                    target_file_hash: conflict_c_v2.target_file_hash.clone(),
                    duplicate_document_id: conflict_c_v2.duplicate_document_id.clone(),
                    original_layout: conflict_c_v2.original_layout.clone(),
                    duplicate_layout: conflict_c_v2.duplicate_layout.clone(),
                }),
            )
            .unwrap();
        assert!(committed.content_changed);
        assert_eq!(committed.layout_conflict, None);
        assert_eq!(committed.document.id, original.id);
        assert_eq!(committed.document.file_hash, hash_c);
        assert_eq!(committed.removed_document_id.as_deref(), Some("dup-c"));
        assert_eq!(committed.resolved_pdf_layout.as_ref(), Some(&layout_c_v2));
        assert_eq!(db.get_pdf_layout(&original.id).unwrap(), layout_c_v2);
        assert!(db.get_document("dup-c").is_err());
        assert!(db.get_document("dup-b").is_ok());
        assert!(
            db.list_bookmarks()
                .unwrap()
                .iter()
                .any(|b| b.id == bookmark.id)
        );
    }

    /// Issue #214: if the source file is atomically replaced or overwritten in
    /// place between off-lock hashing and the SQLite commit transaction,
    /// confirmation must be discarded with zero writes — keeping the original
    /// hash, both document rows, and both saved PDF layouts completely intact.
    #[test]
    fn confirm_relink_discards_when_source_atomically_replaced_or_overwritten_after_hashing() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("replace-race.sqlite3");
        let mut db = Database::open(&db_path).unwrap();

        let paper = dir.path().join("paper.pdf");
        let bytes_a = b"%PDF-1.4\nversion-a";
        let bytes_b = b"%PDF-1.4\nversion-b";
        let bytes_c = b"%PDF-1.4\nversion-c"; // Exact same byte length as B.
        assert_eq!(bytes_b.len(), bytes_c.len());

        std::fs::write(&paper, bytes_a).unwrap();
        let original = db.register_document(&paper).unwrap();
        db.save_pdf_layout(&original.id, &PdfLayout::default())
            .unwrap();
        let hash_a = original.file_hash.clone();
        let bookmark = db
            .create_bookmark(&CreateBookmarkInput {
                document_id: original.id.clone(),
                anchor: AnchorLocation::Pdf {
                    page_index: 0,
                    rects: vec![NormalizedRect {
                        x: 0.1,
                        y: 0.1,
                        width: 0.2,
                        height: 0.05,
                    }],
                    page_spans: None,
                },
                label: Some("Keep me".to_owned()),
                expected_file_hash: None,
            })
            .unwrap();

        std::fs::write(&paper, bytes_b).unwrap();
        let hash_b = hash_file(&paper).unwrap();
        let layout_b = PdfLayout {
            display_mode: PdfDisplayMode::TwoPage,
            rotation: 90,
            ..PdfLayout::default()
        };
        db.conn
            .execute(
                "INSERT INTO documents (id, title, file_path, file_hash, format, encoding)
                 VALUES ('dup-b', 'paper', ?1, ?2, 'pdf', 'utf-8')",
                params![paper.to_string_lossy(), hash_b],
            )
            .unwrap();
        db.save_pdf_layout("dup-b", &layout_b).unwrap();

        let paused_b = db.confirm_relink_in_place(&original.id).unwrap();
        let conflict_b = paused_b
            .layout_conflict
            .expect("must pause with B's layout conflict");
        let resolution_b = DuplicatePdfLayoutResolution {
            choice: DuplicatePdfLayoutChoice::KeepDuplicate,
            original_file_hash: conflict_b.original_file_hash.clone(),
            target_file_hash: conflict_b.target_file_hash.clone(),
            duplicate_document_id: conflict_b.duplicate_document_id.clone(),
            original_layout: conflict_b.original_layout.clone(),
            duplicate_layout: conflict_b.duplicate_layout.clone(),
        };

        // 1) Atomic replacement between off-lock hashing (B) and commit -> discard with zero writes.
        let hashed_b_before_atomic = hash_file_with_fingerprint(&paper).unwrap();
        assert_eq!(hashed_b_before_atomic.hash, hash_b);
        let replacement_tmp = dir.path().join("paper-c.tmp.pdf");
        std::fs::write(&replacement_tmp, bytes_c).unwrap();
        let hash_c = hash_file(&replacement_tmp).unwrap();
        std::fs::rename(&replacement_tmp, &paper).unwrap();

        let atomic_err = db
            .confirm_relink_in_place_with_hashed_file(
                &original.id,
                &paper,
                &hashed_b_before_atomic,
                Some(&resolution_b),
                false,
            )
            .unwrap_err();
        assert!(
            matches!(atomic_err, CoreError::InvalidGraph(_)),
            "atomic replacement after hashing must discard commit, got: {atomic_err:?}"
        );
        assert_eq!(db.get_document(&original.id).unwrap().file_hash, hash_a);
        assert_eq!(
            db.get_pdf_layout(&original.id).unwrap(),
            PdfLayout::default()
        );
        assert!(db.get_document("dup-b").is_ok());
        assert_eq!(db.get_pdf_layout("dup-b").unwrap(), layout_b);
        let verified_after_atomic = db.verify_document_source(&original.id).unwrap();
        assert_eq!(verified_after_atomic.state, DocumentSourceState::Changed);
        assert_eq!(
            verified_after_atomic.current_file_hash.as_deref(),
            Some(hash_c.as_str())
        );

        // 2) Same-length in-place overwrite between off-lock hashing (B) and commit -> discard
        //    with zero writes (either immediately via metadata change, or via off-lock re-read
        //    when coarse filesystem ticks keep metadata equal).
        std::fs::write(&paper, bytes_b).unwrap();
        let hashed_b_before_inplace = hash_file_with_fingerprint(&paper).unwrap();
        assert_eq!(hashed_b_before_inplace.hash, hash_b);
        std::fs::write(&paper, bytes_c).unwrap();

        match db.confirm_relink_in_place_with_hashed_file(
            &original.id,
            &paper,
            &hashed_b_before_inplace,
            Some(&resolution_b),
            false,
        ) {
            Err(CoreError::InvalidGraph(_)) => {}
            Ok(RelinkCommitOutcome::NeedsOffLockContentVerification) => {
                // Coarse clock tick left metadata equal: off-lock second read catches the overwrite!
                let reverified = hash_file_with_fingerprint(&paper).unwrap();
                assert_ne!(reverified, hashed_b_before_inplace);
            }
            other => {
                panic!("in-place overwrite after hashing must never commit, got: {other:?}")
            }
        }
        assert_eq!(db.get_document(&original.id).unwrap().file_hash, hash_a);
        assert_eq!(
            db.get_pdf_layout(&original.id).unwrap(),
            PdfLayout::default()
        );
        assert!(db.get_document("dup-b").is_ok());
        assert_eq!(db.get_pdf_layout("dup-b").unwrap(), layout_b);
        let verified_after_inplace = db.verify_document_source(&original.id).unwrap();
        assert_eq!(verified_after_inplace.state, DocumentSourceState::Changed);
        assert_eq!(
            verified_after_inplace.current_file_hash.as_deref(),
            Some(hash_c.as_str())
        );

        // 3) Picker relink path (`relink_document_with_hashed_file`) also discards when the
        //    target file is overwritten after hashing.
        std::fs::write(&paper, bytes_b).unwrap();
        let hashed_b_picker =
            hash_document_for_relink_with_fingerprint(original.format, &paper).unwrap();
        std::fs::write(&paper, bytes_c).unwrap();
        match db.relink_document_with_hashed_file(
            &original.id,
            &paper,
            &hashed_b_picker,
            Some(&resolution_b),
            false,
        ) {
            Err(CoreError::InvalidGraph(_)) => {}
            Ok(RelinkCommitOutcome::NeedsOffLockContentVerification) => {
                let reverified =
                    hash_document_for_relink_with_fingerprint(original.format, &paper).unwrap();
                assert_ne!(reverified, hashed_b_picker);
            }
            other => {
                panic!("picker overwrite after hashing must never commit, got: {other:?}")
            }
        }
        assert_eq!(db.get_document(&original.id).unwrap().file_hash, hash_a);
        assert!(db.get_document("dup-b").is_ok());
        assert_eq!(db.get_pdf_layout("dup-b").unwrap(), layout_b);
        assert!(
            db.list_bookmarks()
                .unwrap()
                .iter()
                .any(|b| b.id == bookmark.id)
        );
    }

    /// Issue #227: registering or relinking through relative or chained symlinks
    /// stores the canonical target path while preserving the user-picked symlink
    /// stem as the document title, and `normalize_symlink_document_paths` repairs
    /// pre-existing symlink rows on startup.
    #[cfg(unix)]
    #[test]
    fn relative_and_chained_symlinks_canonicalize_path_and_preserve_title() {
        use std::os::unix::fs::symlink;

        let dir = tempfile::tempdir().unwrap();
        let archive = dir.path().join("archive");
        let readings = dir.path().join("readings");
        std::fs::create_dir_all(&archive).unwrap();
        std::fs::create_dir_all(&readings).unwrap();

        let target_pdf = archive.join("2026-final.pdf");
        std::fs::write(&target_pdf, b"%PDF-1.4\noriginal").unwrap();
        let canonical_target = std::fs::canonicalize(&target_pdf).unwrap();

        let rel_link = readings.join("paper.pdf");
        symlink("../archive/2026-final.pdf", &rel_link).unwrap();
        let chained_link = readings.join("alias.pdf");
        symlink("paper.pdf", &chained_link).unwrap();

        let mut db = Database::open(&dir.path().join("symlinks.sqlite3")).unwrap();
        let doc = db.register_document(&rel_link).unwrap();
        assert_eq!(doc.title, "paper");
        assert_eq!(PathBuf::from(&doc.file_path), canonical_target);
        assert!(!Path::new(&doc.file_path).is_symlink());
        assert_eq!(
            db.verify_document_source(&doc.id).unwrap().state,
            DocumentSourceState::Ok
        );

        // Editing the target and opening through a chained relative symlink reuses
        // the same document (#214 + #227) and keeps the stored hash for recovery.
        std::fs::write(&target_pdf, b"%PDF-1.4\nupdated").unwrap();
        let reopened = db.register_document(&chained_link).unwrap();
        assert_eq!(reopened.id, doc.id);
        assert_eq!(reopened.file_hash, doc.file_hash);
        assert_eq!(
            db.verify_document_source(&doc.id).unwrap().state,
            DocumentSourceState::Changed
        );

        // Confirming in place keeps the friendly symlink title ("paper").
        let confirmed = db.confirm_relink_in_place(&doc.id).unwrap();
        assert!(confirmed.content_changed);
        assert_eq!(confirmed.document.title, "paper");
        assert_eq!(
            PathBuf::from(&confirmed.document.file_path),
            canonical_target
        );

        // Relinking to a new relative symlink canonicalizes the new target and uses its stem.
        let target_v2 = archive.join("2026-v2.pdf");
        std::fs::write(&target_v2, b"%PDF-1.4\nversion-2").unwrap();
        let canonical_v2 = std::fs::canonicalize(&target_v2).unwrap();
        let rel_v2 = readings.join("paper-v2.pdf");
        symlink("../archive/2026-v2.pdf", &rel_v2).unwrap();

        let relinked = db.relink_document(&doc.id, &rel_v2).unwrap();
        assert_eq!(relinked.document.title, "paper-v2");
        assert_eq!(PathBuf::from(&relinked.document.file_path), canonical_v2);
        assert!(!Path::new(&relinked.document.file_path).is_symlink());

        // Pre-existing relative symlink rows are healed on startup by `normalize_symlink_document_paths`.
        let legacy_epub_target = archive.join("book-real.epub");
        std::fs::write(&legacy_epub_target, b"PK\x03\x04epub").unwrap();
        let legacy_epub_link = readings.join("book-link.epub");
        symlink("../archive/book-real.epub", &legacy_epub_link).unwrap();
        let legacy_hash = hash_file(&legacy_epub_target).unwrap();
        db.conn
            .execute(
                "INSERT INTO documents (id, title, file_path, file_hash, format, encoding)
                 VALUES ('legacy-symlink', 'book-link', ?1, ?2, 'epub', 'utf-8')",
                params![legacy_epub_link.to_string_lossy(), legacy_hash],
            )
            .unwrap();

        assert_eq!(db.normalize_symlink_document_paths().unwrap(), 1);
        let healed = db.get_document("legacy-symlink").unwrap();
        assert_eq!(healed.title, "book-link");
        assert_eq!(healed.file_hash, legacy_hash);
        assert_eq!(
            PathBuf::from(&healed.file_path),
            std::fs::canonicalize(&legacy_epub_target).unwrap()
        );
    }

    #[test]
    fn lan_recent_source_addresses_deduplicate_order_bound_and_persist() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("lan_recent.sqlite3");

        {
            let mut db = Database::open(&db_path).unwrap();
            assert!(db.list_lan_recent_source_addresses().unwrap().is_empty());

            // Record bare IPv4 (no port) and custom-port endpoint.
            db.record_lan_recent_source_address("192.168.1.42:49319", "192.168.1.42")
                .unwrap();
            db.record_lan_recent_source_address("192.168.1.42:49320", "192.168.1.42:49320")
                .unwrap();

            let list = db.list_lan_recent_source_addresses().unwrap();
            assert_eq!(list.len(), 2);
            assert_eq!(list[0].address, "192.168.1.42:49320");
            assert_eq!(list[1].address, "192.168.1.42");

            // Reconnecting to the same endpoint with explicit default port deduplicates
            // and moves it to the top while preserving the provided port form.
            let updated = db
                .record_lan_recent_source_address("192.168.1.42:49319", "192.168.1.42:49319")
                .unwrap();
            assert_eq!(updated.len(), 2);
            assert_eq!(updated[0].endpoint, "192.168.1.42:49319");
            assert_eq!(updated[0].address, "192.168.1.42:49319");
            assert_eq!(updated[1].endpoint, "192.168.1.42:49320");

            // Exceeding MAX_RECENT_LAN_SOURCE_ADDRESSES evicts the oldest entries.
            for idx in 1..=12u8 {
                let endpoint = format!("10.0.0.{idx}:49319");
                let display = format!("10.0.0.{idx}");
                db.record_lan_recent_source_address(&endpoint, &display)
                    .unwrap();
            }
            let bounded = db.list_lan_recent_source_addresses().unwrap();
            assert_eq!(bounded.len(), MAX_RECENT_LAN_SOURCE_ADDRESSES);
            assert_eq!(bounded[0].address, "10.0.0.12");
            assert_eq!(bounded.last().unwrap().address, "10.0.0.3");

            // Reject invalid empty or whitespace-containing fields.
            assert!(
                db.record_lan_recent_source_address("", "192.168.1.1")
                    .is_err()
            );
            assert!(
                db.record_lan_recent_source_address("192.168.1.1:49319", "192.168.1.1 bad")
                    .is_err()
            );
        }

        // Reopen database to verify persistence across app restarts.
        let reopened = Database::open(&db_path).unwrap();
        let persisted = reopened.list_lan_recent_source_addresses().unwrap();
        assert_eq!(persisted.len(), MAX_RECENT_LAN_SOURCE_ADDRESSES);
        assert_eq!(persisted[0].address, "10.0.0.12");
    }

    #[test]
    fn lan_trusted_receivers_enforce_opt_in_retention_expiry_forget_and_persistence() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("lan_trusted.sqlite3");
        let t0 = 1_700_000_000_000i64;

        let device_id_first = {
            let mut db = Database::open(&db_path).unwrap();
            let dev_id = db.get_or_create_lan_device_id().unwrap();
            assert_eq!(dev_id, db.get_or_create_lan_device_id().unwrap());

            // Code-based pairing creates a record with code-free reconnect disabled by default.
            let created = db
                .upsert_lan_trusted_receiver(
                    "pair-1",
                    "recv-abcdef1234",
                    "public-key-value",
                    7,
                    "192.168.1.88",
                    t0,
                )
                .unwrap();
            assert!(!created.allow_code_free_reconnect);
            assert_eq!(created.retention_days, 7);
            assert_eq!(created.device_label, "Device RECVAB");
            assert_eq!(created.expires_at_ms, t0 + 7 * MS_PER_DAY);

            let full = db
                .get_lan_trusted_receiver_for_reconnect("pair-1", "recv-abcdef1234", t0 + 1000)
                .unwrap()
                .expect("record exists");
            assert_eq!(full.public_key_b64, "public-key-value");

            // Empty patch is rejected.
            assert!(matches!(
                db.update_lan_trusted_receiver("pair-1", None, None, t0 + 1000),
                Err(CoreError::InvalidLanPairing(_))
            ));

            // Partial patch: changing retention alone keeps allow_code_free_reconnect = false.
            let resized = db
                .update_lan_trusted_receiver("pair-1", None, Some(14), t0 + 30_000)
                .unwrap();
            assert!(!resized.allow_code_free_reconnect);
            assert_eq!(resized.retention_days, 14);
            assert_eq!(resized.expires_at_ms, t0 + 30_000 + 14 * MS_PER_DAY);

            // Partial patch: toggling allow_code_free_reconnect alone preserves retention and expiry.
            let enabled = db
                .update_lan_trusted_receiver("pair-1", Some(true), None, t0 + 60_000)
                .unwrap();
            assert!(enabled.allow_code_free_reconnect);
            assert_eq!(enabled.retention_days, 14);
            assert_eq!(enabled.expires_at_ms, resized.expires_at_ms);

            // Changing retention period updates expiry from now_ms while preserving allow flag.
            let extended = db
                .update_lan_trusted_receiver("pair-1", None, Some(30), t0 + 120_000)
                .unwrap();
            assert!(extended.allow_code_free_reconnect);
            assert_eq!(extended.retention_days, 30);
            assert_eq!(extended.expires_at_ms, t0 + 120_000 + 30 * MS_PER_DAY);

            // Invalid retention period is rejected.
            assert!(matches!(
                db.update_lan_trusted_receiver("pair-1", Some(true), Some(0), t0),
                Err(CoreError::InvalidLanPairing(_))
            ));
            assert!(matches!(
                db.update_lan_trusted_receiver("pair-1", Some(true), Some(366), t0),
                Err(CoreError::InvalidLanPairing(_))
            ));

            // Touching last_connected updates IP/timestamp without extending expiry.
            db.touch_lan_trusted_receiver_connected("pair-1", "192.168.1.99", t0 + 500_000)
                .unwrap();
            let listed = db.list_lan_trusted_receivers(t0 + 500_000).unwrap();
            assert_eq!(listed.len(), 1);
            assert_eq!(listed[0].last_peer_ip, "192.168.1.99");
            assert_eq!(listed[0].expires_at_ms, extended.expires_at_ms);

            // Saved source pairings persist and redact private key in Debug.
            assert!(!db.has_lan_saved_source_pairings().unwrap());
            db.upsert_lan_saved_source_pairing(
                "source-1",
                "pair-src-1",
                &dev_id,
                "receiver-private-key-xyz",
                t0,
            )
            .unwrap();
            assert!(db.has_lan_saved_source_pairings().unwrap());
            let saved = db
                .get_lan_saved_source_pairing("source-1")
                .unwrap()
                .expect("saved pairing");
            assert!(!format!("{saved:?}").contains("receiver-private-key-xyz"));
            dev_id
        };

        // Reopen database and check persistence, expiry pruning, and forgetting.
        let mut db = Database::open(&db_path).unwrap();
        assert_eq!(db.get_or_create_lan_device_id().unwrap(), device_id_first);
        assert!(db.has_lan_saved_source_pairings().unwrap());
        let persisted = db.list_lan_trusted_receivers(t0 + 600_000).unwrap();
        assert_eq!(persisted.len(), 1);
        assert!(persisted[0].allow_code_free_reconnect);

        // Once expired, record is pruned and no longer returned.
        let after_expiry = t0 + 120_000 + 30 * MS_PER_DAY;
        assert!(
            db.get_lan_trusted_receiver_for_reconnect("pair-1", "recv-abcdef1234", after_expiry)
                .unwrap()
                .is_none()
        );
        assert!(
            db.list_lan_trusted_receivers(after_expiry)
                .unwrap()
                .is_empty()
        );

        // Re-pair and forget explicitly.
        db.upsert_lan_trusted_receiver(
            "pair-2",
            "recv-abcdef1234",
            "secret-2",
            7,
            "192.168.1.88",
            after_expiry,
        )
        .unwrap();
        assert!(db.forget_lan_trusted_receiver("pair-2").unwrap());
        assert!(!db.forget_lan_trusted_receiver("pair-2").unwrap());
        assert!(
            db.list_lan_trusted_receivers(after_expiry)
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn window_state_round_trips_and_validates_dimensions() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("synapseread.sqlite3");

        let saved = SavedWindowState {
            frame: WindowRect::new(-1800, 64, 2200, 1300),
            maximized: true,
            display_name: Some("Monitor #200".to_owned()),
            display_bounds: Some(WindowRect::new(-2560, 0, 2560, 1440)),
        };

        {
            let db = Database::open(&db_path).unwrap();
            assert_eq!(db.get_window_state().unwrap(), None);

            // Rejects zero-sized window or display bounds.
            assert!(matches!(
                db.save_window_state(&SavedWindowState {
                    frame: WindowRect::new(0, 0, 0, 900),
                    maximized: false,
                    display_name: None,
                    display_bounds: None,
                }),
                Err(CoreError::InvalidWindowState(_))
            ));
            assert!(matches!(
                db.save_window_state(&SavedWindowState {
                    frame: WindowRect::new(0, 0, 1440, 900),
                    maximized: false,
                    display_name: Some("Monitor #1".to_owned()),
                    display_bounds: Some(WindowRect::new(0, 0, 0, 1440)),
                }),
                Err(CoreError::InvalidWindowState(_))
            ));

            db.save_window_state(&saved).unwrap();
            assert_eq!(db.get_window_state().unwrap(), Some(saved.clone()));
        }

        // Survives database reopen and supports updating to a fresh unmaximized state.
        let reopened = Database::open(&db_path).unwrap();
        assert_eq!(reopened.get_window_state().unwrap(), Some(saved));

        let updated = SavedWindowState {
            frame: WindowRect::new(120, 80, 1600, 1000),
            maximized: false,
            display_name: None,
            display_bounds: None,
        };
        reopened.save_window_state(&updated).unwrap();
        assert_eq!(reopened.get_window_state().unwrap(), Some(updated));
    }

    #[test]
    fn source_verification_cache_skips_unchanged_and_detects_edits_moves_and_deletes_218() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::time::Duration;

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("corpus.txt");
        std::fs::write(&path, "alpha-v1").unwrap();
        let old_mtime = SystemTime::now() - Duration::from_secs(10);
        std::fs::OpenOptions::new()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(old_mtime)
            .unwrap();

        let db = Database::open_in_memory().unwrap();
        let doc = db.register_document(&path).unwrap();
        let cache = SourceVerificationCache::new();
        let calls = AtomicUsize::new(0);
        let counting_hasher = |p: &Path| {
            calls.fetch_add(1, Ordering::SeqCst);
            hash_file(p)
        };

        // First verification hashes once; subsequent checks skip hashing only when the
        // platform provides unforgeable identity + change metadata (Unix) and fall back
        // to full hashing otherwise (Windows).
        for _ in 0..4 {
            let status =
                verify_document_file_cached_with_hasher(&doc, &cache, counting_hasher).unwrap();
            assert_eq!(status.state, DocumentSourceState::Ok);
            assert_eq!(
                status.current_file_hash.as_deref(),
                Some(doc.file_hash.as_str())
            );
            assert_eq!(status.file_size_bytes, Some(8));
        }
        let expected_after_initial = if SUPPORTS_SESSION_VERIFICATION_CACHE {
            1
        } else {
            4
        };
        assert_eq!(calls.load(Ordering::SeqCst), expected_after_initial);

        // In-place edit preserving the exact 8-byte length invalidates cache and detects change.
        std::fs::write(&path, "alpha-v2").unwrap();
        let changed =
            verify_document_file_cached_with_hasher(&doc, &cache, counting_hasher).unwrap();
        assert_eq!(changed.state, DocumentSourceState::Changed);
        assert_eq!(changed.file_size_bytes, Some(8));
        assert_eq!(calls.load(Ordering::SeqCst), expected_after_initial + 1);

        // Atomic replacement (different inode, same length) is also detected even when aged.
        let replacement = dir.path().join("corpus.tmp");
        std::fs::write(&replacement, "alpha-v3").unwrap();
        std::fs::OpenOptions::new()
            .write(true)
            .open(&replacement)
            .unwrap()
            .set_modified(SystemTime::now() - Duration::from_secs(20))
            .unwrap();
        std::fs::rename(&replacement, &path).unwrap();
        let replaced =
            verify_document_file_cached_with_hasher(&doc, &cache, counting_hasher).unwrap();
        assert_eq!(replaced.state, DocumentSourceState::Changed);
        assert_eq!(calls.load(Ordering::SeqCst), expected_after_initial + 2);

        // Second check on the aged replaced file hits cache on Unix and re-reads on fallback platforms.
        let replaced_cached =
            verify_document_file_cached_with_hasher(&doc, &cache, counting_hasher).unwrap();
        assert_eq!(replaced_cached.state, DocumentSourceState::Changed);
        let expected_after_repeat = if SUPPORTS_SESSION_VERIFICATION_CACHE {
            expected_after_initial + 2
        } else {
            expected_after_initial + 3
        };
        assert_eq!(calls.load(Ordering::SeqCst), expected_after_repeat);

        // Moving / deleting the file reports Missing without reading or hashing anything.
        let moved = dir.path().join("corpus-moved.txt");
        std::fs::rename(&path, &moved).unwrap();
        let missing =
            verify_document_file_cached_with_hasher(&doc, &cache, counting_hasher).unwrap();
        assert_eq!(missing.state, DocumentSourceState::Missing);
        assert_eq!(missing.current_file_hash, None);
        assert_eq!(missing.file_size_bytes, None);
        assert_eq!(calls.load(Ordering::SeqCst), expected_after_repeat);

        // A fresh session cache (new launch) always performs at least one full hash.
        std::fs::rename(&moved, &path).unwrap();
        let fresh_cache = SourceVerificationCache::new();
        let relaunch =
            verify_document_file_cached_with_hasher(&doc, &fresh_cache, counting_hasher).unwrap();
        assert_eq!(relaunch.state, DocumentSourceState::Changed);
        assert_eq!(calls.load(Ordering::SeqCst), expected_after_repeat + 1);
    }

    #[test]
    fn source_verification_cache_detects_same_length_overwrite_within_racy_window_218() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("fresh.txt");
        std::fs::write(&path, "aaaa").unwrap();

        let db = Database::open_in_memory().unwrap();
        let doc = db.register_document(&path).unwrap();
        let cache = SourceVerificationCache::new();

        let first = verify_document_file_cached(&doc, &cache).unwrap();
        assert_eq!(first.state, DocumentSourceState::Ok);

        // Immediate same-length in-place overwrite inside the coarse filesystem timestamp tick
        // must still be detected as Changed.
        std::fs::write(&path, "bbbb").unwrap();
        let second = verify_document_file_cached(&doc, &cache).unwrap();
        assert_eq!(second.state, DocumentSourceState::Changed);
    }

    #[test]
    fn verify_document_file_retries_consistent_version_when_file_mutates_mid_read_218() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("mutable.txt");
        let v1 = "v1-old";
        std::fs::write(&path, v1).unwrap();

        let db = Database::open_in_memory().unwrap();
        let doc = db.register_document(&path).unwrap();

        // 1. In-place overwrite after reading old content, before returning hash -> must NOT
        //    return stale Ok + old hash + new size; retries and returns consistent Changed.
        let v2 = "v2-updated-content";
        let v2_hash = {
            let tmp = dir.path().join("v2-hash.tmp");
            std::fs::write(&tmp, v2).unwrap();
            hash_file(&tmp).unwrap()
        };
        let cache = SourceVerificationCache::new();
        let overwrite_calls = AtomicUsize::new(0);
        let status = verify_document_file_cached_with_hasher(&doc, &cache, |p| {
            let attempt = overwrite_calls.fetch_add(1, Ordering::SeqCst);
            let digest = hash_file(p)?;
            if attempt == 0 {
                std::fs::write(p, v2).unwrap();
            }
            Ok(digest)
        })
        .unwrap();
        assert_eq!(overwrite_calls.load(Ordering::SeqCst), 2);
        assert_eq!(status.state, DocumentSourceState::Changed);
        assert_eq!(status.current_file_hash.as_deref(), Some(v2_hash.as_str()));
        assert_eq!(status.file_size_bytes, Some(v2.len() as u64));

        // 2. Atomic replacement mid-read -> retries and returns consistent replacement state.
        std::fs::write(&path, v1).unwrap();
        let v3 = "v3-atomic";
        let v3_hash = {
            let tmp = dir.path().join("v3-hash.tmp");
            std::fs::write(&tmp, v3).unwrap();
            hash_file(&tmp).unwrap()
        };
        let atomic_cache = SourceVerificationCache::new();
        let atomic_calls = AtomicUsize::new(0);
        let atomic_status = verify_document_file_cached_with_hasher(&doc, &atomic_cache, |p| {
            let attempt = atomic_calls.fetch_add(1, Ordering::SeqCst);
            let digest = hash_file(p)?;
            if attempt == 0 {
                let staged = dir.path().join("staged-v3.tmp");
                std::fs::write(&staged, v3).unwrap();
                std::fs::rename(&staged, p).unwrap();
            }
            Ok(digest)
        })
        .unwrap();
        assert_eq!(atomic_calls.load(Ordering::SeqCst), 2);
        assert_eq!(atomic_status.state, DocumentSourceState::Changed);
        assert_eq!(
            atomic_status.current_file_hash.as_deref(),
            Some(v3_hash.as_str())
        );
        assert_eq!(atomic_status.file_size_bytes, Some(v3.len() as u64));

        // 3. Deletion mid-read -> returns Missing with None hash and None size.
        std::fs::write(&path, v1).unwrap();
        let delete_cache = SourceVerificationCache::new();
        let deleted_status = verify_document_file_cached_with_hasher(&doc, &delete_cache, |p| {
            let digest = hash_file(p)?;
            std::fs::remove_file(p).unwrap();
            Ok(digest)
        })
        .unwrap();
        assert_eq!(deleted_status.state, DocumentSourceState::Missing);
        assert_eq!(deleted_status.current_file_hash, None);
        assert_eq!(deleted_status.file_size_bytes, None);

        // 4. Continuous mutation across all bounded attempts -> returns a retryable error.
        std::fs::write(&path, v1).unwrap();
        let spin_cache = SourceVerificationCache::new();
        let spin_calls = AtomicUsize::new(0);
        let err = verify_document_file_cached_with_hasher(&doc, &spin_cache, |p| {
            let n = spin_calls.fetch_add(1, Ordering::SeqCst);
            let digest = hash_file(p)?;
            std::fs::write(p, format!("mutating-version-{n}-{}", "x".repeat(n + 1))).unwrap();
            Ok(digest)
        })
        .unwrap_err();
        assert!(matches!(err, CoreError::InvalidGraph(_)));
        assert_eq!(spin_calls.load(Ordering::SeqCst), 4);
    }

    #[test]
    fn source_verification_cache_detects_timestamp_preserving_edit_and_fallback_without_cache_signals_218()
     {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::time::Duration;

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("preserve-mtime.txt");
        let old_mtime = SystemTime::now() - Duration::from_secs(30);
        std::fs::write(&path, "aaaa-1111").unwrap();
        std::fs::OpenOptions::new()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(old_mtime)
            .unwrap();

        let db = Database::open_in_memory().unwrap();
        let doc = db.register_document(&path).unwrap();

        // 1. Default cache (Unix checks dev/ino + ctime; non-Unix falls back to full hash):
        //    timestamp-preserving same-length in-place overwrite AND atomic replacement
        //    must both be detected as Changed.
        let cache = SourceVerificationCache::new();
        let calls = AtomicUsize::new(0);
        let first = verify_document_file_cached_with_hasher(&doc, &cache, |p| {
            calls.fetch_add(1, Ordering::SeqCst);
            hash_file(p)
        })
        .unwrap();
        assert_eq!(first.state, DocumentSourceState::Ok);

        // In-place same-length overwrite that restores the exact original mtime.
        std::fs::write(&path, "bbbb-2222").unwrap();
        std::fs::OpenOptions::new()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(old_mtime)
            .unwrap();
        let after_inplace = verify_document_file_cached_with_hasher(&doc, &cache, |p| {
            calls.fetch_add(1, Ordering::SeqCst);
            hash_file(p)
        })
        .unwrap();
        assert_eq!(after_inplace.state, DocumentSourceState::Changed);
        assert_eq!(calls.load(Ordering::SeqCst), 2);

        // Atomic replacement with same length and original mtime.
        let staged = dir.path().join("replacement.tmp");
        std::fs::write(&staged, "cccc-3333").unwrap();
        std::fs::OpenOptions::new()
            .write(true)
            .open(&staged)
            .unwrap()
            .set_modified(old_mtime)
            .unwrap();
        std::fs::rename(&staged, &path).unwrap();
        let after_replace = verify_document_file_cached_with_hasher(&doc, &cache, |p| {
            calls.fetch_add(1, Ordering::SeqCst);
            hash_file(p)
        })
        .unwrap();
        assert_eq!(after_replace.state, DocumentSourceState::Changed);
        assert_eq!(calls.load(Ordering::SeqCst), 3);

        // 2. Platform fallback path (when safe metadata lacks file ID + unforgeable change time,
        //    such as Windows): re-reads on every independent check and detects both
        //    timestamp-preserving same-length edits and atomic replacements.
        std::fs::write(&path, "aaaa-1111").unwrap();
        std::fs::OpenOptions::new()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(old_mtime)
            .unwrap();
        let fallback_cache = SourceVerificationCache::new_without_session_cache();
        let fallback_calls = AtomicUsize::new(0);
        for _ in 0..2 {
            let fb = verify_document_file_cached_with_hasher(&doc, &fallback_cache, |p| {
                fallback_calls.fetch_add(1, Ordering::SeqCst);
                hash_file(p)
            })
            .unwrap();
            assert_eq!(fb.state, DocumentSourceState::Ok);
        }
        assert_eq!(
            fallback_calls.load(Ordering::SeqCst),
            2,
            "fallback without trustworthy change signals must re-hash independent checks"
        );

        std::fs::write(&path, "dddd-4444").unwrap();
        std::fs::OpenOptions::new()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(old_mtime)
            .unwrap();
        let fb_inplace = verify_document_file_cached_with_hasher(&doc, &fallback_cache, |p| {
            fallback_calls.fetch_add(1, Ordering::SeqCst);
            hash_file(p)
        })
        .unwrap();
        assert_eq!(fb_inplace.state, DocumentSourceState::Changed);
        assert_eq!(fallback_calls.load(Ordering::SeqCst), 3);

        let fb_staged = dir.path().join("fb-replacement.tmp");
        std::fs::write(&fb_staged, "eeee-5555").unwrap();
        std::fs::OpenOptions::new()
            .write(true)
            .open(&fb_staged)
            .unwrap()
            .set_modified(old_mtime)
            .unwrap();
        std::fs::rename(&fb_staged, &path).unwrap();
        let fb_replace = verify_document_file_cached_with_hasher(&doc, &fallback_cache, |p| {
            fallback_calls.fetch_add(1, Ordering::SeqCst);
            hash_file(p)
        })
        .unwrap();
        assert_eq!(fb_replace.state, DocumentSourceState::Changed);
        assert_eq!(fallback_calls.load(Ordering::SeqCst), 4);
    }

    #[test]
    fn verify_document_file_coalesces_concurrent_verifications_and_retries_after_failure_218() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::mpsc;
        use std::time::Duration;

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("concurrent.txt");
        std::fs::write(&path, "shared corpus content").unwrap();

        let db = Database::open_in_memory().unwrap();
        let doc = db.register_document(&path).unwrap();
        let timeout = Duration::from_secs(5);

        // 1. Overlapping verifications on cold cache coalesce into exactly one full-file hash.
        let cache = SourceVerificationCache::new();
        let calls = Arc::new(AtomicUsize::new(0));
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();

        let doc1 = doc.clone();
        let cache1 = cache.clone();
        let calls1 = Arc::clone(&calls);
        let t1 = std::thread::spawn(move || {
            verify_document_file_cached_with_hasher(&doc1, &cache1, |p| {
                calls1.fetch_add(1, Ordering::SeqCst);
                entered_tx.send(()).unwrap();
                release_rx.recv_timeout(timeout).unwrap();
                hash_file(p)
            })
        });

        entered_rx.recv_timeout(timeout).unwrap();

        let doc2 = doc.clone();
        let cache2 = cache.clone();
        let calls2 = Arc::clone(&calls);
        let t2 = std::thread::spawn(move || {
            verify_document_file_cached_with_hasher(&doc2, &cache2, |p| {
                calls2.fetch_add(1, Ordering::SeqCst);
                hash_file(p)
            })
        });

        // Give follower thread a moment to join the in-flight slot before releasing leader.
        std::thread::sleep(Duration::from_millis(25));
        release_tx.send(()).unwrap();

        let s1 = t1.join().unwrap().unwrap();
        let s2 = t2.join().unwrap().unwrap();
        assert_eq!(s1.state, DocumentSourceState::Ok);
        assert_eq!(s2.state, DocumentSourceState::Ok);
        assert_eq!(
            calls.load(Ordering::SeqCst),
            1,
            "overlapping cold-cache verifications must coalesce into a single full-file read"
        );

        // 2. If the leader fails, waiting followers wake up and retry cleanly without deadlocking.
        let retry_cache = SourceVerificationCache::new();
        let retry_calls = Arc::new(AtomicUsize::new(0));
        let (err_entered_tx, err_entered_rx) = mpsc::channel();
        let (err_release_tx, err_release_rx) = mpsc::channel();

        let doc_a = doc.clone();
        let cache_a = retry_cache.clone();
        let calls_a = Arc::clone(&retry_calls);
        let leader = std::thread::spawn(move || {
            verify_document_file_cached_with_hasher(&doc_a, &cache_a, |_p| {
                calls_a.fetch_add(1, Ordering::SeqCst);
                err_entered_tx.send(()).unwrap();
                err_release_rx.recv_timeout(timeout).unwrap();
                Err(CoreError::InvalidGraph("transient read failure".into()))
            })
        });

        err_entered_rx.recv_timeout(timeout).unwrap();

        let doc_b = doc.clone();
        let cache_b = retry_cache.clone();
        let calls_b = Arc::clone(&retry_calls);
        let follower = std::thread::spawn(move || {
            verify_document_file_cached_with_hasher(&doc_b, &cache_b, |p| {
                calls_b.fetch_add(1, Ordering::SeqCst);
                hash_file(p)
            })
        });

        std::thread::sleep(Duration::from_millis(25));
        err_release_tx.send(()).unwrap();

        assert!(leader.join().unwrap().is_err());
        let recovered = follower.join().unwrap().unwrap();
        assert_eq!(recovered.state, DocumentSourceState::Ok);
        assert_eq!(retry_calls.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn verify_document_file_atomic_takeover_prevents_old_task_from_publishing_after_read_218() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::mpsc;
        use std::time::Duration;

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("takeover-race.txt");
        std::fs::write(&path, "initial takeover corpus bytes").unwrap();

        let db = Database::open_in_memory().unwrap();
        let doc = db.register_document(&path).unwrap();
        let timeout = Duration::from_secs(5);

        // 1. Takeover completes normally after the old hash already finished reading
        //    but before publishing: old task must NOT publish `Ok`, and must wait for
        //    and return the superseding indexing pass's status.
        {
            let cache = SourceVerificationCache::new();
            let (read_done_tx, read_done_rx) = mpsc::channel();
            let (release_old_tx, release_old_rx) = mpsc::channel();
            let (old_done_tx, old_done_rx) = mpsc::channel();

            let doc_old = doc.clone();
            let cache_old = cache.clone();
            let old_handle = std::thread::spawn(move || {
                let res = verify_document_file_cached_with_cancel_hasher(
                    &doc_old,
                    &cache_old,
                    |file, _p, superseded| {
                        let digest = hash_open_file_with_cancel(file, superseded)?;
                        // Barrier: file read is completely finished, result not yet published.
                        read_done_tx.send(()).unwrap();
                        release_old_rx.recv_timeout(timeout).unwrap();
                        Ok(digest)
                    },
                );
                let _ = old_done_tx.send(res);
            });

            read_done_rx.recv_timeout(timeout).unwrap();

            // Windowed-TXT indexing takes over leadership while old hash is poised to publish.
            let index_flight = cache
                .takeover_or_begin_external_leader(&doc.id, &path, &doc.file_hash)
                .expect("indexing must take over ordinary in-flight slot");

            release_old_tx.send(()).unwrap();

            // Old task lost publication rights and must stay blocked until indexing completes.
            assert!(
                matches!(
                    old_done_rx.recv_timeout(Duration::from_millis(80)),
                    Err(mpsc::RecvTimeoutError::Timeout)
                ),
                "superseded old task must not publish Ok before the superseding indexing pass finishes"
            );

            let superseded_status = DocumentSourceStatus {
                document_id: doc.id.clone(),
                state: DocumentSourceState::Changed,
                current_file_hash: Some("replacement-index-hash".to_owned()),
                file_size_bytes: Some(99),
            };
            index_flight.complete(superseded_status.clone());

            let old_result = old_done_rx.recv_timeout(timeout).unwrap().unwrap();
            old_handle.join().unwrap();
            assert_eq!(old_result, superseded_status);
        }

        // 2. Takeover is cancelled after the old hash already finished reading:
        //    old task must NOT publish `Ok` before cancellation, must not pollute
        //    the session cache, and must re-enter bounded retry to observe current bytes.
        {
            let cache = SourceVerificationCache::new();
            let attempts = Arc::new(AtomicUsize::new(0));
            let (read_done_tx, read_done_rx) = mpsc::channel();
            let (release_old_tx, release_old_rx) = mpsc::channel();
            let (old_done_tx, old_done_rx) = mpsc::channel();

            let doc_old = doc.clone();
            let cache_old = cache.clone();
            let attempts_old = Arc::clone(&attempts);
            let old_handle = std::thread::spawn(move || {
                let res = verify_document_file_cached_with_cancel_hasher(
                    &doc_old,
                    &cache_old,
                    |file, _p, superseded| {
                        let attempt = attempts_old.fetch_add(1, Ordering::SeqCst) + 1;
                        let digest = hash_open_file_with_cancel(file, superseded)?;
                        if attempt == 1 {
                            read_done_tx.send(()).unwrap();
                            release_old_rx.recv_timeout(timeout).unwrap();
                        }
                        Ok(digest)
                    },
                );
                let _ = old_done_tx.send(res);
            });

            read_done_rx.recv_timeout(timeout).unwrap();

            let index_flight = cache
                .takeover_or_begin_external_leader(&doc.id, &path, &doc.file_hash)
                .expect("indexing must take over ordinary in-flight slot");

            release_old_tx.send(()).unwrap();

            // Old task must remain blocked waiting on the superseding index pass.
            assert!(
                matches!(
                    old_done_rx.recv_timeout(Duration::from_millis(80)),
                    Err(mpsc::RecvTimeoutError::Timeout)
                ),
                "superseded old task must not publish Ok before the superseding indexing pass cancels"
            );

            // Mutate file on disk and cancel the indexing pass (drop guard without completing).
            let updated_bytes = b"updated bytes after cancelled indexing takeover";
            std::fs::write(&path, updated_bytes).unwrap();
            let expected_new_hash = hash_file(&path).unwrap();
            drop(index_flight);

            let old_result = old_done_rx.recv_timeout(timeout).unwrap().unwrap();
            old_handle.join().unwrap();
            assert_eq!(attempts.load(Ordering::SeqCst), 2);
            assert_eq!(old_result.state, DocumentSourceState::Changed);
            assert_eq!(
                old_result.current_file_hash.as_deref(),
                Some(expected_new_hash.as_str())
            );
            assert_eq!(old_result.file_size_bytes, Some(updated_bytes.len() as u64));
        }
    }

    #[test]
    fn verify_document_file_atomic_takeover_handles_io_errors_218() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::mpsc;
        use std::time::Duration;

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("takeover-io-error.txt");
        let bytes = b"initial takeover io-error corpus bytes";
        std::fs::write(&path, bytes).unwrap();

        let db = Database::open_in_memory().unwrap();
        let doc = db.register_document(&path).unwrap();
        let timeout = Duration::from_secs(5);

        // 1. Indexing takes over before old hash returns an ordinary I/O error;
        //    indexing succeeds -> original caller receives indexing's result, not Err.
        {
            let cache = SourceVerificationCache::new();
            let (entered_tx, entered_rx) = mpsc::channel();
            let (release_old_tx, release_old_rx) = mpsc::channel();
            let (old_done_tx, old_done_rx) = mpsc::channel();

            let doc_old = doc.clone();
            let cache_old = cache.clone();
            let old_handle = std::thread::spawn(move || {
                let res = verify_document_file_cached_with_cancel_hasher(
                    &doc_old,
                    &cache_old,
                    |_file, _p, _superseded| {
                        entered_tx.send(()).unwrap();
                        release_old_rx.recv_timeout(timeout).unwrap();
                        Err(CoreError::Io(std::io::Error::new(
                            std::io::ErrorKind::Interrupted,
                            "simulated ordinary read error",
                        )))
                    },
                );
                let _ = old_done_tx.send(res);
            });

            entered_rx.recv_timeout(timeout).unwrap();

            let index_flight = cache
                .takeover_or_begin_external_leader(&doc.id, &path, &doc.file_hash)
                .expect("indexing must take over ordinary in-flight slot");

            release_old_tx.send(()).unwrap();

            // Superseded caller must NOT receive Err while the superseding indexing pass is still running.
            assert!(
                matches!(
                    old_done_rx.recv_timeout(Duration::from_millis(80)),
                    Err(mpsc::RecvTimeoutError::Timeout)
                ),
                "superseded verification must wait on indexing instead of returning an early I/O error"
            );

            let indexed_status = DocumentSourceStatus {
                document_id: doc.id.clone(),
                state: DocumentSourceState::Ok,
                current_file_hash: Some(doc.file_hash.clone()),
                file_size_bytes: Some(bytes.len() as u64),
            };
            index_flight.complete(indexed_status.clone());

            let old_result = old_done_rx.recv_timeout(timeout).unwrap().unwrap();
            old_handle.join().unwrap();
            assert_eq!(old_result, indexed_status);
        }

        // 2. Indexing takes over before old hash returns an ordinary I/O error;
        //    indexing cancels -> original caller enters bounded retry and succeeds.
        {
            let cache = SourceVerificationCache::new();
            let attempts = Arc::new(AtomicUsize::new(0));
            let (entered_tx, entered_rx) = mpsc::channel();
            let (release_old_tx, release_old_rx) = mpsc::channel();
            let (old_done_tx, old_done_rx) = mpsc::channel();

            let doc_old = doc.clone();
            let cache_old = cache.clone();
            let attempts_old = Arc::clone(&attempts);
            let old_handle = std::thread::spawn(move || {
                let res = verify_document_file_cached_with_cancel_hasher(
                    &doc_old,
                    &cache_old,
                    |file, _p, superseded| {
                        let attempt = attempts_old.fetch_add(1, Ordering::SeqCst) + 1;
                        if attempt == 1 {
                            entered_tx.send(()).unwrap();
                            release_old_rx.recv_timeout(timeout).unwrap();
                            return Err(CoreError::Io(std::io::Error::other(
                                "simulated transient read error before cancel",
                            )));
                        }
                        hash_open_file_with_cancel(file, superseded)
                    },
                );
                let _ = old_done_tx.send(res);
            });

            entered_rx.recv_timeout(timeout).unwrap();

            let index_flight = cache
                .takeover_or_begin_external_leader(&doc.id, &path, &doc.file_hash)
                .expect("indexing must take over ordinary in-flight slot");

            release_old_tx.send(()).unwrap();

            assert!(
                matches!(
                    old_done_rx.recv_timeout(Duration::from_millis(80)),
                    Err(mpsc::RecvTimeoutError::Timeout)
                ),
                "superseded verification must wait until indexing cancels before retrying"
            );

            drop(index_flight);

            let old_result = old_done_rx.recv_timeout(timeout).unwrap().unwrap();
            old_handle.join().unwrap();
            assert_eq!(attempts.load(Ordering::SeqCst), 2);
            assert_eq!(old_result.state, DocumentSourceState::Ok);
            assert_eq!(
                old_result.current_file_hash.as_deref(),
                Some(doc.file_hash.as_str())
            );
            assert_eq!(old_result.file_size_bytes, Some(bytes.len() as u64));
        }

        // 3. Without takeover, an ordinary I/O error is returned directly to the caller
        //    and the slot is released so subsequent verifications succeed.
        {
            let cache = SourceVerificationCache::new();
            let err = verify_document_file_cached_with_cancel_hasher(
                &doc,
                &cache,
                |_file, _p, _superseded| {
                    Err(CoreError::Io(std::io::Error::new(
                        std::io::ErrorKind::PermissionDenied,
                        "simulated permission denied",
                    )))
                },
            )
            .expect_err("unsuperseded I/O error must propagate");
            match err {
                CoreError::Io(io_err) => {
                    assert_eq!(io_err.kind(), std::io::ErrorKind::PermissionDenied);
                    assert_eq!(io_err.to_string(), "simulated permission denied");
                }
                other => panic!("expected CoreError::Io, got {other:?}"),
            }

            let recovered = verify_document_file_cached(&doc, &cache).unwrap();
            assert_eq!(recovered.state, DocumentSourceState::Ok);
        }
    }

    /// Issue #234: opening a different file at a previously used path supports
    /// both "Use updated file" (#214) and "Open as a new document" (detaching the
    /// old document so later opens/edits resolve to the new document while the
    /// old document keeps its records intact and remains relinkable).
    #[test]
    fn same_path_different_file_supports_open_as_new_and_use_updated_file_234() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("app.sqlite");
        let mut db = Database::open(&db_path).unwrap();

        let paper_path = dir.path().join("paper.pdf");
        let bytes_a = b"%PDF-1.4\nPaper A original content";
        let bytes_b = b"%PDF-1.4\nPaper B completely unrelated content";
        let bytes_b_v2 = b"%PDF-1.4\nPaper B revised in place";
        std::fs::write(&paper_path, bytes_a).unwrap();

        let doc_a = db.register_document(&paper_path).unwrap();
        let nb = db.create_notebook("Study").unwrap();
        let pdf_anchor = AnchorLocation::Pdf {
            page_index: 0,
            rects: vec![NormalizedRect {
                x: 0.1,
                y: 0.1,
                width: 0.2,
                height: 0.05,
            }],
            page_spans: None,
        };
        let excerpt_a = db
            .create_excerpt(&CreateExcerptInput {
                document_id: doc_a.id.clone(),
                notebook_id: nb.id.clone(),
                anchor: pdf_anchor.clone(),
                excerpt_text: Some("Paper A passage".to_owned()),
                excerpt_image_png: None,
                color: "#fde047".to_owned(),
                parent_node_id: None,
                pos_x: 0.0,
                pos_y: 0.0,
                location_label: Some("Page 1".to_owned()),
                expected_file_hash: Some(doc_a.file_hash.clone()),
            })
            .unwrap();
        let bookmark_a = db
            .create_bookmark(&CreateBookmarkInput {
                document_id: doc_a.id.clone(),
                anchor: pdf_anchor.clone(),
                label: Some("Page 1".to_owned()),
                expected_file_hash: Some(doc_a.file_hash.clone()),
            })
            .unwrap();

        // Replace `paper.pdf` with unrelated Paper B; move Paper A to archive.
        let archived_a = dir.path().join("paper-a-archive.pdf");
        std::fs::write(&archived_a, bytes_a).unwrap();
        std::fs::write(&paper_path, bytes_b).unwrap();

        // Registering `paper.pdf` initially resolves to `doc_a` with preserved hash (`Changed`).
        let reopened = db.register_document(&paper_path).unwrap();
        assert_eq!(reopened.id, doc_a.id);
        assert_eq!(reopened.file_hash, doc_a.file_hash);
        assert_eq!(
            db.verify_document_source(&doc_a.id).unwrap().state,
            DocumentSourceState::Changed
        );

        // Choice 1: Open as a new document.
        let opened_new = db.open_as_new_document(&doc_a.id).unwrap();
        let doc_b = opened_new.document;
        let detached_a = opened_new.detached_document;
        assert_ne!(doc_b.id, doc_a.id);
        assert_eq!(doc_b.file_path, doc_a.file_path);
        assert_eq!(doc_b.path_detached_at, None);
        assert_eq!(doc_b.file_hash, hash_file(&paper_path).unwrap());
        assert_eq!(detached_a.id, doc_a.id);
        assert_eq!(detached_a.file_hash, doc_a.file_hash);
        assert!(detached_a.path_detached_at.is_some());

        // Old document's highlights, bookmarks, and cards remain completely untouched,
        // and the new document has none of them.
        let graph = db.load_notebook_graph(&nb.id).unwrap();
        assert_eq!(graph.annotations.len(), 1);
        assert_eq!(graph.annotations[0].id, excerpt_a.annotation.id);
        assert_eq!(graph.annotations[0].document_id, doc_a.id);
        assert_eq!(graph.cards.len(), 1);
        assert_eq!(graph.cards[0].id, excerpt_a.card.id);
        let bookmarks = db.list_bookmarks().unwrap();
        assert_eq!(bookmarks.len(), 1);
        assert_eq!(bookmarks[0].id, bookmark_a.id);
        assert_eq!(bookmarks[0].document_id, doc_a.id);

        // Detached old document reports `Missing`, cannot be read via `document_path`,
        // and rejects `confirm_relink_in_place`.
        assert_eq!(
            db.verify_document_source(&doc_a.id).unwrap().state,
            DocumentSourceState::Missing
        );
        assert!(matches!(
            db.document_path(&doc_a.id),
            Err(CoreError::Io(ref err)) if err.kind() == std::io::ErrorKind::NotFound
        ));
        assert!(matches!(
            db.confirm_relink_in_place(&doc_a.id),
            Err(CoreError::InvalidGraph(_))
        ));
        assert!(matches!(
            db.open_as_new_document(&doc_a.id),
            Err(CoreError::InvalidGraph(_))
        ));
        assert_eq!(
            db.verify_document_source(&doc_b.id).unwrap().state,
            DocumentSourceState::Ok
        );

        // Relinking detached `doc_a` onto `paper.pdf` (now owned by unrecorded `doc_b`)
        // must be rejected without deleting `doc_b`.
        assert!(matches!(
            db.relink_document(&doc_a.id, &paper_path),
            Err(CoreError::InvalidGraph(_))
        ));
        assert!(db.get_document(&doc_b.id).is_ok());

        // Reopening `paper.pdf` unchanged MUST resolve to `doc_b`, not `doc_a`
        // (even though `doc_a` has records and `doc_b` has none).
        let reopened_b = db.register_document(&paper_path).unwrap();
        assert_eq!(reopened_b.id, doc_b.id);
        assert_eq!(reopened_b.file_hash, doc_b.file_hash);

        // Editing `paper.pdf` in place later and reopening MUST resolve to `doc_b`
        // (keeping `doc_b`'s hash so `doc_b` shows `Changed`), and "Use updated file"
        // updates `doc_b` without touching `doc_a`.
        std::fs::write(&paper_path, bytes_b_v2).unwrap();
        let reopened_b_edited = db.register_document(&paper_path).unwrap();
        assert_eq!(reopened_b_edited.id, doc_b.id);
        assert_eq!(reopened_b_edited.file_hash, doc_b.file_hash);
        assert_eq!(
            db.verify_document_source(&doc_b.id).unwrap().state,
            DocumentSourceState::Changed
        );
        let updated_b = db.confirm_relink_in_place(&doc_b.id).unwrap();
        assert_eq!(updated_b.document.id, doc_b.id);
        assert!(updated_b.content_changed);
        assert_eq!(
            updated_b.document.file_hash,
            hash_file(&paper_path).unwrap()
        );

        // Attempting `open_as_new_document` when on-disk bytes match `doc_b` fails cleanly.
        assert!(matches!(
            db.open_as_new_document(&doc_b.id),
            Err(CoreError::InvalidGraph(_))
        ));

        // Old document stays in `list_documents` and can be relinked when its original
        // file is found at `archived_a`, clearing `path_detached_at` while `doc_b`
        // continues owning `paper.pdf`.
        assert_eq!(db.list_documents().unwrap().len(), 2);
        let relinked_a = db.relink_document(&doc_a.id, &archived_a).unwrap();
        assert_eq!(relinked_a.document.id, doc_a.id);
        assert!(!relinked_a.content_changed);
        assert_eq!(relinked_a.document.path_detached_at, None);
        assert_eq!(relinked_a.document.file_path, archived_a.to_string_lossy());
        assert_eq!(
            db.verify_document_source(&doc_a.id).unwrap().state,
            DocumentSourceState::Ok
        );
        assert_eq!(
            db.verify_document_source(&doc_b.id).unwrap().state,
            DocumentSourceState::Ok
        );

        // Choice 2 ("Use updated file" on unrelated bytes at the same path) still
        // works as in #214, keeping `doc_a`'s highlights, bookmarks, and cards.
        std::fs::write(&archived_a, b"%PDF-1.4\nPaper A edited in place").unwrap();
        let reopened_a = db.register_document(&archived_a).unwrap();
        assert_eq!(reopened_a.id, doc_a.id);
        assert_eq!(
            db.verify_document_source(&doc_a.id).unwrap().state,
            DocumentSourceState::Changed
        );
        let confirmed_a = db.confirm_relink_in_place(&doc_a.id).unwrap();
        assert!(confirmed_a.content_changed);
        assert_eq!(confirmed_a.document.id, doc_a.id);
        let graph_after = db.load_notebook_graph(&nb.id).unwrap();
        assert_eq!(graph_after.annotations[0].id, excerpt_a.annotation.id);
        assert_eq!(graph_after.cards[0].id, excerpt_a.card.id);
        assert_eq!(db.list_bookmarks().unwrap()[0].id, bookmark_a.id);
    }

    /// Issue #234: reopening a detached document's original bytes by hash
    /// reattaches it cleanly, and opening as new when the new bytes already
    /// match another registered document reuses that document by hash.
    #[test]
    fn open_as_new_document_reuses_hash_match_and_hash_reopen_reattaches_234() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = Database::open(&dir.path().join("app.sqlite")).unwrap();

        let path_a = dir.path().join("paper.txt");
        let path_b = dir.path().join("other.txt");
        std::fs::write(&path_a, "Original A text\n").unwrap();
        std::fs::write(&path_b, "Existing B text\n").unwrap();

        let doc_a = db.register_document(&path_a).unwrap();
        let doc_b = db.register_document(&path_b).unwrap();

        // Overwrite `paper.txt` with B's exact bytes.
        std::fs::write(&path_a, "Existing B text\n").unwrap();
        let opened = db.open_as_new_document(&doc_a.id).unwrap();
        assert_eq!(opened.document.id, doc_b.id);
        assert_eq!(opened.document.file_path, path_a.to_string_lossy());
        assert_eq!(opened.document.path_detached_at, None);
        assert!(opened.detached_document.path_detached_at.is_some());

        // Opening A's original bytes from a restored copy reattaches A cleanly.
        let restored_a = dir.path().join("restored-a.txt");
        std::fs::write(&restored_a, "Original A text\n").unwrap();
        let reattached = db.register_document(&restored_a).unwrap();
        assert_eq!(reattached.id, doc_a.id);
        assert_eq!(reattached.path_detached_at, None);
        assert_eq!(
            db.verify_document_source(&doc_a.id).unwrap().state,
            DocumentSourceState::Ok
        );
    }

    #[test]
    fn v24_database_migrates_to_v25_with_null_path_detached_at_234() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("v24.sqlite3");
        let file_path = dir.path().join("doc.txt");
        std::fs::write(&file_path, "legacy doc").unwrap();
        let hash = hash_file(&file_path).unwrap();

        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
            for (index, sql) in MIGRATIONS.iter().take(24).enumerate() {
                conn.execute_batch(sql).unwrap();
                conn.pragma_update(None, "user_version", (index + 1) as i64)
                    .unwrap();
            }
            conn.execute(
                "INSERT INTO documents (id, title, file_path, file_hash, format, encoding)
                 VALUES ('doc-v24', 'doc', ?1, ?2, 'txt', 'utf-8')",
                params![file_path.to_string_lossy(), hash],
            )
            .unwrap();
        }

        let db = Database::open(&db_path).unwrap();
        assert_eq!(db.schema_version().unwrap() as usize, MIGRATIONS.len());
        let doc = db.get_document("doc-v24").unwrap();
        assert_eq!(doc.path_detached_at, None);
        assert_eq!(
            db.verify_document_source("doc-v24").unwrap().state,
            DocumentSourceState::Ok
        );
    }

    /// Finding 1 (#234): `open_as_new_document` must respect managed-library
    /// access guards for both symlink-replaced slots and pending-recovery slots.
    #[test]
    fn open_as_new_document_rejects_managed_symlink_and_pending_recovery_slots_234() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("app.sqlite");
        let mut db = Database::open(&db_path).unwrap();
        let lib = db.managed_library().unwrap().clone();

        // Case 1: pending staged-deletion recovery file at the managed slot.
        let original_bytes = b"Original managed book content\n";
        let replacement_bytes = b"Replaced file written onto pending managed slot\n";
        let seed_path = dir.path().join("seed-pending.txt");
        std::fs::write(&seed_path, original_bytes).unwrap();
        let orig_hash = hash_file(&seed_path).unwrap();
        std::fs::remove_file(&seed_path).unwrap();

        let managed_pending_path = lib
            .target_path(DocumentFormat::Txt, &orig_hash, "txt")
            .unwrap();
        std::fs::create_dir_all(managed_pending_path.parent().unwrap()).unwrap();
        std::fs::write(&managed_pending_path, original_bytes).unwrap();
        let ImportDocumentResult::Created(pending_doc) = db
            .import_document(
                &managed_pending_path,
                &orig_hash,
                "Pending Book",
                DocumentFormat::Txt,
            )
            .unwrap()
        else {
            panic!("expected Created");
        };

        let lease = lib.try_acquire_publish_exclusive_lock().unwrap().unwrap();
        let staged = lib
            .stage_managed_file_for_deletion(&managed_pending_path, &lease)
            .unwrap()
            .expect("staged deletion");
        std::mem::forget(staged);
        drop(lease);

        // Place a different regular file at the pending-recovery slot.
        std::fs::write(&managed_pending_path, replacement_bytes).unwrap();

        let err = db.open_as_new_document(&pending_doc.id).unwrap_err();
        assert!(
            matches!(err, CoreError::Io(ref io_err) if io_err.kind() == std::io::ErrorKind::NotFound),
            "pending-recovery managed slot must be rejected with Io(NotFound), got {err:?}"
        );
        let hashed_replacement = hash_file_with_fingerprint(&managed_pending_path).unwrap();
        let err_with_hash = db
            .open_as_new_document_with_hashed_file(
                &pending_doc.id,
                &managed_pending_path,
                &hashed_replacement,
                false,
            )
            .unwrap_err();
        assert!(
            matches!(err_with_hash, CoreError::Io(ref io_err) if io_err.kind() == std::io::ErrorKind::NotFound),
            "with_hashed_file must also re-check managed slot under publish lock, got {err_with_hash:?}"
        );
        assert_eq!(
            db.get_document(&pending_doc.id).unwrap().path_detached_at,
            None,
            "old record must remain bound when blocked"
        );
        assert_eq!(
            db.list_documents().unwrap().len(),
            1,
            "no new document may be created for a pending-recovery slot"
        );

        // Case 2 (Unix): managed slot replaced by a symlink pointing to an external file.
        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;

            let orig_sym_bytes = b"Original synced book before symlink hijack\n";
            let seed_sym = dir.path().join("seed-sym.txt");
            std::fs::write(&seed_sym, orig_sym_bytes).unwrap();
            let sym_hash = hash_file(&seed_sym).unwrap();
            std::fs::remove_file(&seed_sym).unwrap();

            let managed_sym_path = lib
                .target_path(DocumentFormat::Txt, &sym_hash, "txt")
                .unwrap();
            std::fs::write(&managed_sym_path, orig_sym_bytes).unwrap();
            let ImportDocumentResult::Created(sym_doc) = db
                .import_document(
                    &managed_sym_path,
                    &sym_hash,
                    "Symlink Book",
                    DocumentFormat::Txt,
                )
                .unwrap()
            else {
                panic!("expected Created");
            };

            let outside_dir = tempfile::tempdir().unwrap();
            let outside_secret = outside_dir.path().join("outside-secret.txt");
            std::fs::write(&outside_secret, b"EXTERNAL SECRET BYTES\n").unwrap();

            std::fs::remove_file(&managed_sym_path).unwrap();
            symlink(&outside_secret, &managed_sym_path).unwrap();

            let sym_err = db.open_as_new_document(&sym_doc.id).unwrap_err();
            assert!(
                matches!(sym_err, CoreError::Io(ref io_err) if io_err.kind() == std::io::ErrorKind::NotFound),
                "symlink-occupied managed slot must be rejected with Io(NotFound), got {sym_err:?}"
            );
            let hashed_outside = hash_file_with_fingerprint(&outside_secret).unwrap();
            let sym_err_with_hash = db
                .open_as_new_document_with_hashed_file(
                    &sym_doc.id,
                    &managed_sym_path,
                    &hashed_outside,
                    false,
                )
                .unwrap_err();
            assert!(
                matches!(sym_err_with_hash, CoreError::Io(ref io_err) if io_err.kind() == std::io::ErrorKind::NotFound),
                "with_hashed_file must reject symlink-occupied managed slot under publish lock, got {sym_err_with_hash:?}"
            );
            assert_eq!(
                db.get_document(&sym_doc.id).unwrap().path_detached_at,
                None,
                "old symlink-slot record must remain bound"
            );
            assert_eq!(
                db.list_documents().unwrap().len(),
                2,
                "no new document may be created from a symlink-occupied managed slot"
            );
        }
    }

    /// Finding 2 (#234): `open_as_new_document` must preserve the registered
    /// document's format even when the canonicalized symlink target has a
    /// different extension (e.g. `paper.pdf -> download.txt`) or no extension,
    /// including for hash-reuse checks and same-path detach scoping.
    #[cfg(unix)]
    #[test]
    fn open_as_new_document_preserves_registered_format_across_symlink_targets_234() {
        use std::os::unix::fs::symlink;

        let dir = tempfile::tempdir().unwrap();
        let mut db = Database::open(&dir.path().join("app.sqlite")).unwrap();

        // 1. Target has a different extension: `paper.pdf -> download.txt`.
        let target_txt = dir.path().join("download.txt");
        let link_pdf = dir.path().join("paper.pdf");
        std::fs::write(&target_txt, b"%PDF-1.4\nSymlink PDF v1").unwrap();
        symlink(&target_txt, &link_pdf).unwrap();

        let doc_pdf_1 = db.register_document(&link_pdf).unwrap();
        assert_eq!(doc_pdf_1.format, DocumentFormat::Pdf);

        // Replace target bytes with a different PDF and open as new -> MUST stay Pdf.
        std::fs::write(&target_txt, b"%PDF-1.4\nSymlink PDF v2").unwrap();
        let opened_v2 = db.open_as_new_document(&doc_pdf_1.id).unwrap();
        assert_eq!(opened_v2.document.format, DocumentFormat::Pdf);
        assert_ne!(opened_v2.document.id, doc_pdf_1.id);
        assert!(opened_v2.detached_document.path_detached_at.is_some());

        // 2. Target has NO extension: `bare.pdf -> payload`.
        let target_noext = dir.path().join("payload");
        let link_noext = dir.path().join("bare.pdf");
        std::fs::write(&target_noext, b"%PDF-1.4\nNo-ext PDF v1").unwrap();
        symlink(&target_noext, &link_noext).unwrap();

        let doc_noext_1 = db.register_document(&link_noext).unwrap();
        assert_eq!(doc_noext_1.format, DocumentFormat::Pdf);

        std::fs::write(&target_noext, b"%PDF-1.4\nNo-ext PDF v2").unwrap();
        let opened_noext_v2 = db.open_as_new_document(&doc_noext_1.id).unwrap();
        assert_eq!(opened_noext_v2.document.format, DocumentFormat::Pdf);

        // 3. New content already matches an existing PDF vs an existing TXT by hash:
        //    format check MUST use `existing.format` (`Pdf`), NOT `.txt` from `download.txt`.
        let existing_pdf_path = dir.path().join("known.pdf");
        let known_pdf_bytes = b"%PDF-1.4\nAlready registered PDF";
        std::fs::write(&existing_pdf_path, known_pdf_bytes).unwrap();
        let known_pdf = db.register_document(&existing_pdf_path).unwrap();

        let existing_txt_path = dir.path().join("known.txt");
        let known_txt_bytes = b"Already registered plain text";
        std::fs::write(&existing_txt_path, known_txt_bytes).unwrap();
        let _known_txt = db.register_document(&existing_txt_path).unwrap();

        // Matching an existing TXT hash from a PDF record must be rejected as UnsupportedFormat.
        std::fs::write(&target_txt, known_txt_bytes).unwrap();
        assert!(matches!(
            db.open_as_new_document(&opened_v2.document.id),
            Err(CoreError::UnsupportedFormat(_))
        ));
        assert_eq!(
            db.get_document(&opened_v2.document.id)
                .unwrap()
                .path_detached_at,
            None,
            "rejected format mismatch must leave previous record bound"
        );

        // Matching an existing PDF hash succeeds and reuses `known_pdf` as Pdf.
        std::fs::write(&target_txt, known_pdf_bytes).unwrap();
        let reused_pdf = db.open_as_new_document(&opened_v2.document.id).unwrap();
        assert_eq!(reused_pdf.document.id, known_pdf.id);
        assert_eq!(reused_pdf.document.format, DocumentFormat::Pdf);
        assert!(reused_pdf.detached_document.path_detached_at.is_some());
    }

    /// Finding 3 (#234): when a detached document A reclaims its original path
    /// by content hash (after B was opened as new and bookmarked there), ownership
    /// transfers atomically from B to A so subsequent edits resolve to A while B
    /// keeps its bookmarks intact. Restoring A at a different free path leaves B
    /// untouched at the original path.
    #[test]
    fn reclaiming_occupied_path_on_hash_reopen_transfers_ownership_and_preserves_other_records_234()
    {
        let dir = tempfile::tempdir().unwrap();
        let mut db = Database::open(&dir.path().join("app.sqlite")).unwrap();

        let paper_path = dir.path().join("paper.pdf");
        let bytes_a = b"%PDF-1.4\nPaper A original";
        let bytes_a_edited = b"%PDF-1.4\nPaper A edited after restore";
        let bytes_b = b"%PDF-1.4\nPaper B unrelated";
        std::fs::write(&paper_path, bytes_a).unwrap();

        let doc_a = db.register_document(&paper_path).unwrap();
        std::fs::write(&paper_path, bytes_b).unwrap();
        let opened_b = db.open_as_new_document(&doc_a.id).unwrap();
        let doc_b = opened_b.document;

        let pdf_anchor = AnchorLocation::Pdf {
            page_index: 0,
            rects: vec![NormalizedRect {
                x: 0.1,
                y: 0.1,
                width: 0.2,
                height: 0.05,
            }],
            page_spans: None,
        };
        let bookmark_b = db
            .create_bookmark(&CreateBookmarkInput {
                document_id: doc_b.id.clone(),
                anchor: pdf_anchor,
                label: Some("B bookmark".to_owned()),
                expected_file_hash: Some(doc_b.file_hash.clone()),
            })
            .unwrap();

        // Restore A's original bytes back to `paper.pdf` and reopen -> A reclaims `paper.pdf`
        // and B is atomically detached.
        std::fs::write(&paper_path, bytes_a).unwrap();
        let restored_a = db.register_document(&paper_path).unwrap();
        assert_eq!(restored_a.id, doc_a.id);
        assert_eq!(restored_a.path_detached_at, None);
        assert!(
            db.get_document(&doc_b.id)
                .unwrap()
                .path_detached_at
                .is_some(),
            "B must be detached when A reclaims paper.pdf"
        );
        assert_eq!(
            db.verify_document_source(&doc_b.id).unwrap().state,
            DocumentSourceState::Missing
        );

        // Edit A in place at `paper.pdf` and reopen -> MUST resolve to A (not B!).
        std::fs::write(&paper_path, bytes_a_edited).unwrap();
        let edited_a = db.register_document(&paper_path).unwrap();
        assert_eq!(edited_a.id, doc_a.id);
        assert_eq!(edited_a.file_hash, doc_a.file_hash);
        assert_eq!(
            db.verify_document_source(&doc_a.id).unwrap().state,
            DocumentSourceState::Changed
        );
        // B's bookmark still belongs to B.
        let all_bookmarks = db.list_bookmarks().unwrap();
        assert_eq!(all_bookmarks.len(), 1);
        assert_eq!(all_bookmarks[0].id, bookmark_b.id);
        assert_eq!(all_bookmarks[0].document_id, doc_b.id);

        // Also verify restoring a detached document at a DIFFERENT free path leaves
        // the current owner of `paper.pdf` untouched and healthy.
        let free_b_path = dir.path().join("archive-b.pdf");
        std::fs::write(&free_b_path, bytes_b).unwrap();
        let restored_b_elsewhere = db.register_document(&free_b_path).unwrap();
        assert_eq!(restored_b_elsewhere.id, doc_b.id);
        assert_eq!(restored_b_elsewhere.path_detached_at, None);
        assert_eq!(
            db.get_document(&doc_a.id).unwrap().path_detached_at,
            None,
            "restoring B at another free path must not detach A"
        );
        assert_eq!(
            db.verify_document_source(&doc_b.id).unwrap().state,
            DocumentSourceState::Ok
        );
    }

    /// Finding 4 (#234): `verify_lan_target_in_tx` must reject a detached
    /// document with `NotFound("document_file")` even when another file sits at
    /// the same path, protecting Recent visibility, cursor, and bookmarks.
    #[test]
    fn verify_lan_target_rejects_detached_document_for_recent_cursor_and_bookmarks_234() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = Database::open(&dir.path().join("app.sqlite")).unwrap();

        let file_path = dir.path().join("book.txt");
        std::fs::write(&file_path, "Book A line 1\nBook A line 2\n").unwrap();
        let doc_a = db.register_document(&file_path).unwrap();
        let hidden_a = db.hide_document_from_recent(&doc_a.id).unwrap();
        assert!(hidden_a.hidden_from_recent_at.is_some());

        // Replace `book.txt` with Book B and open B as a new document, detaching A.
        std::fs::write(&file_path, "Book B completely different\n").unwrap();
        let opened_b = db.open_as_new_document(&doc_a.id).unwrap();
        assert!(opened_b.detached_document.path_detached_at.is_some());

        // All three LAN target-guarded writes using A's pre-detach snapshot must fail
        // with `NotFound { entity: "document_file", .. }` and write nothing.
        let restore_err = db
            .restore_document_to_recent_for_target(&doc_a.id, &doc_a.file_hash, &doc_a.file_path)
            .unwrap_err();
        assert!(matches!(
            restore_err,
            CoreError::NotFound {
                entity: "document_file",
                ..
            }
        ));

        let next_cursor = CursorSnapshot {
            anchor: Some(AnchorLocation::Txt {
                start_byte_offset: 0,
                end_byte_offset: 6,
                line_index: 0,
            }),
            progress: Some(0.5),
        };
        let cursor_err = db
            .replace_cursor_if_for_target(
                &doc_a.id,
                &doc_a.file_hash,
                &doc_a.file_path,
                &CursorSnapshot::default(),
                &next_cursor,
            )
            .unwrap_err();
        assert!(matches!(
            cursor_err,
            CoreError::NotFound {
                entity: "document_file",
                ..
            }
        ));

        let bm_entry = ImportBookmarkEntry {
            anchor: AnchorLocation::Txt {
                start_byte_offset: 0,
                end_byte_offset: 6,
                line_index: 0,
            },
            label: Some("Line 1".to_owned()),
            created_at: Some("2026-01-01T00:00:00.000Z".to_owned()),
        };
        let bm_err = db
            .import_bookmarks_for_target(
                &doc_a.id,
                &doc_a.file_hash,
                &doc_a.file_path,
                &[bm_entry],
                &ImportLimits::default(),
            )
            .unwrap_err();
        assert!(matches!(
            bm_err,
            CoreError::NotFound {
                entity: "document_file",
                ..
            }
        ));

        // Verify nothing was mutated on A.
        let after_a = db.get_document(&doc_a.id).unwrap();
        assert!(after_a.hidden_from_recent_at.is_some());
        assert_eq!(after_a.last_cursor_anchor, None);
        assert_eq!(after_a.last_progress, None);
        assert!(db.list_bookmarks().unwrap().is_empty());
    }

    #[test]
    fn epub_bilingual_swapped_persists_and_rejects_non_epub() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("study.db");
        let epub_path = dir.path().join("book.epub");
        let txt_path = dir.path().join("notes.txt");
        std::fs::write(&epub_path, b"epub").unwrap();
        std::fs::write(&txt_path, b"text").unwrap();

        let db = Database::open(&db_path).unwrap();
        let epub = db.register_document(&epub_path).unwrap();
        let txt = db.register_document(&txt_path).unwrap();
        assert!(!epub.epub_bilingual_swapped);

        let swapped = db.set_document_bilingual_swapped(&epub.id, true).unwrap();
        assert!(swapped.epub_bilingual_swapped);

        assert!(matches!(
            db.set_document_bilingual_swapped(&txt.id, true),
            Err(CoreError::InvalidPreferences(_))
        ));
        assert!(matches!(
            db.set_document_bilingual_swapped("missing", true),
            Err(CoreError::NotFound { .. })
        ));
        drop(db);

        let reopened = Database::open(&db_path).unwrap();
        assert!(
            reopened
                .get_document(&epub.id)
                .unwrap()
                .epub_bilingual_swapped
        );
        let unswapped = reopened
            .set_document_bilingual_swapped(&epub.id, false)
            .unwrap();
        assert!(!unswapped.epub_bilingual_swapped);
    }
}
