//! Managed library storage, atomic staging, format magic validation, and
//! sole-connection startup reconciliation (ADR 0008, LS-05).
//!
//! Files imported over LAN are staged in `<app-data>/sync-staging/` and
//! atomically published into `<app-data>/library/<sha256>.<ext>`. Neither
//! directory lives inside `captures/`, and neither is directory-granted to
//! the webview asset scope (ADR 0001).

use std::collections::HashSet;
use std::ffi::OsString;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::domain::DocumentFormat;
use crate::fs_reader::hash_file;
use crate::{CoreError, CoreResult};

const SYNC_STAGING_DIR: &str = "sync-staging";
const LIBRARY_DIR: &str = "library";
const PUBLISH_LOCK_FILE: &str = ".library-publish.lock";
const DELETE_INTENT_PREFIX: &str = "delete-";
const DELETE_INTENT_SUFFIX: &str = ".intent.json";
const DELETE_TRASH_SUFFIX: &str = ".trash";

const PDF_MAGIC: &[u8] = b"%PDF-";
const ZIP_LOCAL_HEADER_SIG: &[u8] = b"PK\x03\x04";
const ZIP_CENTRAL_DIR_SIG: &[u8] = b"PK\x01\x02";
const ZIP_EOCD_SIG: &[u8] = b"PK\x05\x06";
const EPUB_MIMETYPE_ENTRY: &[u8] = b"mimetype";
const EPUB_MIMETYPE_VALUE: &[u8] = b"application/epub+zip";
const EPUB_CONTAINER_ENTRY: &[u8] = b"META-INF/container.xml";

const MAX_ZIP_TAIL_BYTES: u64 = 22 + 65_535;
const MAX_CENTRAL_DIR_BYTES: usize = 16 * 1024 * 1024;
const MAX_MIMETYPE_BYTES: usize = 256;

/// Summary of files reconciled by [`ManagedLibrary::reconcile`] and
/// [`ManagedLibrary::reconcile_with_commits`].
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct ReconcileReport {
    pub removed_staging_entries: usize,
    pub removed_library_files: usize,
    pub restored_staged_deletions: usize,
    pub purged_committed_deletions: usize,
    pub preserved_staging_entries: usize,
}

/// Durable intent journal persisted inside `<app-data>/sync-staging/` BEFORE
/// moving a managed-library file out of `<app-data>/library/` (#225).
///
/// Storing validated single-segment file names (never arbitrary paths) ensures
/// startup recovery can only operate strictly within `<app-data>/sync-staging/`
/// and `<app-data>/library/`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StagedDeletionIntent {
    token: String,
    staged_file_name: String,
    original_file_name: String,
}

/// Platform file identity captured when creating a staged `.part` file so
/// `finish()` and `cancel()`/`Drop` never operate on a file substituted
/// mid-transfer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FileIdentity {
    #[cfg(unix)]
    dev: u64,
    #[cfg(unix)]
    ino: u64,
}

impl FileIdentity {
    #[cfg(unix)]
    pub fn from_metadata(meta: &fs::Metadata) -> Self {
        use std::os::unix::fs::MetadataExt;
        Self {
            dev: meta.dev(),
            ino: meta.ino(),
        }
    }

    #[cfg(unix)]
    fn matches(self, meta: &fs::Metadata) -> bool {
        use std::os::unix::fs::MetadataExt;
        meta.dev() == self.dev && meta.ino() == self.ino
    }

    #[cfg(not(unix))]
    fn matches(self, _meta: &fs::Metadata) -> bool {
        true
    }
}

/// Sink used by [`StagedFile`] while streaming bytes to disk.
///
/// Production code uses [`std::fs::File`]; tests can inject a writer that
/// simulates `ENOSPC` / `EDQUOT` deterministically.
pub trait StageWriter: Write + Send {
    fn sync_file(&mut self) -> io::Result<()>;

    fn file_identity(&self) -> Option<FileIdentity> {
        None
    }
}

impl StageWriter for File {
    fn sync_file(&mut self) -> io::Result<()> {
        self.sync_all()
    }

    #[cfg(unix)]
    fn file_identity(&self) -> Option<FileIdentity> {
        self.metadata()
            .ok()
            .map(|meta| FileIdentity::from_metadata(&meta))
    }
}

/// Owns `<app-data>/sync-staging/` and `<app-data>/library/`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ManagedLibrary {
    data_dir: PathBuf,
}

impl ManagedLibrary {
    pub fn new(data_dir: &Path) -> Self {
        Self {
            data_dir: data_dir.to_path_buf(),
        }
    }

    pub fn library_dir(&self) -> PathBuf {
        self.data_dir.join(LIBRARY_DIR)
    }

    pub fn staging_dir(&self) -> PathBuf {
        self.data_dir.join(SYNC_STAGING_DIR)
    }

    /// Acquires a shared cross-process coordination lock on
    /// `<app-data>/.library-publish.lock`.
    ///
    /// Every DB operation that can point a `documents` row at a file
    /// (`register_document*`, `relink_document*`, and `StagedFile::finish_published`)
    /// holds a shared lease on this lock, while `PublishedFile::cleanup_if_unreferenced`
    /// requires a non-blocking exclusive lock across both the DB reference check
    /// and `remove_file`. This guarantees cleanup can never delete a file that
    /// another thread or SynapseRead instance is registering or reusing.
    pub fn acquire_publish_shared_lock(&self) -> CoreResult<PublishSharedLease> {
        let file = open_publish_lock_file(&self.data_dir)?;
        file.lock_shared().map_err(map_storage_io_error)?;
        Ok(PublishSharedLease(Some(file)))
    }

    /// Attempts to acquire a non-blocking exclusive cross-process lock on
    /// `<app-data>/.library-publish.lock`. Returns `Ok(None)` when another
    /// operation currently holds a shared or exclusive lease so callers never
    /// deadlock against `Mutex<Database>`.
    pub fn try_acquire_publish_exclusive_lock(&self) -> CoreResult<Option<PublishExclusiveLease>> {
        let file = open_publish_lock_file(&self.data_dir)?;
        match file.try_lock() {
            Ok(()) => Ok(Some(PublishExclusiveLease(Some(file)))),
            Err(fs::TryLockError::WouldBlock) => Ok(None),
            Err(fs::TryLockError::Error(err)) => Err(map_storage_io_error(err)),
        }
    }

    /// Returns `true` when `path` addresses a regular file (or missing entry)
    /// directly inside `<app-data>/library/`, without traversing symlinks out
    /// of `<app-data>`.
    pub fn contains_path(&self, path: &Path) -> bool {
        let Some(file_name) = path.file_name() else {
            return false;
        };
        if !matches!(
            Path::new(file_name).components().next(),
            Some(std::path::Component::Normal(_))
        ) {
            return false;
        }
        let Some(parent) = path.parent() else {
            return false;
        };

        let raw_library_dir = self.library_dir();
        match fs::symlink_metadata(&raw_library_dir) {
            Ok(meta) => {
                if meta.file_type().is_symlink() || !meta.is_dir() {
                    return false;
                }
                let Ok(canonical_data_dir) = fs::canonicalize(&self.data_dir) else {
                    return false;
                };
                let Ok(canonical_library_dir) = fs::canonicalize(&raw_library_dir) else {
                    return false;
                };
                if canonical_library_dir != canonical_data_dir.join(LIBRARY_DIR) {
                    return false;
                }
                match fs::symlink_metadata(path) {
                    Ok(entry_meta) => {
                        if entry_meta.file_type().is_symlink() || !entry_meta.is_file() {
                            return false;
                        }
                        fs::canonicalize(path)
                            .ok()
                            .and_then(|canon| canon.parent().map(|p| p == canonical_library_dir))
                            == Some(true)
                    }
                    Err(err) if err.kind() == io::ErrorKind::NotFound => {
                        parent == raw_library_dir
                            || fs::canonicalize(parent).ok().as_deref()
                                == Some(canonical_library_dir.as_path())
                    }
                    Err(_) => false,
                }
            }
            Err(err) if err.kind() == io::ErrorKind::NotFound => {
                if parent == raw_library_dir {
                    return true;
                }
                fs::canonicalize(&self.data_dir)
                    .ok()
                    .is_some_and(|canon| parent == canon.join(LIBRARY_DIR))
            }
            Err(_) => false,
        }
    }

    /// Returns `true` when `path` addresses a direct child slot inside
    /// `<app-data>/library/` (based on its parent directory, NEVER following
    /// a leaf symlink at `path`), regardless of whether `path` is missing,
    /// a regular file, a directory, or a symlink (#225).
    pub fn path_in_library_dir_nofollow(&self, path: &Path) -> bool {
        let Some(file_name) = path.file_name() else {
            return false;
        };
        let mut components = Path::new(file_name).components();
        if !matches!(components.next(), Some(Component::Normal(_))) || components.next().is_some() {
            return false;
        }
        let Some(parent) = path.parent() else {
            return false;
        };
        let raw_library_dir = self.library_dir();
        if parent == raw_library_dir {
            return true;
        }
        if let Ok(Some(canonical_library_dir)) = self.resolve_safe_managed_dir(LIBRARY_DIR)
            && fs::canonicalize(parent).ok().as_deref() == Some(canonical_library_dir.as_path())
        {
            return true;
        }
        fs::canonicalize(&self.data_dir)
            .ok()
            .is_some_and(|canon| parent == canon.join(LIBRARY_DIR))
    }

    /// Returns `true` when `path` addresses a `<app-data>/library/<name>` slot
    /// whose `<name>` is in `filenames`, without following a leaf symlink (#225).
    pub fn path_targets_library_filename(
        &self,
        path: &Path,
        filenames: &HashSet<OsString>,
    ) -> bool {
        if filenames.is_empty() {
            return false;
        }
        let Some(file_name) = path.file_name() else {
            return false;
        };
        filenames.contains(file_name) && self.path_in_library_dir_nofollow(path)
    }

    /// Scans `<app-data>/sync-staging/` for uncommitted staged deletions whose
    /// `.trash` payload is still waiting to be restored into `<app-data>/library/`
    /// and returns their original managed-library filenames (#225).
    pub fn pending_recovery_filenames(
        &self,
        committed_tokens: &HashSet<String>,
    ) -> CoreResult<HashSet<OsString>> {
        let mut pending = HashSet::new();
        let Some(canonical_staging_dir) = self.resolve_safe_managed_dir(SYNC_STAGING_DIR)? else {
            return Ok(pending);
        };
        for entry in fs::read_dir(&canonical_staging_dir)? {
            let entry = entry?;
            let name = entry.file_name();
            let Some(name_str) = name.to_str() else {
                continue;
            };
            if !name_str.starts_with(DELETE_INTENT_PREFIX)
                || !name_str.ends_with(DELETE_INTENT_SUFFIX)
            {
                continue;
            }
            let intent_path = entry.path();
            let Ok(meta) = fs::symlink_metadata(&intent_path) else {
                continue;
            };
            if meta.file_type().is_symlink() || !meta.is_file() {
                continue;
            }
            let Some(intent) = fs::read(&intent_path)
                .ok()
                .and_then(|bytes| serde_json::from_slice::<StagedDeletionIntent>(&bytes).ok())
                .filter(|intent| {
                    is_safe_single_filename(&intent.staged_file_name)
                        && is_safe_single_filename(&intent.original_file_name)
                        && intent.staged_file_name
                            == format!(
                                "{DELETE_INTENT_PREFIX}{}{DELETE_TRASH_SUFFIX}",
                                intent.token
                            )
                })
            else {
                continue;
            };
            if committed_tokens.contains(&intent.token) {
                continue;
            }
            let staged_path = canonical_staging_dir.join(&intent.staged_file_name);
            if fs::symlink_metadata(&staged_path)
                .is_ok_and(|m| !m.file_type().is_symlink() && m.is_file())
            {
                pending.insert(OsString::from(intent.original_file_name));
            }
        }
        Ok(pending)
    }

    /// Safely moves a regular managed-library file into `<app-data>/sync-staging/`
    /// on the same volume while holding an exclusive [`PublishExclusiveLease`],
    /// verifying non-symlink canonical containment inside `<app-data>/library/`.
    ///
    /// Persists an atomic `delete-<token>.intent.json` manifest mapping the staged
    /// file back to its original filename BEFORE moving the file so a hard crash
    /// before SQLite commits can restore the file on startup, while a crash after
    /// SQLite commits (recorded via `managed_deletion_commits`) purges it cleanly
    /// (#225). Returns `Ok(None)` if the file is already missing.
    pub fn stage_managed_file_for_deletion(
        &self,
        path: &Path,
        _lease: &PublishExclusiveLease,
    ) -> CoreResult<Option<StagedDeletion>> {
        let Some(canonical_library_dir) = self.resolve_safe_managed_dir(LIBRARY_DIR)? else {
            return Ok(None);
        };
        let meta = match fs::symlink_metadata(path) {
            Ok(meta) => meta,
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(err) => return Err(map_storage_io_error(err)),
        };
        if meta.file_type().is_symlink() || !meta.is_file() {
            return Err(CoreError::InvalidGraph(
                "managed library entry must be a regular file".into(),
            ));
        }
        let canonical_entry = fs::canonicalize(path).map_err(map_storage_io_error)?;
        if canonical_entry.parent() != Some(canonical_library_dir.as_path()) {
            return Err(CoreError::InvalidGraph(
                "file is outside the managed library directory".into(),
            ));
        }
        let Some(original_file_name) = canonical_entry
            .file_name()
            .and_then(|name| name.to_str())
            .filter(|name| is_safe_single_filename(name))
            .map(ToOwned::to_owned)
        else {
            return Err(CoreError::InvalidGraph(
                "managed library file name is invalid".into(),
            ));
        };

        let staging_dir = ensure_safe_managed_dir(&self.data_dir, SYNC_STAGING_DIR)?;
        let token = Uuid::new_v4().to_string();
        let staged_file_name = format!("{DELETE_INTENT_PREFIX}{token}{DELETE_TRASH_SUFFIX}");
        let intent_file_name = format!("{DELETE_INTENT_PREFIX}{token}{DELETE_INTENT_SUFFIX}");
        let staged_path = staging_dir.join(&staged_file_name);
        let intent_path = staging_dir.join(&intent_file_name);
        let intent = StagedDeletionIntent {
            token: token.clone(),
            staged_file_name,
            original_file_name,
        };

        write_intent_atomically(&staging_dir, &intent_path, &intent)?;

        match fs::rename(&canonical_entry, &staged_path) {
            Ok(()) => {
                best_effort_sync_dir(&canonical_library_dir);
                best_effort_sync_dir(&staging_dir);
                Ok(Some(StagedDeletion {
                    token,
                    original_path: canonical_entry,
                    staged_path,
                    intent_path,
                    committed: false,
                }))
            }
            Err(err) if err.kind() == io::ErrorKind::NotFound => {
                let _ = fs::remove_file(&intent_path);
                Ok(None)
            }
            Err(err) => {
                let _ = fs::remove_file(&intent_path);
                Err(map_storage_io_error(err))
            }
        }
    }

    /// Computes the validated content-addressed target path
    /// `<app-data>/library/<sha256>.<ext>`.
    pub fn target_path(
        &self,
        format: DocumentFormat,
        file_hash: &str,
        extension: &str,
    ) -> CoreResult<PathBuf> {
        validate_file_hash(file_hash)?;
        let ext = validate_extension(format, extension)?;
        Ok(self.library_dir().join(format!("{file_hash}.{ext}")))
    }

    /// Creates a new `.part` file in `<app-data>/sync-staging/` with `create_new`
    /// semantics so an existing staged file is never overwritten.
    pub fn begin_stage(
        &self,
        format: DocumentFormat,
        extension: &str,
        expected_hash: &str,
        expected_len: u64,
    ) -> CoreResult<StagedFile> {
        self.begin_stage_with_writer(format, extension, expected_hash, expected_len, |path| {
            let file = OpenOptions::new().write(true).create_new(true).open(path)?;
            Ok(Box::new(file))
        })
    }

    /// Same as [`Self::begin_stage`] with an injectable writer factory for
    /// deterministic `ENOSPC` / `EDQUOT` testing.
    pub fn begin_stage_with_writer<F>(
        &self,
        format: DocumentFormat,
        extension: &str,
        expected_hash: &str,
        expected_len: u64,
        writer_factory: F,
    ) -> CoreResult<StagedFile>
    where
        F: FnOnce(&Path) -> io::Result<Box<dyn StageWriter>>,
    {
        validate_file_hash(expected_hash)?;
        let validated_ext = validate_extension(format, extension)?;

        let staging_dir = ensure_safe_managed_dir(&self.data_dir, SYNC_STAGING_DIR)?;

        let part_name = format!("{expected_hash}-{}.part", Uuid::new_v4());
        let part_path = staging_dir.join(part_name);
        let writer = writer_factory(&part_path).map_err(|err| {
            let _ = fs::remove_file(&part_path);
            map_storage_io_error(err)
        })?;
        let file_identity = writer.file_identity();

        Ok(StagedFile {
            writer: Some(writer),
            part_path,
            data_dir: self.data_dir.clone(),
            file_identity,
            format,
            extension: validated_ext,
            expected_hash: expected_hash.to_owned(),
            expected_len,
            written_len: 0,
            hasher: Sha256::new(),
            finished: false,
        })
    }

    /// Resolves `<data_dir>/<subdir>` only if it is a real (non-symlink)
    /// directory whose canonical path is strictly `<canonical_data_dir>/<subdir>`.
    /// Returns `Ok(None)` if missing, a symlink, not a directory, or escaped.
    fn resolve_safe_managed_dir(&self, subdir: &str) -> CoreResult<Option<PathBuf>> {
        let candidate = self.data_dir.join(subdir);
        let meta = match fs::symlink_metadata(&candidate) {
            Ok(meta) => meta,
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(err) => return Err(err.into()),
        };
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return Ok(None);
        }
        let canonical_data_dir = fs::canonicalize(&self.data_dir)?;
        let canonical_candidate = fs::canonicalize(&candidate)?;
        if canonical_candidate != canonical_data_dir.join(subdir) {
            return Ok(None);
        }
        Ok(Some(canonical_candidate))
    }

    /// Removes leftover files in `sync-staging/` and unreferenced files in
    /// `library/` only, comparing canonicalized full paths (never hash prefixes,
    /// so `<sha256>.md` and `<sha256>.txt` remain distinct: R3-08).
    ///
    /// Never follows symlinked managed roots or symlinked child directories
    /// outside `<app-data>` (T-19).
    ///
    /// Must only be called while holding the sole-connection database lock
    /// (R3-01) so a second concurrent SynapseRead process never deletes an
    /// active transfer's `.part` or freshly published library file.
    pub fn reconcile(&self, referenced_paths: &[PathBuf]) -> CoreResult<ReconcileReport> {
        let (report, _) = self.reconcile_with_commits(referenced_paths, &HashSet::new())?;
        Ok(report)
    }

    /// Reconciles `sync-staging/` and `library/` using the set of deletion tokens
    /// committed in SQLite (`managed_deletion_commits`) (#225):
    /// - Committed staged deletions are purged safely (both `.trash` and `.intent.json`).
    /// - Uncommitted staged deletions are restored back to `<app-data>/library/<name>`.
    ///   If restoring fails (e.g. read-only `library/`), BOTH `.trash` and
    ///   `.intent.json` are preserved for retry on a future launch rather than
    ///   destroying the user's sole local copy.
    /// - Returns `(report, retained_committed_tokens)` where any committed token
    ///   whose staging files could not yet be removed is retained in SQLite until
    ///   a later startup purge succeeds.
    pub fn reconcile_with_commits(
        &self,
        referenced_paths: &[PathBuf],
        committed_tokens: &HashSet<String>,
    ) -> CoreResult<(ReconcileReport, HashSet<String>)> {
        let mut report = ReconcileReport::default();
        let mut retained_committed_tokens = HashSet::new();

        let mut preserved_library_names: HashSet<OsString> = HashSet::new();

        if let Some(canonical_staging_dir) = self.resolve_safe_managed_dir(SYNC_STAGING_DIR)? {
            let mut preserved_names: HashSet<OsString> = HashSet::new();

            // Pass 1: Process staged-deletion intent manifests before sweeping
            // ordinary staging debris so uncommitted copies are restored back
            // into `library/` (or preserved on restore failure / target conflict)
            // and committed copies are purged cleanly.
            let intent_entries: Vec<(OsString, PathBuf)> = fs::read_dir(&canonical_staging_dir)?
                .filter_map(|res| res.ok())
                .filter_map(|entry| {
                    let name = entry.file_name();
                    let name_str = name.to_str()?;
                    if name_str.starts_with(DELETE_INTENT_PREFIX)
                        && name_str.ends_with(DELETE_INTENT_SUFFIX)
                    {
                        Some((name, entry.path()))
                    } else {
                        None
                    }
                })
                .collect();

            for (intent_name, intent_path) in intent_entries {
                let Ok(meta) = fs::symlink_metadata(&intent_path) else {
                    continue;
                };
                if meta.file_type().is_symlink() || !meta.is_file() {
                    continue;
                }

                let parsed_intent = fs::read(&intent_path)
                    .ok()
                    .and_then(|bytes| serde_json::from_slice::<StagedDeletionIntent>(&bytes).ok())
                    .filter(|intent| {
                        is_safe_single_filename(&intent.staged_file_name)
                            && is_safe_single_filename(&intent.original_file_name)
                            && intent.staged_file_name
                                == format!(
                                    "{DELETE_INTENT_PREFIX}{}{DELETE_TRASH_SUFFIX}",
                                    intent.token
                                )
                    });

                let Some(intent) = parsed_intent else {
                    // Preserve a corrupt intent manifest if its paired `.trash`
                    // file still exists so we never silently discard a local copy.
                    if let Some(intent_str) = intent_name.to_str()
                        && let Some(token_part) = intent_str
                            .strip_prefix(DELETE_INTENT_PREFIX)
                            .and_then(|s| s.strip_suffix(DELETE_INTENT_SUFFIX))
                    {
                        let paired_trash_name =
                            format!("{DELETE_INTENT_PREFIX}{token_part}{DELETE_TRASH_SUFFIX}");
                        let paired_trash_path = canonical_staging_dir.join(&paired_trash_name);
                        if fs::symlink_metadata(&paired_trash_path)
                            .is_ok_and(|m| !m.file_type().is_symlink() && m.is_file())
                        {
                            preserved_names.insert(intent_name);
                            preserved_names.insert(OsString::from(paired_trash_name));
                            report.preserved_staging_entries += 1;
                        }
                    }
                    continue;
                };

                let staged_name = OsString::from(&intent.staged_file_name);
                let staged_path = canonical_staging_dir.join(&intent.staged_file_name);

                if committed_tokens.contains(&intent.token) {
                    // Deletion transaction committed: purge staged payload, then manifest.
                    let staged_removed = match fs::symlink_metadata(&staged_path) {
                        Ok(staged_meta) => {
                            if staged_meta.file_type().is_symlink() || staged_meta.is_file() {
                                remove_file_ignoring_not_found(&staged_path).is_ok()
                            } else {
                                false
                            }
                        }
                        Err(err) if err.kind() == io::ErrorKind::NotFound => true,
                        Err(_) => false,
                    };
                    if staged_removed {
                        if remove_file_ignoring_not_found(&intent_path).is_ok() {
                            report.purged_committed_deletions += 1;
                        } else {
                            preserved_names.insert(intent_name);
                            retained_committed_tokens.insert(intent.token);
                            report.preserved_staging_entries += 1;
                        }
                    } else {
                        preserved_names.insert(staged_name);
                        preserved_names.insert(intent_name);
                        retained_committed_tokens.insert(intent.token);
                        report.preserved_staging_entries += 1;
                    }
                    continue;
                }

                // Deletion transaction did NOT commit: restore the staged file
                // back to `<app-data>/library/<originalFileName>` if present.
                match fs::symlink_metadata(&staged_path) {
                    Err(err) if err.kind() == io::ErrorKind::NotFound => {
                        // Crashed before moving the file (or already restored).
                        if remove_file_ignoring_not_found(&intent_path).is_ok() {
                            report.removed_staging_entries += 1;
                        } else {
                            preserved_names.insert(intent_name);
                            report.preserved_staging_entries += 1;
                        }
                    }
                    Ok(staged_meta)
                        if !staged_meta.file_type().is_symlink() && staged_meta.is_file() =>
                    {
                        let Ok(canonical_library_dir) =
                            ensure_safe_managed_dir(&self.data_dir, LIBRARY_DIR)
                        else {
                            preserved_names.insert(staged_name);
                            preserved_names.insert(intent_name);
                            report.preserved_staging_entries += 1;
                            continue;
                        };
                        let target_path = canonical_library_dir.join(&intent.original_file_name);
                        match restore_staged_file_without_overwrite(
                            &staged_path,
                            &target_path,
                            &intent_path,
                        ) {
                            RestoreStagedOutcome::Restored { intent_removed } => {
                                best_effort_sync_dir(&canonical_library_dir);
                                best_effort_sync_dir(&canonical_staging_dir);
                                if !intent_removed {
                                    preserved_names.insert(intent_name);
                                    report.preserved_staging_entries += 1;
                                }
                                report.restored_staged_deletions += 1;
                            }
                            RestoreStagedOutcome::AlreadyIdenticalCleaned { intent_removed } => {
                                best_effort_sync_dir(&canonical_staging_dir);
                                if intent_removed {
                                    report.removed_staging_entries += 1;
                                } else {
                                    preserved_names.insert(intent_name);
                                    report.preserved_staging_entries += 1;
                                }
                            }
                            RestoreStagedOutcome::PreservedForRetry {
                                preserve_target, ..
                            } => {
                                // Restore failed or target path is occupied by a conflicting
                                // entry (directory, symlink, different-content file, or
                                // unreadable file): preserve target, staged copy, and intent
                                // manifest so recovery can succeed once the conflict clears.
                                preserved_names.insert(staged_name);
                                preserved_names.insert(intent_name);
                                if preserve_target {
                                    preserved_library_names
                                        .insert(OsString::from(&intent.original_file_name));
                                }
                                report.preserved_staging_entries += 1;
                            }
                        }
                    }
                    Ok(_) => {
                        // Unexpected symlink or directory at staged path; let sweep clean safely.
                    }
                    Err(_) => {
                        preserved_names.insert(staged_name);
                        preserved_names.insert(intent_name);
                        report.preserved_staging_entries += 1;
                    }
                }
            }

            // Pass 2: Sweep any remaining ordinary staging leftovers (`.part`,
            // `.intent.tmp`, etc.), skipping preserved staged deletions.
            for entry in fs::read_dir(&canonical_staging_dir)? {
                let entry = entry?;
                if preserved_names.contains(&entry.file_name()) {
                    continue;
                }
                let path = entry.path();
                let meta = match fs::symlink_metadata(&path) {
                    Ok(meta) => meta,
                    Err(err) if err.kind() == io::ErrorKind::NotFound => continue,
                    Err(err) => return Err(err.into()),
                };
                if meta.file_type().is_symlink() {
                    fs::remove_file(&path)?;
                } else if meta.file_type().is_dir() {
                    let canonical_child = fs::canonicalize(&path)?;
                    if !canonical_child.starts_with(&canonical_staging_dir) {
                        continue;
                    }
                    fs::remove_dir_all(&path)?;
                } else {
                    fs::remove_file(&path)?;
                }
                report.removed_staging_entries += 1;
            }
        }

        let Some(canonical_library_dir) = self.resolve_safe_managed_dir(LIBRARY_DIR)? else {
            return Ok((report, retained_committed_tokens));
        };

        let referenced_canonical: HashSet<PathBuf> = referenced_paths
            .iter()
            .filter_map(|path| fs::canonicalize(path).ok())
            .collect();

        for entry in fs::read_dir(&canonical_library_dir)? {
            let entry = entry?;
            if preserved_library_names.contains(&entry.file_name()) {
                continue;
            }
            let path = entry.path();
            let file_type = entry.file_type()?;
            if file_type.is_symlink() {
                // Never follow symlinks outside `library/`; remove unreferenced links only.
                let keep = fs::canonicalize(&path)
                    .ok()
                    .is_some_and(|canon| referenced_canonical.contains(&canon));
                if !keep {
                    fs::remove_file(&path)?;
                    report.removed_library_files += 1;
                }
                continue;
            }
            if !file_type.is_file() {
                continue;
            }
            let canonical_entry = fs::canonicalize(&path)?;
            if !canonical_entry.starts_with(&canonical_library_dir) {
                continue;
            }
            if !referenced_canonical.contains(&canonical_entry) {
                fs::remove_file(&path)?;
                report.removed_library_files += 1;
            }
        }

        Ok((report, retained_committed_tokens))
    }
}

/// An in-flight file transfer staged inside `<app-data>/sync-staging/`.
///
/// Dropping or cancelling before [`Self::finish`] succeeds deletes the `.part`
/// file automatically.
pub struct StagedFile {
    writer: Option<Box<dyn StageWriter>>,
    part_path: PathBuf,
    data_dir: PathBuf,
    file_identity: Option<FileIdentity>,
    format: DocumentFormat,
    extension: String,
    expected_hash: String,
    expected_len: u64,
    written_len: u64,
    hasher: Sha256,
    finished: bool,
}

/// Shared cross-process coordination guard on `<app-data>/.library-publish.lock`.
#[derive(Debug)]
pub struct PublishSharedLease(Option<File>);

impl Drop for PublishSharedLease {
    fn drop(&mut self) {
        if let Some(lock) = self.0.take() {
            let _ = lock.unlock();
        }
    }
}

/// Exclusive cross-process coordination guard on `<app-data>/.library-publish.lock`.
#[derive(Debug)]
pub struct PublishExclusiveLease(Option<File>);

impl Drop for PublishExclusiveLease {
    fn drop(&mut self) {
        if let Some(lock) = self.0.take() {
            let _ = lock.unlock();
        }
    }
}

/// A managed-library file moved into `<app-data>/sync-staging/` pending a
/// SQLite transaction commit (#225).
///
/// Paired with an atomic `delete-<token>.intent.json` manifest persisted BEFORE
/// the move. Dropping without calling [`Self::commit_and_purge`] automatically
/// moves the file back to `<app-data>/library/` and removes the manifest only
/// when the restore succeeds. If the process crashes before SQLite commits,
/// sole-connection startup [`ManagedLibrary::reconcile_with_commits`] restores
/// the file; if it crashes after SQLite commits (`managed_deletion_commits`),
/// startup reconciliation purges both staging files.
#[derive(Debug)]
pub struct StagedDeletion {
    token: String,
    original_path: PathBuf,
    staged_path: PathBuf,
    intent_path: PathBuf,
    committed: bool,
}

impl StagedDeletion {
    /// Returns the unique deletion token recorded in `managed_deletion_commits`
    /// inside the SQLite transaction.
    pub fn token(&self) -> &str {
        &self.token
    }

    /// Restores the staged file back to its original managed-library path
    /// without overwriting a conflicting entry (directory, symlink, different
    /// regular file, or unreadable entry). Only cleans up the staged file when
    /// the restore succeeds or the target is already a regular non-symlink file
    /// with byte-for-byte identical contents; otherwise keeps target, `.trash`,
    /// and `.intent.json` untouched for later recovery.
    pub fn rollback(mut self) -> io::Result<()> {
        self.committed = true;
        match restore_staged_file_without_overwrite(
            &self.staged_path,
            &self.original_path,
            &self.intent_path,
        ) {
            RestoreStagedOutcome::Restored { .. }
            | RestoreStagedOutcome::AlreadyIdenticalCleaned { .. } => Ok(()),
            RestoreStagedOutcome::PreservedForRetry { error, .. } => Err(error),
        }
    }

    /// Marks the SQLite deletion durable and removes both the staged payload
    /// and its intent manifest. Returns `true` when both files are gone; any
    /// remaining cleanup is retried by startup `reconcile_with_commits`.
    pub fn commit_and_purge(mut self) -> bool {
        self.committed = true;
        if remove_file_ignoring_not_found(&self.staged_path).is_ok() {
            remove_file_ignoring_not_found(&self.intent_path).is_ok()
        } else {
            false
        }
    }
}

impl Drop for StagedDeletion {
    fn drop(&mut self) {
        if !self.committed {
            let _ = restore_staged_file_without_overwrite(
                &self.staged_path,
                &self.original_path,
                &self.intent_path,
            );
        }
    }
}

enum RestoreStagedOutcome {
    Restored {
        intent_removed: bool,
    },
    AlreadyIdenticalCleaned {
        intent_removed: bool,
    },
    PreservedForRetry {
        error: io::Error,
        preserve_target: bool,
    },
}

/// Restores `staged_path` to `target_path` without clobbering any conflicting
/// entry. If `target_path` already exists, cleans up `staged_path` and
/// `intent_path` ONLY when `target_path` is a regular non-symlink file with
/// byte-for-byte identical contents; on any conflict (directory, symlink,
/// different content, or read/stat error), leaves `target_path`, `staged_path`,
/// and `intent_path` untouched (#225).
fn restore_staged_file_without_overwrite(
    staged_path: &Path,
    target_path: &Path,
    intent_path: &Path,
) -> RestoreStagedOutcome {
    let staged_meta = match fs::symlink_metadata(staged_path) {
        Ok(meta) => meta,
        Err(error) => {
            return RestoreStagedOutcome::PreservedForRetry {
                error,
                preserve_target: true,
            };
        }
    };
    if staged_meta.file_type().is_symlink() || !staged_meta.is_file() {
        return RestoreStagedOutcome::PreservedForRetry {
            error: io::Error::new(
                io::ErrorKind::InvalidInput,
                "staged deletion payload is not a regular file",
            ),
            preserve_target: true,
        };
    }

    let check_existing_target = || -> RestoreStagedOutcome {
        let target_meta = match fs::symlink_metadata(target_path) {
            Ok(meta) => meta,
            Err(error) => {
                return RestoreStagedOutcome::PreservedForRetry {
                    error,
                    preserve_target: true,
                };
            }
        };
        if target_meta.file_type().is_symlink() || !target_meta.is_file() {
            return RestoreStagedOutcome::PreservedForRetry {
                error: io::Error::new(
                    io::ErrorKind::AlreadyExists,
                    "original managed library path is occupied by a non-regular entry",
                ),
                preserve_target: true,
            };
        }
        match files_have_identical_contents(staged_path, target_path) {
            Ok(true) => match remove_file_ignoring_not_found(staged_path) {
                Ok(()) => {
                    let intent_removed = remove_file_ignoring_not_found(intent_path).is_ok();
                    RestoreStagedOutcome::AlreadyIdenticalCleaned { intent_removed }
                }
                Err(error) => RestoreStagedOutcome::PreservedForRetry {
                    error,
                    preserve_target: false,
                },
            },
            Ok(false) => RestoreStagedOutcome::PreservedForRetry {
                error: io::Error::new(
                    io::ErrorKind::AlreadyExists,
                    "original managed library path is occupied by a file with different contents",
                ),
                preserve_target: true,
            },
            Err(error) => RestoreStagedOutcome::PreservedForRetry {
                error,
                preserve_target: true,
            },
        }
    };

    match fs::symlink_metadata(target_path) {
        Ok(_) => check_existing_target(),
        Err(err) if err.kind() == io::ErrorKind::NotFound => {
            // Prefer `hard_link` + `remove_file` so restoring NEVER overwrites
            // a conflicting entry that appears concurrently at `target_path`.
            match fs::hard_link(staged_path, target_path) {
                Ok(()) => {
                    if let Some(parent) = target_path.parent() {
                        best_effort_sync_dir(parent);
                    }
                    match remove_file_ignoring_not_found(staged_path) {
                        Ok(()) => {
                            let intent_removed =
                                remove_file_ignoring_not_found(intent_path).is_ok();
                            if let Some(parent) = staged_path.parent() {
                                best_effort_sync_dir(parent);
                            }
                            RestoreStagedOutcome::Restored { intent_removed }
                        }
                        Err(error) => RestoreStagedOutcome::PreservedForRetry {
                            error,
                            preserve_target: false,
                        },
                    }
                }
                Err(err) if err.kind() == io::ErrorKind::AlreadyExists => check_existing_target(),
                Err(err) if err.kind() == io::ErrorKind::Unsupported => {
                    // Fallback for filesystems without hard-link support:
                    // re-verify the destination is still absent before renaming.
                    match fs::symlink_metadata(target_path) {
                        Ok(_) => check_existing_target(),
                        Err(check_err) if check_err.kind() == io::ErrorKind::NotFound => {
                            match fs::rename(staged_path, target_path) {
                                Ok(()) => {
                                    if let Some(parent) = target_path.parent() {
                                        best_effort_sync_dir(parent);
                                    }
                                    let intent_removed =
                                        remove_file_ignoring_not_found(intent_path).is_ok();
                                    if let Some(parent) = staged_path.parent() {
                                        best_effort_sync_dir(parent);
                                    }
                                    RestoreStagedOutcome::Restored { intent_removed }
                                }
                                Err(error) => RestoreStagedOutcome::PreservedForRetry {
                                    error,
                                    preserve_target: true,
                                },
                            }
                        }
                        Err(error) => RestoreStagedOutcome::PreservedForRetry {
                            error,
                            preserve_target: true,
                        },
                    }
                }
                Err(error) => RestoreStagedOutcome::PreservedForRetry {
                    error,
                    preserve_target: true,
                },
            }
        }
        Err(error) => RestoreStagedOutcome::PreservedForRetry {
            error,
            preserve_target: true,
        },
    }
}

fn open_regular_file_nofollow(path: &Path) -> io::Result<(File, fs::Metadata)> {
    let pre_meta = fs::symlink_metadata(path)?;
    if pre_meta.file_type().is_symlink() || !pre_meta.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "path must be a regular non-symlink file",
        ));
    }
    #[cfg(unix)]
    let expected_identity = FileIdentity::from_metadata(&pre_meta);

    let file = File::open(path)?;
    let open_meta = file.metadata()?;
    if !open_meta.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "opened path is not a regular file",
        ));
    }
    #[cfg(unix)]
    if !expected_identity.matches(&open_meta) {
        return Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            "file identity changed while opening",
        ));
    }
    let post_meta = fs::symlink_metadata(path)?;
    if post_meta.file_type().is_symlink() || !post_meta.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "path changed to a symlink or non-regular entry",
        ));
    }
    #[cfg(unix)]
    if !expected_identity.matches(&post_meta) {
        return Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            "file identity changed after opening",
        ));
    }
    Ok((file, open_meta))
}

fn read_full_or_eof(file: &mut File, buf: &mut [u8]) -> io::Result<usize> {
    let mut filled = 0;
    while filled < buf.len() {
        match file.read(&mut buf[filled..]) {
            Ok(0) => break,
            Ok(n) => filled += n,
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            Err(err) => return Err(err),
        }
    }
    Ok(filled)
}

fn files_have_identical_contents(staged_path: &Path, target_path: &Path) -> io::Result<bool> {
    let (mut staged_file, staged_meta) = open_regular_file_nofollow(staged_path)?;
    let (mut target_file, target_meta) = open_regular_file_nofollow(target_path)?;
    if staged_meta.len() != target_meta.len() {
        return Ok(false);
    }

    #[cfg(unix)]
    let target_identity = FileIdentity::from_metadata(&target_meta);

    let mut staged_buf = [0u8; 64 * 1024];
    let mut target_buf = [0u8; 64 * 1024];
    loop {
        let n_staged = read_full_or_eof(&mut staged_file, &mut staged_buf)?;
        let n_target = read_full_or_eof(&mut target_file, &mut target_buf)?;
        if n_staged != n_target || staged_buf[..n_staged] != target_buf[..n_target] {
            return Ok(false);
        }
        if n_staged == 0 {
            break;
        }
    }

    let post_target_meta = fs::symlink_metadata(target_path)?;
    if post_target_meta.file_type().is_symlink() || !post_target_meta.is_file() {
        return Ok(false);
    }
    #[cfg(unix)]
    if !target_identity.matches(&post_target_meta) {
        return Ok(false);
    }
    Ok(true)
}

fn is_safe_single_filename(name: &str) -> bool {
    if name.is_empty() || name.contains('/') || name.contains('\\') {
        return false;
    }
    let mut components = Path::new(name).components();
    matches!(components.next(), Some(Component::Normal(_))) && components.next().is_none()
}

fn remove_file_ignoring_not_found(path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(err),
    }
}

fn best_effort_sync_dir(dir: &Path) {
    if let Ok(handle) = File::open(dir) {
        let _ = handle.sync_all();
    }
}

fn write_intent_atomically(
    staging_dir: &Path,
    intent_path: &Path,
    intent: &StagedDeletionIntent,
) -> CoreResult<()> {
    let encoded = serde_json::to_vec(intent)?;
    let tmp_path = staging_dir.join(format!("{DELETE_INTENT_PREFIX}{}.intent.tmp", intent.token));
    let write_res = (|| -> io::Result<()> {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)?;
        file.write_all(&encoded)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&tmp_path, intent_path)?;
        best_effort_sync_dir(staging_dir);
        Ok(())
    })();
    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(map_storage_io_error(err));
    }
    Ok(())
}

/// RAII lease over a published (or reused) managed library file.
///
/// Holds a shared cross-process OS lock on `<app-data>/.library-publish.lock`
/// from publish/reuse through DB commit so no concurrent importer (in this
/// process or another SynapseRead instance) can delete an in-flight target
/// before it is committed to SQLite (`T-26`).
#[derive(Debug)]
pub struct PublishedFile {
    path: PathBuf,
    created: bool,
    data_dir: PathBuf,
    lease_lock: Option<File>,
}

impl PublishedFile {
    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn created(&self) -> bool {
        self.created
    }

    pub fn into_path(mut self) -> PathBuf {
        if let Some(lock) = self.lease_lock.take() {
            let _ = lock.unlock();
            drop(lock);
        }
        std::mem::take(&mut self.path)
    }

    /// Removes the managed file ONLY if:
    /// 1. This operation actually created the file (`created == true`),
    /// 2. We can acquire an exclusive cross-process lock on
    ///    `<app-data>/.library-publish.lock` (proving zero other imports are
    ///    currently in-flight between publish/reuse and DB commit), and
    /// 3. `is_referenced(&self.path)` returns `false`.
    ///
    /// If another import holds a shared lease (`WouldBlock`), the file is
    /// deliberately preserved so in-flight reuse cannot be broken; sole-
    /// connection startup `reconcile` will clean up any later orphan.
    pub fn cleanup_if_unreferenced(self, is_referenced: impl FnOnce(&Path) -> bool) -> bool {
        let mut is_referenced = Some(is_referenced);
        Self::cleanup_many_if_unreferenced([self], |path| {
            is_referenced.take().is_none_or(|f| f(path))
        }) > 0
    }

    /// Releases ALL shared leases held by `files` first, then acquires a single
    /// non-blocking exclusive cross-process lock on
    /// `<app-data>/.library-publish.lock` and deletes every `created == true`
    /// file for which `is_referenced(path)` returns `false`.
    ///
    /// Using this helper when one operation holds multiple [`PublishedFile`]s
    /// (for example, an initial `.txt` publish plus a republished `.md` copy)
    /// prevents the operation's own second shared lease from blocking cleanup.
    pub fn cleanup_many_if_unreferenced(
        files: impl IntoIterator<Item = Self>,
        mut is_referenced: impl FnMut(&Path) -> bool,
    ) -> usize {
        let mut files: Vec<Self> = files.into_iter().collect();
        for file in &mut files {
            if let Some(lock) = file.lease_lock.take() {
                let _ = lock.unlock();
                drop(lock);
            }
        }
        let candidates: Vec<Self> = files.into_iter().filter(|f| f.created).collect();
        let Some(first) = candidates.first() else {
            return 0;
        };
        let Ok(lock_file) = open_publish_lock_file(&first.data_dir) else {
            return 0;
        };
        if lock_file.try_lock().is_err() {
            // Another operation or instance still holds a shared lease; defer
            // cleanup to sole-connection startup `reconcile`.
            return 0;
        }
        let mut removed = 0usize;
        for file in &candidates {
            if !is_referenced(&file.path) && matches!(fs::remove_file(&file.path), Ok(())) {
                removed += 1;
            }
        }
        let _ = lock_file.unlock();
        drop(lock_file);
        removed
    }
}

impl Drop for PublishedFile {
    fn drop(&mut self) {
        if let Some(lock) = self.lease_lock.take() {
            let _ = lock.unlock();
        }
    }
}

fn open_publish_lock_file(data_dir: &Path) -> CoreResult<File> {
    fs::create_dir_all(data_dir).map_err(map_storage_io_error)?;
    let lock_path = data_dir.join(PUBLISH_LOCK_FILE);
    OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(lock_path)
        .map_err(map_storage_io_error)
}

impl StagedFile {
    pub fn written_bytes(&self) -> u64 {
        self.written_len
    }

    pub fn expected_bytes(&self) -> u64 {
        self.expected_len
    }

    pub fn part_path(&self) -> &Path {
        &self.part_path
    }

    /// Streams `bytes` into the `.part` file, enforcing the declared byte length
    /// and updating the incremental SHA-256 digest.
    pub fn write_chunk(&mut self, bytes: &[u8]) -> CoreResult<()> {
        let next_len = self.written_len.checked_add(bytes.len() as u64);
        if next_len.is_none_or(|len| len > self.expected_len) {
            self.cleanup_part();
            return Err(CoreError::LanSizeMismatch(format!(
                "transfer exceeded declared size of {} bytes",
                self.expected_len
            )));
        }

        let Some(writer) = self.writer.as_mut() else {
            return Err(CoreError::Io(io::Error::other(
                "staged file writer is already closed",
            )));
        };

        if let Err(err) = writer.write_all(bytes) {
            self.cleanup_part();
            return Err(map_storage_io_error(err));
        }

        self.hasher.update(bytes);
        self.written_len += bytes.len() as u64;
        Ok(())
    }

    /// Explicitly cancels the staged transfer and deletes its `.part` file.
    pub fn cancel(mut self) {
        self.cleanup_part();
    }

    /// Verifies exact length, SHA-256 hash, and format magic bytes, fsyncs the
    /// `.part` file, and atomically publishes it into
    /// `<app-data>/library/<sha256>.<ext>` (reusing an existing verified target).
    pub fn finish(self) -> CoreResult<PathBuf> {
        self.finish_published().map(PublishedFile::into_path)
    }

    /// Like [`Self::finish`], returning `(path, created)` where `created` is
    /// `true` if this call published a new file rather than reusing an existing
    /// verified target.
    pub fn finish_reporting_created(self) -> CoreResult<(PathBuf, bool)> {
        let published = self.finish_published()?;
        let created = published.created();
        Ok((published.into_path(), created))
    }

    /// Like [`Self::finish`], returning a [`PublishedFile`] holding a shared
    /// cross-process coordination lease across publish/reuse, DB commit, and
    /// optional unreferenced cleanup (`T-26`).
    pub fn finish_published(mut self) -> CoreResult<PublishedFile> {
        if self.written_len != self.expected_len {
            self.cleanup_part();
            return Err(CoreError::LanSizeMismatch(format!(
                "expected {} bytes, received {}",
                self.expected_len, self.written_len
            )));
        }

        let digest = self.hasher.clone().finalize();
        let actual_hash = hex_lower(&digest);
        if actual_hash != self.expected_hash {
            self.cleanup_part();
            return Err(CoreError::LanHashMismatch(format!(
                "expected SHA-256 {}, got {actual_hash}",
                self.expected_hash
            )));
        }

        if let Some(mut writer) = self.writer.take()
            && let Err(err) = writer.flush().and_then(|()| writer.sync_file())
        {
            drop(writer);
            self.cleanup_part();
            return Err(map_storage_io_error(err));
        }

        if let Err(err) = self.verify_part_identity(true) {
            self.cleanup_part();
            return Err(err);
        }

        if let Err(err) = self.verify_on_disk_part_hash() {
            self.cleanup_part();
            return Err(err);
        }

        if let Err(err) = validate_magic_bytes(&self.part_path, self.format) {
            self.cleanup_part();
            return Err(err);
        }

        let library_dir = match ensure_safe_managed_dir(&self.data_dir, LIBRARY_DIR) {
            Ok(dir) => dir,
            Err(err) => {
                self.cleanup_part();
                return Err(err);
            }
        };

        // Acquire a shared cross-process lease BEFORE checking or publishing
        // `target` so no concurrent importer can delete `target` while we reuse
        // or commit it (`T-26`).
        let lease_lock = match open_publish_lock_file(&self.data_dir) {
            Ok(file) => {
                if let Err(err) = file.lock_shared() {
                    self.cleanup_part();
                    return Err(map_storage_io_error(err));
                }
                file
            }
            Err(err) => {
                self.cleanup_part();
                return Err(err);
            }
        };

        let target = library_dir.join(format!("{}.{}", self.expected_hash, self.extension));

        match fs::symlink_metadata(&target) {
            Ok(meta) => {
                if meta.file_type().is_symlink() || !meta.is_file() {
                    self.cleanup_part();
                    return Err(CoreError::Io(io::Error::new(
                        io::ErrorKind::InvalidInput,
                        "managed library target must be a regular file, not a symlink",
                    )));
                }
                if hash_file(&target).is_ok_and(|existing| existing == self.expected_hash)
                    && validate_magic_bytes(&target, self.format).is_ok()
                {
                    self.cleanup_part();
                    return Ok(PublishedFile {
                        path: target,
                        created: false,
                        data_dir: self.data_dir.clone(),
                        lease_lock: Some(lease_lock),
                    });
                }
            }
            Err(err) if err.kind() == io::ErrorKind::NotFound => {}
            Err(err) => {
                self.cleanup_part();
                return Err(map_storage_io_error(err));
            }
        }

        if let Err(err) = self.verify_part_identity(true) {
            self.cleanup_part();
            return Err(err);
        }

        if let Err(err) = replace_file(&self.part_path, &target) {
            self.cleanup_part();
            return Err(map_storage_io_error(err));
        }

        let target_meta = fs::symlink_metadata(&target).map_err(map_storage_io_error)?;
        if target_meta.file_type().is_symlink()
            || !target_meta.is_file()
            || self
                .file_identity
                .is_some_and(|expected| !expected.matches(&target_meta))
        {
            return Err(CoreError::Io(io::Error::new(
                io::ErrorKind::InvalidInput,
                "published managed library file identity mismatch",
            )));
        }

        self.finished = true;
        Ok(PublishedFile {
            path: target,
            created: true,
            data_dir: self.data_dir.clone(),
            lease_lock: Some(lease_lock),
        })
    }

    fn verify_part_identity(&self, require_declared_size: bool) -> CoreResult<()> {
        let _ = verify_existing_safe_managed_dir(&self.data_dir, SYNC_STAGING_DIR)?;
        let meta = fs::symlink_metadata(&self.part_path).map_err(|err| {
            CoreError::Io(io::Error::new(
                io::ErrorKind::InvalidInput,
                format!("staged file is unavailable: {err}"),
            ))
        })?;
        if meta.file_type().is_symlink() || !meta.is_file() {
            return Err(CoreError::Io(io::Error::new(
                io::ErrorKind::InvalidInput,
                "staged file must be a regular file",
            )));
        }
        if require_declared_size && meta.len() != self.expected_len {
            return Err(CoreError::Io(io::Error::new(
                io::ErrorKind::InvalidInput,
                "staged file length does not match declared size",
            )));
        }
        if let Some(expected) = self.file_identity
            && !expected.matches(&meta)
        {
            return Err(CoreError::Io(io::Error::new(
                io::ErrorKind::InvalidInput,
                "staged file identity changed mid-transfer",
            )));
        }
        Ok(())
    }

    fn verify_on_disk_part_hash(&self) -> CoreResult<()> {
        let mut file = File::open(&self.part_path).map_err(map_storage_io_error)?;
        let meta = file.metadata().map_err(map_storage_io_error)?;
        if meta.len() != self.expected_len {
            return Err(CoreError::LanSizeMismatch(format!(
                "expected {} bytes on disk, found {}",
                self.expected_len,
                meta.len()
            )));
        }
        if let Some(expected) = self.file_identity
            && !expected.matches(&meta)
        {
            return Err(CoreError::Io(io::Error::new(
                io::ErrorKind::InvalidInput,
                "staged file identity changed mid-transfer",
            )));
        }

        let mut hasher = Sha256::new();
        let mut buf = [0_u8; 64 * 1024];
        let mut total_read = 0_u64;
        loop {
            let n = file.read(&mut buf).map_err(map_storage_io_error)?;
            if n == 0 {
                break;
            }
            total_read = total_read.saturating_add(n as u64);
            if total_read > self.expected_len {
                return Err(CoreError::LanSizeMismatch(format!(
                    "on-disk staged file exceeded declared size of {} bytes",
                    self.expected_len
                )));
            }
            hasher.update(&buf[..n]);
        }
        if total_read != self.expected_len {
            return Err(CoreError::LanSizeMismatch(format!(
                "expected {} bytes on disk, read {total_read}",
                self.expected_len
            )));
        }

        let actual_hash = hex_lower(&hasher.finalize());
        if actual_hash != self.expected_hash {
            return Err(CoreError::LanHashMismatch(format!(
                "on-disk SHA-256 mismatch: expected {}, got {actual_hash}",
                self.expected_hash
            )));
        }
        Ok(())
    }

    fn cleanup_part(&mut self) {
        // Close the file handle before removing on Windows.
        self.writer.take();
        if !self.finished {
            if self.verify_part_identity(false).is_ok() {
                let _ = fs::remove_file(&self.part_path);
            }
            self.finished = true;
        }
    }
}

impl Drop for StagedFile {
    fn drop(&mut self) {
        self.cleanup_part();
    }
}

/// Verifies an existing `<data_dir>/<subdir>` is a real (non-symlink) directory
/// whose canonical path is strictly `<canonical_data_dir>/<subdir>`, without
/// creating it if missing.
fn verify_existing_safe_managed_dir(data_dir: &Path, subdir: &str) -> CoreResult<PathBuf> {
    let candidate = data_dir.join(subdir);
    let meta = fs::symlink_metadata(&candidate).map_err(|err| {
        CoreError::Io(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("managed directory '{subdir}' is unavailable: {err}"),
        ))
    })?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(CoreError::Io(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("managed directory '{subdir}' must be a regular directory"),
        )));
    }
    let canonical_data_dir = fs::canonicalize(data_dir).map_err(map_storage_io_error)?;
    let canonical_candidate = fs::canonicalize(&candidate).map_err(map_storage_io_error)?;
    if canonical_candidate != canonical_data_dir.join(subdir) {
        return Err(CoreError::Io(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("managed directory '{subdir}' escapes the application data directory"),
        )));
    }
    Ok(candidate)
}

/// Ensures `<data_dir>/<subdir>` exists as a real (non-symlink) directory whose
/// canonical path is strictly `<canonical_data_dir>/<subdir>`. Rejects symlinks
/// or non-directories without creating or touching anything inside their target.
fn ensure_safe_managed_dir(data_dir: &Path, subdir: &str) -> CoreResult<PathBuf> {
    let candidate = data_dir.join(subdir);
    match fs::symlink_metadata(&candidate) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return Err(CoreError::Io(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    format!("managed directory '{subdir}' must be a regular directory"),
                )));
            }
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => {
            fs::create_dir_all(data_dir).map_err(map_storage_io_error)?;
            match fs::create_dir(&candidate) {
                Ok(()) => {}
                Err(create_err) if create_err.kind() == io::ErrorKind::AlreadyExists => {}
                Err(create_err) => return Err(map_storage_io_error(create_err)),
            }
        }
        Err(err) => return Err(map_storage_io_error(err)),
    }

    let meta = fs::symlink_metadata(&candidate).map_err(map_storage_io_error)?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(CoreError::Io(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("managed directory '{subdir}' must be a regular directory"),
        )));
    }
    let canonical_data_dir = fs::canonicalize(data_dir).map_err(map_storage_io_error)?;
    let canonical_candidate = fs::canonicalize(&candidate).map_err(map_storage_io_error)?;
    if canonical_candidate != canonical_data_dir.join(subdir) {
        return Err(CoreError::Io(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("managed directory '{subdir}' escapes the application data directory"),
        )));
    }
    Ok(candidate)
}

fn hex_lower(bytes: &[u8]) -> String {
    use std::fmt::Write as _;
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        let _ = write!(out, "{byte:02x}");
    }
    out
}

fn replace_file(from: &Path, to: &Path) -> io::Result<()> {
    match fs::rename(from, to) {
        Ok(()) => Ok(()),
        #[cfg(windows)]
        Err(err) if err.kind() == io::ErrorKind::AlreadyExists => {
            fs::remove_file(to)?;
            fs::rename(from, to)
        }
        Err(err) => Err(err),
    }
}

/// Validates that `file_hash` is exactly 64 lowercase hexadecimal characters.
pub fn validate_file_hash(file_hash: &str) -> CoreResult<()> {
    if file_hash.len() == 64
        && file_hash
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
    {
        Ok(())
    } else {
        Err(CoreError::LanHashMismatch(
            "file hash must be 64 lowercase hexadecimal characters".to_owned(),
        ))
    }
}

/// Validates `extension` strictly against `DocumentFormat::extensions(format)`
/// and returns its normalized lowercase form (preserving `.md` / `.markdown`
/// under `DocumentFormat::Txt`: R2-01).
pub fn validate_extension(format: DocumentFormat, extension: &str) -> CoreResult<String> {
    let normalized = extension.to_ascii_lowercase();
    if format.extensions().contains(&normalized.as_str()) {
        Ok(normalized)
    } else {
        Err(CoreError::UnsupportedFormat(format!(
            "extension '{extension}' is not valid for format '{}'",
            format.as_str()
        )))
    }
}

/// Derives a validated lowercase extension for `format` from a stored file path,
/// falling back to the format's primary extension if the stored path lacks one.
pub(crate) fn validated_extension_for_export(format: DocumentFormat, path: &Path) -> String {
    if let Some(ext) = path.extension().and_then(|value| value.to_str())
        && let Ok(valid) = validate_extension(format, ext)
    {
        return valid;
    }
    format
        .extensions()
        .first()
        .copied()
        .unwrap_or(format.as_str())
        .to_owned()
}

/// Returns `true` when `err` indicates an out-of-space or disk-quota failure
/// (`ENOSPC`, `EDQUOT`, or `ErrorKind::StorageFull`).
pub fn is_disk_full_error(err: &io::Error) -> bool {
    if err.kind() == io::ErrorKind::StorageFull {
        return true;
    }
    match err.raw_os_error() {
        #[cfg(target_os = "macos")]
        Some(28 | 69) => true,
        #[cfg(target_os = "linux")]
        Some(28 | 122) => true,
        #[cfg(target_os = "windows")]
        Some(39 | 112) => true,
        _ => false,
    }
}

fn map_storage_io_error(err: io::Error) -> CoreError {
    if is_disk_full_error(&err) {
        CoreError::LanDiskFull(err.to_string())
    } else {
        CoreError::Io(err)
    }
}

/// Verifies format-specific magic bytes on `path`.
///
/// - PDF: requires `%PDF-` prefix.
/// - EPUB: bounded pure-Rust ZIP header + Central Directory check verifying
///   a `mimetype` entry containing `application/epub+zip` (at any entry index,
///   stored or deflated) and a `META-INF/container.xml` entry (R2-04).
/// - TXT / MD: plain text has no mandatory magic prefix.
pub fn validate_magic_bytes(path: &Path, format: DocumentFormat) -> CoreResult<()> {
    match format {
        DocumentFormat::Pdf => validate_pdf_magic(path),
        DocumentFormat::Epub => validate_epub_magic(path),
        DocumentFormat::Txt | DocumentFormat::Md => Ok(()),
    }
}

fn validate_pdf_magic(path: &Path) -> CoreResult<()> {
    let mut file = File::open(path)?;
    let mut header = [0_u8; 5];
    let n = file.read(&mut header)?;
    if n == PDF_MAGIC.len() && header == PDF_MAGIC {
        Ok(())
    } else {
        Err(CoreError::UnsupportedFormat(
            "file does not start with a valid %PDF- header".to_owned(),
        ))
    }
}

struct ZipMimetypeLoc {
    compression_method: u16,
    compressed_size: u64,
    uncompressed_size: u64,
    local_header_offset: u64,
}

fn validate_epub_magic(path: &Path) -> CoreResult<()> {
    let invalid = |msg: &str| CoreError::UnsupportedFormat(format!("invalid EPUB archive: {msg}"));
    let mut file = File::open(path)?;
    let file_len = file.metadata()?.len();
    if file_len < 30 {
        return Err(invalid("file is too small to be a ZIP archive"));
    }

    let mut sig = [0_u8; 4];
    file.read_exact(&mut sig)?;
    if sig != ZIP_LOCAL_HEADER_SIG {
        return Err(invalid("missing ZIP local file header signature"));
    }

    let tail_len = file_len.min(MAX_ZIP_TAIL_BYTES) as usize;
    let tail_start = file_len - tail_len as u64;
    file.seek(SeekFrom::Start(tail_start))?;
    let mut tail = vec![0_u8; tail_len];
    file.read_exact(&mut tail)?;

    let eocd_pos =
        find_eocd(&tail).ok_or_else(|| invalid("missing ZIP end of central directory"))?;
    let cd_size = read_u32_le(&tail, eocd_pos + 12).ok_or_else(|| invalid("truncated EOCD"))?;
    let cd_offset = read_u32_le(&tail, eocd_pos + 16).ok_or_else(|| invalid("truncated EOCD"))?;

    let cd_size_usize =
        usize::try_from(cd_size).map_err(|_| invalid("central directory too large"))?;
    if cd_size_usize > MAX_CENTRAL_DIR_BYTES {
        return Err(CoreError::LanPayloadTooLarge(
            "EPUB central directory exceeds maximum allowed size".to_owned(),
        ));
    }
    let cd_end = u64::from(cd_offset)
        .checked_add(u64::from(cd_size))
        .ok_or_else(|| invalid("central directory offset overflow"))?;
    if cd_end > file_len {
        return Err(invalid("central directory extends past end of file"));
    }

    file.seek(SeekFrom::Start(u64::from(cd_offset)))?;
    let mut cd = vec![0_u8; cd_size_usize];
    file.read_exact(&mut cd)?;

    let mut mimetype_loc: Option<ZipMimetypeLoc> = None;
    let mut has_container_xml = false;
    let mut offset = 0_usize;

    while offset < cd.len() {
        if cd.get(offset..offset + 4) != Some(ZIP_CENTRAL_DIR_SIG) {
            return Err(invalid("malformed central directory header"));
        }
        if offset + 46 > cd.len() {
            return Err(invalid("truncated central directory header"));
        }
        let compression_method = read_u16_le(&cd, offset + 10).ok_or_else(|| invalid("bad CD"))?;
        let compressed_size =
            u64::from(read_u32_le(&cd, offset + 20).ok_or_else(|| invalid("bad CD"))?);
        let uncompressed_size =
            u64::from(read_u32_le(&cd, offset + 24).ok_or_else(|| invalid("bad CD"))?);
        let name_len = usize::from(read_u16_le(&cd, offset + 28).ok_or_else(|| invalid("bad CD"))?);
        let extra_len =
            usize::from(read_u16_le(&cd, offset + 30).ok_or_else(|| invalid("bad CD"))?);
        let comment_len =
            usize::from(read_u16_le(&cd, offset + 32).ok_or_else(|| invalid("bad CD"))?);
        let local_header_offset =
            u64::from(read_u32_le(&cd, offset + 42).ok_or_else(|| invalid("bad CD"))?);

        let name_start = offset + 46;
        let name_end = name_start
            .checked_add(name_len)
            .ok_or_else(|| invalid("CD filename overflow"))?;
        let next_offset = name_end
            .checked_add(extra_len)
            .and_then(|v| v.checked_add(comment_len))
            .ok_or_else(|| invalid("CD entry length overflow"))?;
        if next_offset > cd.len() {
            return Err(invalid("central directory entry extends past CD bounds"));
        }

        let name = &cd[name_start..name_end];
        if name == EPUB_MIMETYPE_ENTRY && mimetype_loc.is_none() {
            mimetype_loc = Some(ZipMimetypeLoc {
                compression_method,
                compressed_size,
                uncompressed_size,
                local_header_offset,
            });
        } else if name == EPUB_CONTAINER_ENTRY {
            has_container_xml = true;
        }

        if mimetype_loc.is_some() && has_container_xml {
            break;
        }
        offset = next_offset;
    }

    if !has_container_xml {
        return Err(invalid("missing META-INF/container.xml entry"));
    }
    let loc = mimetype_loc.ok_or_else(|| invalid("missing mimetype entry"))?;
    if loc.compressed_size > MAX_MIMETYPE_BYTES as u64
        || loc.uncompressed_size > MAX_MIMETYPE_BYTES as u64
    {
        return Err(invalid("mimetype entry is unexpectedly large"));
    }

    let local_header_end = loc
        .local_header_offset
        .checked_add(30)
        .ok_or_else(|| invalid("local header offset overflow"))?;
    if local_header_end > file_len {
        return Err(invalid("mimetype local header extends past end of file"));
    }

    file.seek(SeekFrom::Start(loc.local_header_offset))?;
    let mut local_header = [0_u8; 30];
    file.read_exact(&mut local_header)?;
    if &local_header[0..4] != ZIP_LOCAL_HEADER_SIG {
        return Err(invalid("invalid local header signature for mimetype entry"));
    }
    let local_name_len = u64::from(u16::from_le_bytes([local_header[26], local_header[27]]));
    let local_extra_len = u64::from(u16::from_le_bytes([local_header[28], local_header[29]]));
    let data_offset = local_header_end
        .checked_add(local_name_len)
        .and_then(|v| v.checked_add(local_extra_len))
        .ok_or_else(|| invalid("mimetype data offset overflow"))?;
    let data_end = data_offset
        .checked_add(loc.compressed_size)
        .ok_or_else(|| invalid("mimetype data end overflow"))?;
    if data_end > file_len {
        return Err(invalid("mimetype entry data extends past end of file"));
    }

    file.seek(SeekFrom::Start(data_offset))?;
    let mut raw_data = vec![0_u8; loc.compressed_size as usize];
    file.read_exact(&mut raw_data)?;

    let payload = match loc.compression_method {
        0 => raw_data,
        8 => inflate_raw_bounded(&raw_data, MAX_MIMETYPE_BYTES)
            .ok_or_else(|| invalid("failed to decompress deflated mimetype entry"))?,
        _ => return Err(invalid("unsupported compression method for mimetype entry")),
    };

    if payload.trim_ascii() == EPUB_MIMETYPE_VALUE {
        Ok(())
    } else {
        Err(invalid(
            "mimetype entry does not contain application/epub+zip",
        ))
    }
}

fn find_eocd(tail: &[u8]) -> Option<usize> {
    if tail.len() < 22 {
        return None;
    }
    for pos in (0..=tail.len() - 22).rev() {
        if tail.get(pos..pos + 4) == Some(ZIP_EOCD_SIG) {
            let comment_len = usize::from(read_u16_le(tail, pos + 20)?);
            if pos + 22 + comment_len == tail.len() {
                return Some(pos);
            }
        }
    }
    None
}

fn read_u16_le(buf: &[u8], offset: usize) -> Option<u16> {
    let slice = buf.get(offset..offset + 2)?;
    Some(u16::from_le_bytes([slice[0], slice[1]]))
}

fn read_u32_le(buf: &[u8], offset: usize) -> Option<u32> {
    let slice = buf.get(offset..offset + 4)?;
    Some(u32::from_le_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

// ---- Bounded RFC 1951 raw DEFLATE decoder (for deflated EPUB `mimetype`) ----

struct BitReader<'a> {
    data: &'a [u8],
    byte_pos: usize,
    bit_buf: u32,
    bit_count: u8,
}

impl<'a> BitReader<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self {
            data,
            byte_pos: 0,
            bit_buf: 0,
            bit_count: 0,
        }
    }

    fn read_bits(&mut self, count: u8) -> Option<u32> {
        while self.bit_count < count {
            let next_byte = *self.data.get(self.byte_pos)?;
            self.byte_pos += 1;
            self.bit_buf |= u32::from(next_byte) << self.bit_count;
            self.bit_count += 8;
        }
        let mask = (1_u32 << count) - 1;
        let value = self.bit_buf & mask;
        self.bit_buf >>= count;
        self.bit_count -= count;
        Some(value)
    }

    fn align_to_byte(&mut self) {
        let discard = self.bit_count % 8;
        self.bit_buf >>= discard;
        self.bit_count -= discard;
    }

    fn read_aligned_u16(&mut self) -> Option<u16> {
        let lo = self.read_bits(8)? as u8;
        let hi = self.read_bits(8)? as u8;
        Some(u16::from_le_bytes([lo, hi]))
    }
}

struct HuffmanTable {
    counts: [u16; 16],
    symbols: Vec<u16>,
}

impl HuffmanTable {
    fn from_lengths(lengths: &[u8]) -> Option<Self> {
        let mut counts = [0_u16; 16];
        for &len in lengths {
            if usize::from(len) >= counts.len() {
                return None;
            }
            if len > 0 {
                counts[usize::from(len)] = counts[usize::from(len)].checked_add(1)?;
            }
        }

        let mut offsets = [0_usize; 16];
        let mut total = 0_usize;
        for bits in 1..=15 {
            offsets[bits] = total;
            total += usize::from(counts[bits]);
        }

        let mut symbols = vec![0_u16; total];
        for (symbol, &len) in lengths.iter().enumerate() {
            if len > 0 {
                let idx = offsets[usize::from(len)];
                *symbols.get_mut(idx)? = u16::try_from(symbol).ok()?;
                offsets[usize::from(len)] += 1;
            }
        }

        Some(Self { counts, symbols })
    }

    fn decode(&self, reader: &mut BitReader<'_>) -> Option<u16> {
        let mut code = 0_i32;
        let mut first = 0_i32;
        let mut index = 0_usize;
        for bits in 1..=15 {
            code |= reader.read_bits(1)? as i32;
            let count = i32::from(self.counts[bits]);
            if code - count < first {
                let sym_idx = index.checked_add((code - first) as usize)?;
                return self.symbols.get(sym_idx).copied();
            }
            index += count as usize;
            first = (first + count) << 1;
            code <<= 1;
        }
        None
    }
}

fn inflate_raw_bounded(input: &[u8], max_output: usize) -> Option<Vec<u8>> {
    const LENGTH_BASE: [u16; 29] = [
        3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115,
        131, 163, 195, 227, 258,
    ];
    const LENGTH_EXTRA: [u8; 29] = [
        0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
    ];
    const DIST_BASE: [u16; 30] = [
        1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537,
        2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
    ];
    const DIST_EXTRA: [u8; 30] = [
        0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12,
        13, 13,
    ];
    const CODE_LENGTH_ORDER: [usize; 19] = [
        16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
    ];

    let mut reader = BitReader::new(input);
    let mut output = Vec::new();

    loop {
        let bfinal = reader.read_bits(1)?;
        let btype = reader.read_bits(2)?;
        match btype {
            0 => {
                reader.align_to_byte();
                let len = reader.read_aligned_u16()?;
                let nlen = reader.read_aligned_u16()?;
                if len != !nlen {
                    return None;
                }
                let len_usize = usize::from(len);
                if output.len().checked_add(len_usize)? > max_output {
                    return None;
                }
                for _ in 0..len_usize {
                    output.push(reader.read_bits(8)? as u8);
                }
            }
            1 | 2 => {
                let (lit_table, dist_table) = if btype == 1 {
                    let mut lit_lengths = [0_u8; 288];
                    lit_lengths[0..=143].fill(8);
                    lit_lengths[144..=255].fill(9);
                    lit_lengths[256..=279].fill(7);
                    lit_lengths[280..=287].fill(8);
                    let dist_lengths = [5_u8; 32];
                    (
                        HuffmanTable::from_lengths(&lit_lengths)?,
                        HuffmanTable::from_lengths(&dist_lengths)?,
                    )
                } else {
                    let hlit = reader.read_bits(5)? as usize + 257;
                    let hdist = reader.read_bits(5)? as usize + 1;
                    let hclen = reader.read_bits(4)? as usize + 4;
                    if hlit > 286 || hdist > 30 {
                        return None;
                    }
                    let mut cl_lengths = [0_u8; 19];
                    for &idx in CODE_LENGTH_ORDER.iter().take(hclen) {
                        cl_lengths[idx] = reader.read_bits(3)? as u8;
                    }
                    let cl_table = HuffmanTable::from_lengths(&cl_lengths)?;
                    let total = hlit + hdist;
                    let mut lengths = Vec::with_capacity(total);
                    while lengths.len() < total {
                        let sym = cl_table.decode(&mut reader)?;
                        match sym {
                            0..=15 => lengths.push(sym as u8),
                            16 => {
                                let prev = *lengths.last()?;
                                let repeat = reader.read_bits(2)? as usize + 3;
                                if lengths.len() + repeat > total {
                                    return None;
                                }
                                lengths.resize(lengths.len() + repeat, prev);
                            }
                            17 => {
                                let repeat = reader.read_bits(3)? as usize + 3;
                                if lengths.len() + repeat > total {
                                    return None;
                                }
                                lengths.resize(lengths.len() + repeat, 0);
                            }
                            18 => {
                                let repeat = reader.read_bits(7)? as usize + 11;
                                if lengths.len() + repeat > total {
                                    return None;
                                }
                                lengths.resize(lengths.len() + repeat, 0);
                            }
                            _ => return None,
                        }
                    }
                    (
                        HuffmanTable::from_lengths(&lengths[..hlit])?,
                        HuffmanTable::from_lengths(&lengths[hlit..])?,
                    )
                };

                loop {
                    let sym = lit_table.decode(&mut reader)?;
                    match sym {
                        0..=255 => {
                            if output.len() >= max_output {
                                return None;
                            }
                            output.push(sym as u8);
                        }
                        256 => break,
                        257..=285 => {
                            let len_idx = usize::from(sym - 257);
                            let length = usize::from(*LENGTH_BASE.get(len_idx)?)
                                + reader.read_bits(*LENGTH_EXTRA.get(len_idx)?)? as usize;
                            let dist_sym = usize::from(dist_table.decode(&mut reader)?);
                            let dist = usize::from(*DIST_BASE.get(dist_sym)?)
                                + reader.read_bits(*DIST_EXTRA.get(dist_sym)?)? as usize;
                            if dist == 0
                                || dist > output.len()
                                || output.len().checked_add(length)? > max_output
                            {
                                return None;
                            }
                            for _ in 0..length {
                                let byte = *output.get(output.len() - dist)?;
                                output.push(byte);
                            }
                        }
                        _ => return None,
                    }
                }
            }
            _ => return None,
        }
        if bfinal == 1 {
            break;
        }
    }

    Some(output)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sha256_hex(bytes: &[u8]) -> String {
        hex_lower(&Sha256::digest(bytes))
    }

    /// Builds a minimal valid ZIP archive from `(name, compression_method, raw_data, uncompressed_len)`.
    fn build_zip(entries: &[(&[u8], u16, &[u8], u32)]) -> Vec<u8> {
        let mut archive = Vec::new();
        let mut cd = Vec::new();

        for &(name, method, data, uncompressed_len) in entries {
            let local_offset = archive.len() as u32;
            // Local file header (30 bytes + name)
            archive.extend_from_slice(ZIP_LOCAL_HEADER_SIG);
            archive.extend_from_slice(&20_u16.to_le_bytes()); // version needed
            archive.extend_from_slice(&0_u16.to_le_bytes()); // flags
            archive.extend_from_slice(&method.to_le_bytes());
            archive.extend_from_slice(&0_u16.to_le_bytes()); // mod time
            archive.extend_from_slice(&0_u16.to_le_bytes()); // mod date
            archive.extend_from_slice(&0_u32.to_le_bytes()); // crc32 (unused by magic check)
            archive.extend_from_slice(&(data.len() as u32).to_le_bytes());
            archive.extend_from_slice(&uncompressed_len.to_le_bytes());
            archive.extend_from_slice(&(name.len() as u16).to_le_bytes());
            archive.extend_from_slice(&0_u16.to_le_bytes()); // extra len
            archive.extend_from_slice(name);
            archive.extend_from_slice(data);

            // Central directory header (46 bytes + name)
            cd.extend_from_slice(ZIP_CENTRAL_DIR_SIG);
            cd.extend_from_slice(&20_u16.to_le_bytes()); // version made by
            cd.extend_from_slice(&20_u16.to_le_bytes()); // version needed
            cd.extend_from_slice(&0_u16.to_le_bytes()); // flags
            cd.extend_from_slice(&method.to_le_bytes());
            cd.extend_from_slice(&0_u16.to_le_bytes()); // mod time
            cd.extend_from_slice(&0_u16.to_le_bytes()); // mod date
            cd.extend_from_slice(&0_u32.to_le_bytes()); // crc32
            cd.extend_from_slice(&(data.len() as u32).to_le_bytes());
            cd.extend_from_slice(&uncompressed_len.to_le_bytes());
            cd.extend_from_slice(&(name.len() as u16).to_le_bytes());
            cd.extend_from_slice(&0_u16.to_le_bytes()); // extra len
            cd.extend_from_slice(&0_u16.to_le_bytes()); // comment len
            cd.extend_from_slice(&0_u16.to_le_bytes()); // disk start
            cd.extend_from_slice(&0_u16.to_le_bytes()); // internal attrs
            cd.extend_from_slice(&0_u32.to_le_bytes()); // external attrs
            cd.extend_from_slice(&local_offset.to_le_bytes());
            cd.extend_from_slice(name);
        }

        let cd_offset = archive.len() as u32;
        let cd_size = cd.len() as u32;
        archive.extend_from_slice(&cd);

        // EOCD (22 bytes)
        archive.extend_from_slice(ZIP_EOCD_SIG);
        archive.extend_from_slice(&0_u16.to_le_bytes());
        archive.extend_from_slice(&0_u16.to_le_bytes());
        archive.extend_from_slice(&(entries.len() as u16).to_le_bytes());
        archive.extend_from_slice(&(entries.len() as u16).to_le_bytes());
        archive.extend_from_slice(&cd_size.to_le_bytes());
        archive.extend_from_slice(&cd_offset.to_le_bytes());
        archive.extend_from_slice(&0_u16.to_le_bytes()); // comment len
        archive
    }

    fn minimal_epub_stored() -> Vec<u8> {
        let mimetype = EPUB_MIMETYPE_VALUE;
        let container = b"<container/>";
        build_zip(&[
            (b"mimetype", 0, mimetype, mimetype.len() as u32),
            (
                b"META-INF/container.xml",
                0,
                container,
                container.len() as u32,
            ),
        ])
    }

    /// Raw DEFLATE (fixed Huffman, RFC 1951) of `b"application/epub+zip"`.
    /// Generated with Python `zlib.compressobj(wbits=-15).compress(b"application/epub+zip")`.
    const DEFLATED_EPUB_MIMETYPE: &[u8] = &[
        0x4b, 0x2c, 0x28, 0xc8, 0xc9, 0x4c, 0x4e, 0x2c, 0xc9, 0xcc, 0xcf, 0xd3, 0x4f, 0x2d, 0x28,
        0x4d, 0xd2, 0xae, 0xca, 0x2c, 0x00, 0x00,
    ];

    struct FailingWriter {
        inner: File,
        fail_after: usize,
        written: usize,
        err_factory: Box<dyn Fn() -> io::Error + Send>,
    }

    impl Write for FailingWriter {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            if self.written + buf.len() > self.fail_after {
                return Err((self.err_factory)());
            }
            let n = self.inner.write(buf)?;
            self.written += n;
            Ok(n)
        }

        fn flush(&mut self) -> io::Result<()> {
            self.inner.flush()
        }
    }

    impl StageWriter for FailingWriter {
        fn sync_file(&mut self) -> io::Result<()> {
            self.inner.sync_all()
        }
    }

    #[test]
    fn directories_sit_outside_captures() {
        let dir = tempfile::tempdir().unwrap();
        let lib = ManagedLibrary::new(dir.path());
        assert_eq!(lib.staging_dir(), dir.path().join("sync-staging"));
        assert_eq!(lib.library_dir(), dir.path().join("library"));
        assert!(!lib.staging_dir().starts_with(dir.path().join("captures")));
        assert!(!lib.library_dir().starts_with(dir.path().join("captures")));
    }

    #[test]
    fn validates_hash_and_extensions_preserving_markdown_r2_01() {
        let valid_hash = "a".repeat(64);
        assert!(validate_file_hash(&valid_hash).is_ok());
        for bad in [
            "",
            "abc",
            &"A".repeat(64), // uppercase rejected
            &"g".repeat(64), // non-hex rejected
            &"a".repeat(63),
            &"a".repeat(65),
        ] {
            assert!(matches!(
                validate_file_hash(bad),
                Err(CoreError::LanHashMismatch(_))
            ));
        }

        // Markdown extensions preserved under Txt (R2-01)
        assert_eq!(validate_extension(DocumentFormat::Txt, "md").unwrap(), "md");
        assert_eq!(
            validate_extension(DocumentFormat::Txt, "MARKDOWN").unwrap(),
            "markdown"
        );
        assert_eq!(
            validate_extension(DocumentFormat::Pdf, "pdf").unwrap(),
            "pdf"
        );
        assert_eq!(
            validate_extension(DocumentFormat::Epub, "epub").unwrap(),
            "epub"
        );

        // Traversal, dot-prefixed, and cross-format extensions rejected (S-10)
        for (fmt, bad_ext) in [
            (DocumentFormat::Pdf, "txt"),
            (DocumentFormat::Pdf, ".pdf"),
            (DocumentFormat::Pdf, "../pdf"),
            (DocumentFormat::Txt, "pdf"),
            (DocumentFormat::Txt, "exe"),
            (DocumentFormat::Epub, "zip"),
            (DocumentFormat::Md, "md"),
        ] {
            assert!(matches!(
                validate_extension(fmt, bad_ext),
                Err(CoreError::UnsupportedFormat(_))
            ));
        }
    }

    #[test]
    fn stage_publish_and_reuse_identical_verified_target() {
        let dir = tempfile::tempdir().unwrap();
        let lib = ManagedLibrary::new(dir.path());
        let bytes = b"%PDF-1.7\nhello world\n";
        let hash = sha256_hex(bytes);

        let mut staged = lib
            .begin_stage(DocumentFormat::Pdf, "pdf", &hash, bytes.len() as u64)
            .unwrap();
        let part_path = staged.part_path().to_path_buf();
        assert!(part_path.starts_with(lib.staging_dir()));
        assert!(part_path.exists());

        staged.write_chunk(&bytes[..6]).unwrap();
        staged.write_chunk(&bytes[6..]).unwrap();
        let published = staged.finish().unwrap();

        assert_eq!(published, lib.library_dir().join(format!("{hash}.pdf")));
        assert_eq!(fs::read(&published).unwrap(), bytes);
        assert!(!part_path.exists());

        // Staging the same file again reuses the existing verified target and cleans up `.part`.
        let mut staged2 = lib
            .begin_stage(DocumentFormat::Pdf, "pdf", &hash, bytes.len() as u64)
            .unwrap();
        staged2.write_chunk(bytes).unwrap();
        let published2 = staged2.finish().unwrap();
        assert_eq!(published2, published);
        assert_eq!(fs::read_dir(lib.staging_dir()).unwrap().count(), 0);
    }

    #[test]
    fn length_and_hash_mismatches_fail_with_staging_cleanup_t16() {
        let dir = tempfile::tempdir().unwrap();
        let lib = ManagedLibrary::new(dir.path());
        let bytes = b"hello markdown";
        let hash = sha256_hex(bytes);

        // Overflow declared length during write_chunk
        let mut staged = lib
            .begin_stage(DocumentFormat::Txt, "md", &hash, 5)
            .unwrap();
        let part = staged.part_path().to_path_buf();
        let err = staged.write_chunk(bytes).unwrap_err();
        assert_eq!(err.code(), "lan_size_mismatch");
        assert!(!part.exists());

        // Underflow declared length at finish
        let mut staged = lib
            .begin_stage(DocumentFormat::Txt, "md", &hash, (bytes.len() + 10) as u64)
            .unwrap();
        let part = staged.part_path().to_path_buf();
        staged.write_chunk(bytes).unwrap();
        let err = staged.finish().unwrap_err();
        assert_eq!(err.code(), "lan_size_mismatch");
        assert!(!part.exists());

        // Hash mismatch at finish
        let wrong_hash = "0".repeat(64);
        let mut staged = lib
            .begin_stage(DocumentFormat::Txt, "md", &wrong_hash, bytes.len() as u64)
            .unwrap();
        let part = staged.part_path().to_path_buf();
        staged.write_chunk(bytes).unwrap();
        let err = staged.finish().unwrap_err();
        assert_eq!(err.code(), "lan_hash_mismatch");
        assert!(!part.exists());
    }

    #[test]
    fn drop_and_cancel_delete_part_file() {
        let dir = tempfile::tempdir().unwrap();
        let lib = ManagedLibrary::new(dir.path());
        let hash = sha256_hex(b"partial");

        let part1 = {
            let mut staged = lib
                .begin_stage(DocumentFormat::Txt, "txt", &hash, 7)
                .unwrap();
            staged.write_chunk(b"par").unwrap();
            let p = staged.part_path().to_path_buf();
            assert!(p.exists());
            p
        };
        assert!(!part1.exists());

        let staged2 = lib
            .begin_stage(DocumentFormat::Txt, "txt", &hash, 7)
            .unwrap();
        let part2 = staged2.part_path().to_path_buf();
        assert!(part2.exists());
        staged2.cancel();
        assert!(!part2.exists());
    }

    #[test]
    fn injected_enospc_and_edquot_map_to_lan_disk_full_with_cleanup_t20() {
        let dir = tempfile::tempdir().unwrap();
        let lib = ManagedLibrary::new(dir.path());
        let bytes = b"some book payload bytes";
        let hash = sha256_hex(bytes);

        let disk_full_errors: Vec<Box<dyn Fn() -> io::Error + Send>> = vec![
            Box::new(|| io::Error::new(io::ErrorKind::StorageFull, "no space left on device")),
            #[cfg(target_os = "macos")]
            Box::new(|| io::Error::from_raw_os_error(28)), // ENOSPC
            #[cfg(target_os = "macos")]
            Box::new(|| io::Error::from_raw_os_error(69)), // EDQUOT
            #[cfg(target_os = "linux")]
            Box::new(|| io::Error::from_raw_os_error(28)), // ENOSPC
            #[cfg(target_os = "linux")]
            Box::new(|| io::Error::from_raw_os_error(122)), // EDQUOT
        ];

        for err_factory in disk_full_errors {
            let mut staged = lib
                .begin_stage_with_writer(
                    DocumentFormat::Txt,
                    "txt",
                    &hash,
                    bytes.len() as u64,
                    |path| {
                        let inner = OpenOptions::new().write(true).create_new(true).open(path)?;
                        Ok(Box::new(FailingWriter {
                            inner,
                            fail_after: 4,
                            written: 0,
                            err_factory,
                        }))
                    },
                )
                .unwrap();
            let part = staged.part_path().to_path_buf();
            let err = staged.write_chunk(bytes).unwrap_err();
            assert_eq!(err.code(), "lan_disk_full");
            assert!(!part.exists());
        }
    }

    #[test]
    fn magic_checks_accept_valid_and_reject_invalid_pdf_and_epub_t18_r2_04() {
        let dir = tempfile::tempdir().unwrap();
        let lib = ManagedLibrary::new(dir.path());

        // Invalid PDF magic
        let fake_pdf = b"NOT A PDF FILE";
        let mut staged = lib
            .begin_stage(
                DocumentFormat::Pdf,
                "pdf",
                &sha256_hex(fake_pdf),
                fake_pdf.len() as u64,
            )
            .unwrap();
        let part = staged.part_path().to_path_buf();
        staged.write_chunk(fake_pdf).unwrap();
        let err = staged.finish().unwrap_err();
        assert_eq!(err.code(), "unsupported_format");
        assert!(!part.exists());

        // Valid EPUB (stored mimetype at entry 0)
        let valid_epub = minimal_epub_stored();
        let mut staged = lib
            .begin_stage(
                DocumentFormat::Epub,
                "epub",
                &sha256_hex(&valid_epub),
                valid_epub.len() as u64,
            )
            .unwrap();
        staged.write_chunk(&valid_epub).unwrap();
        assert!(staged.finish().is_ok());

        // Valid EPUB where mimetype is NOT entry 0 AND is deflated (R2-04)
        let container = b"<container/>";
        let reordered_deflated_epub = build_zip(&[
            (
                b"META-INF/container.xml",
                0,
                container,
                container.len() as u32,
            ),
            (
                b"mimetype",
                8,
                DEFLATED_EPUB_MIMETYPE,
                EPUB_MIMETYPE_VALUE.len() as u32,
            ),
        ]);
        let mut staged = lib
            .begin_stage(
                DocumentFormat::Epub,
                "epub",
                &sha256_hex(&reordered_deflated_epub),
                reordered_deflated_epub.len() as u64,
            )
            .unwrap();
        staged.write_chunk(&reordered_deflated_epub).unwrap();
        assert!(staged.finish().is_ok());

        // Invalid EPUB: plain ZIP without META-INF/container.xml
        let no_container = build_zip(&[(
            b"mimetype",
            0,
            EPUB_MIMETYPE_VALUE,
            EPUB_MIMETYPE_VALUE.len() as u32,
        )]);
        let mut staged = lib
            .begin_stage(
                DocumentFormat::Epub,
                "epub",
                &sha256_hex(&no_container),
                no_container.len() as u64,
            )
            .unwrap();
        staged.write_chunk(&no_container).unwrap();
        assert_eq!(staged.finish().unwrap_err().code(), "unsupported_format");

        // Invalid EPUB: wrong mimetype value
        let wrong_mime = build_zip(&[
            (b"mimetype", 0, b"text/plain", 10),
            (
                b"META-INF/container.xml",
                0,
                container,
                container.len() as u32,
            ),
        ]);
        let mut staged = lib
            .begin_stage(
                DocumentFormat::Epub,
                "epub",
                &sha256_hex(&wrong_mime),
                wrong_mime.len() as u64,
            )
            .unwrap();
        staged.write_chunk(&wrong_mime).unwrap();
        assert_eq!(staged.finish().unwrap_err().code(), "unsupported_format");
    }

    #[test]
    fn reconcile_removes_staging_and_unreferenced_library_files_only_t19_r3_08() {
        let dir = tempfile::tempdir().unwrap();
        let lib = ManagedLibrary::new(dir.path());
        fs::create_dir_all(lib.staging_dir()).unwrap();
        fs::create_dir_all(lib.library_dir()).unwrap();
        fs::create_dir_all(dir.path().join("captures")).unwrap();

        let leftover_part = lib.staging_dir().join("orphan.part");
        fs::write(&leftover_part, b"partial").unwrap();

        let hash = sha256_hex(b"# Markdown book");
        let kept_md = lib.library_dir().join(format!("{hash}.md"));
        let unreferenced_txt = lib.library_dir().join(format!("{hash}.txt"));
        fs::write(&kept_md, b"# Markdown book").unwrap();
        fs::write(&unreferenced_txt, b"# Markdown book").unwrap();

        // Untouched files outside managed dirs
        let capture_file = dir.path().join("captures").join("cap.png");
        fs::write(&capture_file, b"png").unwrap();
        let outside_file = dir.path().join("external.pdf");
        fs::write(&outside_file, b"%PDF-1.7").unwrap();

        let report = lib.reconcile(std::slice::from_ref(&kept_md)).unwrap();
        assert_eq!(report.removed_staging_entries, 1);
        assert_eq!(report.removed_library_files, 1);

        assert!(!leftover_part.exists());
        assert!(kept_md.exists());
        // Same hash prefix with different extension MUST be deleted when unreferenced (R3-08)
        assert!(!unreferenced_txt.exists());
        assert!(capture_file.exists());
        assert!(outside_file.exists());
    }

    #[cfg(unix)]
    #[test]
    fn begin_stage_rejects_symlinked_sync_staging_directory() {
        let app_data = tempfile::tempdir().unwrap();
        let external = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(external.path(), app_data.path().join("sync-staging")).unwrap();

        let lib = ManagedLibrary::new(app_data.path());
        let bytes = b"should not escape";
        let hash = sha256_hex(bytes);

        let err = lib
            .begin_stage(DocumentFormat::Txt, "txt", &hash, bytes.len() as u64)
            .err()
            .expect("begin_stage must reject symlinked sync-staging");
        assert_eq!(err.code(), "io");
        assert_eq!(fs::read_dir(external.path()).unwrap().count(), 0);
    }

    #[cfg(unix)]
    #[test]
    fn finish_rejects_symlinked_library_directory_and_preserves_external_file() {
        let app_data = tempfile::tempdir().unwrap();
        let external = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(external.path(), app_data.path().join("library")).unwrap();

        let bytes = b"%PDF-1.7\nnew content\n";
        let hash = sha256_hex(bytes);
        let sentinel = b"EXTERNAL SENTINEL DO NOT OVERWRITE";
        let external_target = external.path().join(format!("{hash}.pdf"));
        fs::write(&external_target, sentinel).unwrap();

        let lib = ManagedLibrary::new(app_data.path());
        let mut staged = lib
            .begin_stage(DocumentFormat::Pdf, "pdf", &hash, bytes.len() as u64)
            .unwrap();
        let part_path = staged.part_path().to_path_buf();
        staged.write_chunk(bytes).unwrap();

        let err = staged.finish().unwrap_err();
        assert_eq!(err.code(), "io");
        assert!(!part_path.exists());
        assert_eq!(fs::read(&external_target).unwrap(), sentinel);
    }

    #[cfg(unix)]
    #[test]
    fn finish_rejects_symlinked_target_file_inside_library() {
        let app_data = tempfile::tempdir().unwrap();
        let external = tempfile::tempdir().unwrap();
        let sentinel = b"EXTERNAL FILE SENTINEL";
        let external_file = external.path().join("victim.pdf");
        fs::write(&external_file, sentinel).unwrap();

        let lib = ManagedLibrary::new(app_data.path());
        fs::create_dir_all(lib.library_dir()).unwrap();

        let bytes = b"%PDF-1.7\nvalid pdf payload\n";
        let hash = sha256_hex(bytes);
        let symlink_target = lib.library_dir().join(format!("{hash}.pdf"));
        std::os::unix::fs::symlink(&external_file, &symlink_target).unwrap();

        let mut staged = lib
            .begin_stage(DocumentFormat::Pdf, "pdf", &hash, bytes.len() as u64)
            .unwrap();
        let part_path = staged.part_path().to_path_buf();
        staged.write_chunk(bytes).unwrap();

        let err = staged.finish().unwrap_err();
        assert_eq!(err.code(), "io");
        assert!(!part_path.exists());
        assert_eq!(fs::read(&external_file).unwrap(), sentinel);
    }

    #[cfg(unix)]
    #[test]
    fn finish_rejects_mid_transfer_replaced_sync_staging() {
        let valid_pdf = b"%PDF-1.7\nauthentic book content\n";
        let hash = sha256_hex(valid_pdf);
        let imposter_pdf = b"%PDF-1.7\nimposter book content!\n";
        assert_eq!(valid_pdf.len(), imposter_pdf.len());

        // Case 1: sync-staging moved aside and replaced with a symlink to an external directory
        // containing a same-named `.part` file.
        {
            let app_data = tempfile::tempdir().unwrap();
            let external = tempfile::tempdir().unwrap();
            let lib = ManagedLibrary::new(app_data.path());

            let mut staged = lib
                .begin_stage(DocumentFormat::Pdf, "pdf", &hash, valid_pdf.len() as u64)
                .unwrap();
            let part_name = staged.part_path().file_name().unwrap().to_os_string();
            staged.write_chunk(valid_pdf).unwrap();

            let external_part = external.path().join(&part_name);
            fs::write(&external_part, imposter_pdf).unwrap();

            let moved_staging = app_data.path().join("sync-staging-old");
            fs::rename(lib.staging_dir(), &moved_staging).unwrap();
            std::os::unix::fs::symlink(external.path(), lib.staging_dir()).unwrap();

            let err = staged.finish().unwrap_err();
            assert_eq!(err.code(), "io");
            assert!(!lib.library_dir().join(format!("{hash}.pdf")).exists());
            assert_eq!(fs::read(&external_part).unwrap(), imposter_pdf);
        }

        // Case 2: sync-staging moved aside and replaced with a different real directory
        // containing a same-named `.part` file with identical byte length.
        {
            let app_data = tempfile::tempdir().unwrap();
            let lib = ManagedLibrary::new(app_data.path());

            let mut staged = lib
                .begin_stage(DocumentFormat::Pdf, "pdf", &hash, valid_pdf.len() as u64)
                .unwrap();
            let part_name = staged.part_path().file_name().unwrap().to_os_string();
            staged.write_chunk(valid_pdf).unwrap();

            let moved_staging = app_data.path().join("sync-staging-old");
            fs::rename(lib.staging_dir(), &moved_staging).unwrap();
            fs::create_dir(lib.staging_dir()).unwrap();
            let swapped_part = lib.staging_dir().join(&part_name);
            fs::write(&swapped_part, imposter_pdf).unwrap();

            let err = staged.finish().unwrap_err();
            assert_eq!(err.code(), "io");
            assert!(!lib.library_dir().join(format!("{hash}.pdf")).exists());
            // Foreign file in the swapped directory must not be deleted either.
            assert_eq!(fs::read(&swapped_part).unwrap(), imposter_pdf);
        }
    }

    #[cfg(unix)]
    #[test]
    fn cancel_does_not_delete_file_when_sync_staging_replaced_mid_transfer() {
        let bytes = b"staged transfer payload";
        let hash = sha256_hex(bytes);
        let sentinel = b"EXTERNAL SENTINEL FILE";

        // Case 1: explicit cancel()
        {
            let app_data = tempfile::tempdir().unwrap();
            let external = tempfile::tempdir().unwrap();
            let lib = ManagedLibrary::new(app_data.path());

            let mut staged = lib
                .begin_stage(DocumentFormat::Txt, "txt", &hash, bytes.len() as u64)
                .unwrap();
            let part_name = staged.part_path().file_name().unwrap().to_os_string();
            staged.write_chunk(&bytes[..6]).unwrap();

            let external_part = external.path().join(&part_name);
            fs::write(&external_part, sentinel).unwrap();

            fs::rename(lib.staging_dir(), app_data.path().join("sync-staging-old")).unwrap();
            std::os::unix::fs::symlink(external.path(), lib.staging_dir()).unwrap();

            staged.cancel();
            assert!(external_part.exists());
            assert_eq!(fs::read(&external_part).unwrap(), sentinel);
        }

        // Case 2: implicit Drop
        {
            let app_data = tempfile::tempdir().unwrap();
            let external = tempfile::tempdir().unwrap();
            let lib = ManagedLibrary::new(app_data.path());

            let external_part = {
                let mut staged = lib
                    .begin_stage(DocumentFormat::Txt, "txt", &hash, bytes.len() as u64)
                    .unwrap();
                let part_name = staged.part_path().file_name().unwrap().to_os_string();
                staged.write_chunk(&bytes[..6]).unwrap();

                let ext_part = external.path().join(&part_name);
                fs::write(&ext_part, sentinel).unwrap();

                fs::rename(lib.staging_dir(), app_data.path().join("sync-staging-old")).unwrap();
                std::os::unix::fs::symlink(external.path(), lib.staging_dir()).unwrap();
                ext_part
            };

            assert!(external_part.exists());
            assert_eq!(fs::read(&external_part).unwrap(), sentinel);
        }
    }

    #[test]
    fn finish_rejects_in_place_modified_staged_file() {
        let dir = tempfile::tempdir().unwrap();
        let lib = ManagedLibrary::new(dir.path());
        let original = b"authentic plain text payload";
        let tampered = b"TAMPERED! plain text payload";
        assert_eq!(original.len(), tampered.len());
        let hash = sha256_hex(original);

        let mut staged = lib
            .begin_stage(DocumentFormat::Txt, "txt", &hash, original.len() as u64)
            .unwrap();
        let part_path = staged.part_path().to_path_buf();
        staged.write_chunk(original).unwrap();

        // Overwrite the staged `.part` file in place (same inode, same length, different bytes).
        {
            let mut handle = OpenOptions::new().write(true).open(&part_path).unwrap();
            handle.write_all(tampered).unwrap();
            handle.sync_all().unwrap();
        }

        let err = staged.finish().unwrap_err();
        assert_eq!(err.code(), "lan_hash_mismatch");
        assert!(!lib.library_dir().join(format!("{hash}.txt")).exists());
        assert!(!part_path.exists());
    }
}
