use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};

use synapse_core::CoreResult;
use synapse_core::db::{Database, SourceVerificationCache};
use synapse_core::fs_reader::{DecoderRegistry, StreamCancellationRegistry};
use synapse_core::text_window::TextWindowSessionRegistry;

use crate::commands::lan::LanState;
use crate::error::IpcError;

pub struct AppState {
    database: Arc<Mutex<Database>>,
    /// Shared with blocking stream tasks, which outlive the command borrowing state.
    pub decoders: Arc<DecoderRegistry>,
    /// Shared registry for cancelling closed-tab TXT streams immediately.
    pub streams: Arc<StreamCancellationRegistry>,
    /// Sparse-indexed sessions for multi-GB TXT files.
    pub text_windows: Arc<TextWindowSessionRegistry>,
    /// Session-scoped source hash cache so unchanged files skip redundant SHA-256 reads (#218).
    pub source_verifications: Arc<SourceVerificationCache>,
    /// Rust-owned LAN sync sharing/import runtime state (ADR 0008).
    pub lan: Arc<LanState>,
    /// Native-picked replacement paths awaiting an explicit duplicate PDF layout choice (#214).
    pending_relink_paths: Mutex<HashMap<String, PathBuf>>,
}

impl AppState {
    pub fn open(database_path: &Path) -> CoreResult<Self> {
        Self::open_with_lan(database_path, LanState::new())
    }

    pub fn open_with_lan(database_path: &Path, lan: LanState) -> CoreResult<Self> {
        Ok(Self {
            database: Arc::new(Mutex::new(Database::open(database_path)?)),
            decoders: Arc::new(DecoderRegistry::default()),
            streams: Arc::new(StreamCancellationRegistry::default()),
            text_windows: Arc::new(TextWindowSessionRegistry::default()),
            source_verifications: Arc::new(SourceVerificationCache::default()),
            lan: Arc::new(lan),
            pending_relink_paths: Mutex::new(HashMap::new()),
        })
    }

    pub fn stash_pending_relink_path(
        &self,
        document_id: &str,
        path: PathBuf,
    ) -> Result<(), IpcError> {
        self.pending_relink_paths
            .lock()
            .map_err(|_| IpcError::internal("pending relink lock poisoned"))?
            .insert(document_id.to_owned(), path);
        Ok(())
    }

    pub fn take_pending_relink_path(&self, document_id: &str) -> Result<Option<PathBuf>, IpcError> {
        Ok(self
            .pending_relink_paths
            .lock()
            .map_err(|_| IpcError::internal("pending relink lock poisoned"))?
            .remove(document_id))
    }

    pub fn database(&self) -> Result<MutexGuard<'_, Database>, IpcError> {
        self.database
            .lock()
            .map_err(|_| IpcError::internal("database lock poisoned"))
    }

    pub fn database_arc(&self) -> Arc<Mutex<Database>> {
        Arc::clone(&self.database)
    }
}
