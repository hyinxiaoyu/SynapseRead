//! The asset protocol scope, derived from the `documents` table.
//!
//! `tauri.conf.json` declares an empty scope. Everything the webview may load
//! is granted here, so there is one definition of what is readable: see
//! `docs/adr/0001-path-scope.md`.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use synapse_core::CoreResult;
use synapse_core::db::{
    OpenAsNewCommitOutcome, RelinkCommitOutcome, canonicalize_if_symlink,
    hash_document_for_registration, hash_document_for_relink_with_fingerprint,
};
use synapse_core::domain::{
    Document, DocumentFormat, DroppedDocumentError, DroppedDocumentsPayload,
    DuplicatePdfLayoutResolution, OpenAsNewDocumentResult, PickDocumentResult,
    RelinkDocumentResult,
};
use synapse_core::fs_reader::{HashedFile, hash_file_with_fingerprint};
use tauri::{Manager, Runtime};

use crate::error::{IpcError, IpcResult};
use crate::state::AppState;

/// Emitted after native OS drag-and-drop paths are registered.
pub const DOCUMENTS_DROPPED_EVENT: &str = "synapse://documents-dropped";

/// Allows exactly these documents' files. `allow_file` escapes glob characters,
/// so a file named `[a]*.pdf` grants only itself. Any symlink path also grants
/// its canonical target so Tauri's asset protocol never hits `read_link` on a
/// relative symlink (#227).
pub fn grant_documents<R: Runtime>(app: &impl Manager<R>, documents: &[Document]) -> IpcResult<()> {
    let scope = app.asset_protocol_scope();
    for document in documents {
        let stored = Path::new(&document.file_path);
        scope
            .allow_file(stored)
            .map_err(|error| IpcError::internal(error.to_string()))?;
        let canonical = canonicalize_if_symlink(stored);
        if canonical != stored {
            scope
                .allow_file(&canonical)
                .map_err(|error| IpcError::internal(error.to_string()))?;
        }
    }
    Ok(())
}

/// Grants everything the database says the webview may load: every registered
/// document, plus the capture directory. Scopes are not persisted between
/// launches, so this runs at every startup.
///
/// Managed-library paths awaiting staged-deletion recovery (or occupied by a
/// symlink inside `<app-data>/library/`) are skipped by both symlink
/// normalization and asset-protocol granting so an external symlink target is
/// never adopted into the database or exposed to the webview (#225).
pub fn grant_all<R: Runtime>(app: &impl Manager<R>, state: &AppState) -> IpcResult<()> {
    let database = state.database()?;
    // Heal any already-registered symlink rows from earlier versions (#227)
    // before granting scopes and before the webview reads `list_documents`.
    database.normalize_symlink_document_paths()?;
    let pending_recovery = database.pending_recovery_library_filenames()?;
    let managed_library = database.managed_library();
    let grantable_documents: Vec<Document> = database
        .list_documents()?
        .into_iter()
        .filter(|doc| {
            if doc.path_detached_at.is_some() {
                return false;
            }
            let stored = Path::new(&doc.file_path);
            let Some(library) = managed_library else {
                return true;
            };
            if library.path_targets_library_filename(stored, &pending_recovery) {
                return false;
            }
            if library.path_in_library_dir_nofollow(stored)
                && std::fs::symlink_metadata(stored).is_ok_and(|meta| meta.file_type().is_symlink())
            {
                return false;
            }
            true
        })
        .collect();
    grant_documents(app, &grantable_documents)?;
    if let Some(captures) = database.captures_directory() {
        // Not recursive, and the glob skips dotfiles such as in-progress writes.
        // The database beside this directory stays out of scope.
        std::fs::create_dir_all(&captures)
            .map_err(|error| IpcError::internal(error.to_string()))?;
        app.asset_protocol_scope()
            .allow_directory(&captures, false)
            .map_err(|error| IpcError::internal(error.to_string()))?;
    }
    Ok(())
}

/// Registers a path that came from a native source, then makes it loadable.
///
/// Hashing runs outside the database lock so large files do not stall other
/// commands.
#[cfg_attr(not(test), allow(dead_code))]
pub fn register_and_grant<R: Runtime>(app: &impl Manager<R>, path: &Path) -> IpcResult<Document> {
    register_and_grant_with_hasher(app, path, hash_document_for_registration)
}

/// Registers the file at `path`, grants asset-protocol access, and reports any
/// same-path documents detached in the same transaction (#234).
pub fn register_and_grant_with_detached<R: Runtime>(
    app: &impl Manager<R>,
    path: &Path,
) -> IpcResult<PickDocumentResult> {
    let (document, detached_document_ids) =
        register_and_grant_with_hasher_and_detached(app, path, hash_document_for_registration)?;
    Ok(PickDocumentResult {
        document,
        detached_document_ids,
    })
}

pub(crate) fn register_and_grant_with_hasher<R, F>(
    app: &impl Manager<R>,
    path: &Path,
    hasher: F,
) -> IpcResult<Document>
where
    R: Runtime,
    F: FnOnce(&Path) -> CoreResult<String>,
{
    register_and_grant_with_hasher_and_detached(app, path, hasher).map(|(doc, _)| doc)
}

fn register_and_grant_with_hasher_and_detached<R, F>(
    app: &impl Manager<R>,
    path: &Path,
    hasher: F,
) -> IpcResult<(Document, Vec<String>)>
where
    R: Runtime,
    F: FnOnce(&Path) -> CoreResult<String>,
{
    let file_hash = hasher(path)?;
    let (document, detached_ids) = app
        .state::<AppState>()
        .database()?
        .register_document_with_hash_and_detached(path, &file_hash)?;
    grant_documents(app, std::slice::from_ref(&document))?;
    Ok((document, detached_ids))
}

/// Relinks an existing document to a replacement path from the native picker,
/// then grants asset-protocol access to the new file.
///
/// The existing record is read under a brief lock, file hashing runs outside
/// the lock, and commit rechecks format and hash uniqueness in a transaction.
#[cfg(test)]
pub fn relink_and_grant<R: Runtime>(
    app: &impl Manager<R>,
    document_id: &str,
    path: &Path,
) -> IpcResult<RelinkDocumentResult> {
    relink_and_grant_with_layout_resolution(app, document_id, path, None)
}

pub fn relink_and_grant_with_layout_resolution<R: Runtime>(
    app: &impl Manager<R>,
    document_id: &str,
    path: &Path,
    duplicate_layout_resolution: Option<&DuplicatePdfLayoutResolution>,
) -> IpcResult<RelinkDocumentResult> {
    relink_and_grant_with_hashers_and_layout_resolution(
        app,
        document_id,
        path,
        duplicate_layout_resolution,
        hash_document_for_relink_with_fingerprint,
        hash_document_for_relink_with_fingerprint,
    )
}

#[cfg(test)]
pub(crate) fn relink_and_grant_with_hasher<R, F>(
    app: &impl Manager<R>,
    document_id: &str,
    path: &Path,
    hasher: F,
) -> IpcResult<RelinkDocumentResult>
where
    R: Runtime,
    F: FnOnce(DocumentFormat, &Path) -> CoreResult<HashedFile>,
{
    relink_and_grant_with_hashers_and_layout_resolution(
        app,
        document_id,
        path,
        None,
        hasher,
        hash_document_for_relink_with_fingerprint,
    )
}

#[cfg(test)]
pub(crate) fn relink_and_grant_with_hashers<R, F1, F2>(
    app: &impl Manager<R>,
    document_id: &str,
    path: &Path,
    duplicate_layout_resolution: Option<&DuplicatePdfLayoutResolution>,
    hash_initial: F1,
    hash_reverify: F2,
) -> IpcResult<RelinkDocumentResult>
where
    R: Runtime,
    F1: FnOnce(DocumentFormat, &Path) -> CoreResult<HashedFile>,
    F2: FnMut(DocumentFormat, &Path) -> CoreResult<HashedFile>,
{
    relink_and_grant_with_hashers_and_layout_resolution(
        app,
        document_id,
        path,
        duplicate_layout_resolution,
        hash_initial,
        hash_reverify,
    )
}

fn relink_and_grant_with_hashers_and_layout_resolution<R, F1, F2>(
    app: &impl Manager<R>,
    document_id: &str,
    path: &Path,
    duplicate_layout_resolution: Option<&DuplicatePdfLayoutResolution>,
    hash_initial: F1,
    mut hash_reverify: F2,
) -> IpcResult<RelinkDocumentResult>
where
    R: Runtime,
    F1: FnOnce(DocumentFormat, &Path) -> CoreResult<HashedFile>,
    F2: FnMut(DocumentFormat, &Path) -> CoreResult<HashedFile>,
{
    let existing = app
        .state::<AppState>()
        .database()?
        .get_document(document_id)?;
    let hashed = hash_initial(existing.format, path)?;
    let mut content_reverified = false;
    for _ in 0..2 {
        let outcome = app
            .state::<AppState>()
            .database()?
            .relink_document_with_hashed_file(
                document_id,
                path,
                &hashed,
                duplicate_layout_resolution,
                content_reverified,
            )?;
        match outcome {
            RelinkCommitOutcome::Completed(result) => {
                let result = *result;
                if result.layout_conflict.is_none() {
                    app.state::<AppState>()
                        .source_verifications
                        .invalidate(document_id);
                    if let Some(removed_id) = result.removed_document_id.as_deref() {
                        app.state::<AppState>()
                            .source_verifications
                            .invalidate(removed_id);
                    }
                    grant_documents(app, std::slice::from_ref(&result.document))?;
                }
                return Ok(result);
            }
            RelinkCommitOutcome::NeedsOffLockContentVerification => {
                // DB lock is released here: perform the second content read strictly off-lock (#214).
                let reverified = hash_reverify(existing.format, path)?;
                if reverified != hashed {
                    return Err(synapse_core::CoreError::InvalidGraph(
                        "the file changed on disk while confirming — please verify and try again"
                            .to_owned(),
                    )
                    .into());
                }
                content_reverified = true;
            }
            RelinkCommitOutcome::PathChanged => {
                return Err(synapse_core::CoreError::InvalidGraph(
                    "the file changed on disk while confirming — please verify and try again"
                        .to_owned(),
                )
                .into());
            }
        }
    }
    Err(synapse_core::CoreError::InvalidGraph(
        "the file changed on disk while confirming — please verify and try again".to_owned(),
    )
    .into())
}

/// Confirms an in-place modification to a document's already-registered source
/// file outside the database lock, rechecking both the stored path and the
/// hashed file's identity/version before commit, then granting asset-protocol
/// access (#214, #227).
pub fn confirm_relink_in_place_and_grant<R: Runtime>(
    app: &impl Manager<R>,
    document_id: &str,
    duplicate_layout_resolution: Option<&DuplicatePdfLayoutResolution>,
) -> IpcResult<RelinkDocumentResult> {
    confirm_relink_in_place_and_grant_with_hashers(
        app,
        document_id,
        duplicate_layout_resolution,
        hash_file_with_fingerprint,
        hash_file_with_fingerprint,
    )
}

#[cfg(test)]
pub(crate) fn confirm_relink_in_place_and_grant_with_hasher<R, F>(
    app: &impl Manager<R>,
    document_id: &str,
    duplicate_layout_resolution: Option<&DuplicatePdfLayoutResolution>,
    hasher: F,
) -> IpcResult<RelinkDocumentResult>
where
    R: Runtime,
    F: FnMut(&Path) -> CoreResult<HashedFile>,
{
    confirm_relink_in_place_and_grant_with_hashers(
        app,
        document_id,
        duplicate_layout_resolution,
        hasher,
        hash_file_with_fingerprint,
    )
}

pub(crate) fn confirm_relink_in_place_and_grant_with_hashers<R, F1, F2>(
    app: &impl Manager<R>,
    document_id: &str,
    duplicate_layout_resolution: Option<&DuplicatePdfLayoutResolution>,
    mut hash_initial: F1,
    mut hash_reverify: F2,
) -> IpcResult<RelinkDocumentResult>
where
    R: Runtime,
    F1: FnMut(&Path) -> CoreResult<HashedFile>,
    F2: FnMut(&Path) -> CoreResult<HashedFile>,
{
    const MAX_CONFIRM_ATTEMPTS: usize = 8;

    for _ in 0..MAX_CONFIRM_ATTEMPTS {
        let snapshot = app
            .state::<AppState>()
            .database()?
            .get_document(document_id)?;
        let path = PathBuf::from(&snapshot.file_path);
        let hashed = hash_initial(&path)?;
        let mut content_reverified = false;
        for _ in 0..2 {
            let outcome = app
                .state::<AppState>()
                .database()?
                .confirm_relink_in_place_with_hashed_file(
                    document_id,
                    &path,
                    &hashed,
                    duplicate_layout_resolution,
                    content_reverified,
                )?;
            match outcome {
                RelinkCommitOutcome::Completed(result) => {
                    let result = *result;
                    if result.layout_conflict.is_none() {
                        app.state::<AppState>()
                            .source_verifications
                            .invalidate(document_id);
                        if let Some(removed_id) = result.removed_document_id.as_deref() {
                            app.state::<AppState>()
                                .source_verifications
                                .invalidate(removed_id);
                        }
                        grant_documents(app, std::slice::from_ref(&result.document))?;
                    }
                    return Ok(result);
                }
                RelinkCommitOutcome::PathChanged => break,
                RelinkCommitOutcome::NeedsOffLockContentVerification => {
                    // DB lock is released here: perform the second content read strictly off-lock (#214).
                    let reverified = hash_reverify(&path)?;
                    if reverified != hashed {
                        return Err(synapse_core::CoreError::InvalidGraph(
                            "the file changed on disk while confirming — please verify and try again"
                                .to_owned(),
                        )
                        .into());
                    }
                    content_reverified = true;
                }
            }
        }
    }

    Err(IpcError::internal(format!(
        "document {document_id} path changed repeatedly during in-place confirmation"
    )))
}

/// Registers the changed file at `document_id`'s path as a separate document,
/// detaching `document_id` from that path in one transaction and granting
/// asset-protocol access to the new document (#234).
pub fn open_as_new_document_and_grant<R: Runtime>(
    app: &impl Manager<R>,
    document_id: &str,
) -> IpcResult<OpenAsNewDocumentResult> {
    open_as_new_document_and_grant_with_hashers(
        app,
        document_id,
        hash_file_with_fingerprint,
        hash_file_with_fingerprint,
    )
}

pub(crate) fn open_as_new_document_and_grant_with_hashers<R, F1, F2>(
    app: &impl Manager<R>,
    document_id: &str,
    mut hash_initial: F1,
    mut hash_reverify: F2,
) -> IpcResult<OpenAsNewDocumentResult>
where
    R: Runtime,
    F1: FnMut(&Path) -> CoreResult<HashedFile>,
    F2: FnMut(&Path) -> CoreResult<HashedFile>,
{
    const MAX_CONFIRM_ATTEMPTS: usize = 8;

    for _ in 0..MAX_CONFIRM_ATTEMPTS {
        let path = {
            let state = app.state::<AppState>();
            let db = state.database()?;
            let snapshot = db.get_document(document_id)?;
            if snapshot.path_detached_at.is_some() {
                return Err(synapse_core::CoreError::InvalidGraph(
                    "this document is no longer linked to its previous path — choose Relink file… to locate it"
                        .to_owned(),
                )
                .into());
            }
            let path = PathBuf::from(&snapshot.file_path);
            if db.is_managed_path_blocked_for_access(&path)? {
                return Err(synapse_core::CoreError::Io(std::io::Error::new(
                    std::io::ErrorKind::NotFound,
                    "managed document copy is awaiting recovery",
                ))
                .into());
            }
            path
        };
        let hashed = hash_initial(&path)?;
        let mut content_reverified = false;
        for _ in 0..2 {
            let outcome = app
                .state::<AppState>()
                .database()?
                .open_as_new_document_with_hashed_file(
                    document_id,
                    &path,
                    &hashed,
                    content_reverified,
                )?;
            match outcome {
                OpenAsNewCommitOutcome::Completed(result) => {
                    let result = *result;
                    let cache = &app.state::<AppState>().source_verifications;
                    cache.invalidate(document_id);
                    cache.invalidate(&result.document.id);
                    for extra_id in &result.additional_detached_document_ids {
                        cache.invalidate(extra_id);
                    }
                    grant_documents(app, std::slice::from_ref(&result.document))?;
                    return Ok(result);
                }
                OpenAsNewCommitOutcome::PathChanged => break,
                OpenAsNewCommitOutcome::NeedsOffLockContentVerification => {
                    if app
                        .state::<AppState>()
                        .database()?
                        .is_managed_path_blocked_for_access(&path)?
                    {
                        return Err(synapse_core::CoreError::Io(std::io::Error::new(
                            std::io::ErrorKind::NotFound,
                            "managed document copy is awaiting recovery",
                        ))
                        .into());
                    }
                    let reverified = hash_reverify(&path)?;
                    if reverified != hashed {
                        return Err(synapse_core::CoreError::InvalidGraph(
                            "the file changed on disk while confirming — please verify and try again"
                                .to_owned(),
                        )
                        .into());
                    }
                    content_reverified = true;
                }
            }
        }
    }

    Err(IpcError::internal(format!(
        "document {document_id} path changed repeatedly while opening as a new document"
    )))
}

fn dropped_file_name(path: &Path) -> String {
    path.file_name()
        .and_then(|name| {
            let text = name.to_string_lossy();
            (!text.is_empty()).then(|| text.into_owned())
        })
        .unwrap_or_else(|| path.display().to_string())
}

static NEXT_DROP_BATCH_SEQ: AtomicU64 = AtomicU64::new(1);

/// Allocates a strictly increasing sequence number for a native OS drop event
/// before background registration starts (#130).
pub fn next_drop_batch_seq() -> u64 {
    NEXT_DROP_BATCH_SEQ.fetch_add(1, Ordering::Relaxed)
}

/// Registers every supported file dropped onto the window from the OS and
/// grants its asset scope, returning every path that could not be opened with
/// its display filename and stable error code (#130).
#[cfg_attr(not(test), allow(dead_code))]
pub fn register_dropped_paths<R: Runtime>(
    app: &impl Manager<R>,
    paths: &[PathBuf],
) -> DroppedDocumentsPayload {
    register_dropped_paths_with_seq(app, paths, Some(next_drop_batch_seq()))
}

/// Same as [`register_dropped_paths`], tagging the payload with a sequence
/// number assigned when the OS drop event was received (#130).
pub fn register_dropped_paths_with_seq<R: Runtime>(
    app: &impl Manager<R>,
    paths: &[PathBuf],
    batch_seq: Option<u64>,
) -> DroppedDocumentsPayload {
    register_dropped_paths_with_seq_and_hasher(
        app,
        paths,
        batch_seq,
        hash_document_for_registration,
    )
}

pub(crate) fn register_dropped_paths_with_seq_and_hasher<R, F>(
    app: &impl Manager<R>,
    paths: &[PathBuf],
    batch_seq: Option<u64>,
    mut hasher: F,
) -> DroppedDocumentsPayload
where
    R: Runtime,
    F: FnMut(&Path) -> CoreResult<String>,
{
    let mut documents = Vec::with_capacity(paths.len());
    let mut errors = Vec::new();
    let mut detached_document_ids = Vec::new();
    for path in paths {
        match register_and_grant_with_hasher_and_detached(app, path, |target| hasher(target)) {
            Ok((document, detached_ids)) => {
                documents.push(document);
                for id in detached_ids {
                    if !detached_document_ids.contains(&id) {
                        detached_document_ids.push(id);
                    }
                }
            }
            Err(err) => errors.push(DroppedDocumentError {
                file_name: dropped_file_name(path),
                code: err.code().to_owned(),
                message: err.message().to_owned(),
            }),
        }
    }
    DroppedDocumentsPayload {
        documents,
        errors,
        batch_seq,
        detached_document_ids,
    }
}
