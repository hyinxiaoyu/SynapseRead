//! Routes OS file-open events (macOS Finder Open With / Dock icon drops, and
//! future Windows launch / single-instance arguments) through the same native
//! registration and asset-scope pipeline as window drag-and-drop (#215).
//!
//! Each native open/drop event receives a strictly increasing `batch_seq` at
//! arrival time. Batches that arrive during a cold launch before the webview
//! registers its `synapse://documents-dropped` listener are buffered with their
//! original `batch_seq` and flushed once the frontend signals readiness via
//! [`flush_pending_open_files`]. No file path ever crosses IPC from the
//! webview (ADR 0001).

use std::path::PathBuf;
use std::sync::Mutex;

use tauri::{AppHandle, Manager, Runtime, State, Url};

use crate::access;
use crate::error::IpcResult;

/// One native file-open batch with the sequence number assigned when the OS
/// event was received.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OpenFileBatch {
    pub batch_seq: u64,
    pub paths: Vec<PathBuf>,
}

#[derive(Default)]
struct Inner {
    ready: bool,
    pending: Vec<OpenFileBatch>,
}

/// Buffers OS file-open batches until the webview is listening for
/// `synapse://documents-dropped`.
#[derive(Default)]
pub struct PendingOpenFiles {
    state: Mutex<Inner>,
}

impl PendingOpenFiles {
    /// Queues `batch` during cold launch (preserving batch boundaries and
    /// arrival-order `batch_seq`), or returns it immediately once the frontend
    /// has signalled readiness.
    pub fn enqueue_or_take(&self, batch: OpenFileBatch) -> Option<OpenFileBatch> {
        if batch.paths.is_empty() {
            return None;
        }
        let mut inner = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if inner.ready {
            Some(batch)
        } else {
            inner.pending.push(batch);
            None
        }
    }

    /// Marks the frontend ready for live OS open events and drains every batch
    /// queued before readiness, in arrival order.
    pub fn mark_ready_and_take(&self) -> Vec<OpenFileBatch> {
        let mut inner = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        inner.ready = true;
        std::mem::take(&mut inner.pending)
    }
}

/// Converts `file://` URLs delivered by the OS into local filesystem paths,
/// ignoring non-file URLs.
#[cfg_attr(
    not(any(target_os = "macos", target_os = "ios", target_os = "android", test)),
    allow(dead_code)
)]
pub fn urls_to_paths(urls: &[Url]) -> Vec<PathBuf> {
    urls.iter()
        .filter_map(|url| url.to_file_path().ok())
        .collect()
}

/// Shared Rust entry point for OS file-open requests (macOS `RunEvent::Opened`
/// today; Windows CLI/single-instance forwarding later).
#[cfg_attr(
    not(any(target_os = "macos", target_os = "ios", target_os = "android", test)),
    allow(dead_code)
)]
pub fn handle_os_open_paths<R: Runtime>(app: &AppHandle<R>, paths: Vec<PathBuf>) {
    if paths.is_empty() {
        return;
    }
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
    let batch = OpenFileBatch {
        batch_seq: access::next_drop_batch_seq(),
        paths,
    };
    let Some(ready_batch) = app.state::<PendingOpenFiles>().enqueue_or_take(batch) else {
        return;
    };
    dispatch_batch(app, ready_batch);
}

/// Registers `paths` from a native window drop on a blocking worker and emits
/// `DOCUMENTS_DROPPED_EVENT`, assigning `batch_seq` before background work runs.
pub fn dispatch_paths<R: Runtime>(app: &AppHandle<R>, paths: Vec<PathBuf>) {
    if paths.is_empty() {
        return;
    }
    let batch = OpenFileBatch {
        batch_seq: access::next_drop_batch_seq(),
        paths,
    };
    dispatch_batch(app, batch);
}

/// Registers one already-sequenced batch on a blocking worker and emits
/// `DOCUMENTS_DROPPED_EVENT`.
pub fn dispatch_batch<R: Runtime>(app: &AppHandle<R>, batch: OpenFileBatch) {
    if batch.paths.is_empty() {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let payload =
            access::register_dropped_paths_with_seq(&app, &batch.paths, Some(batch.batch_seq));
        let _ = tauri::Emitter::emit(&app, access::DOCUMENTS_DROPPED_EVENT, &payload);
    });
}

#[cfg(test)]
pub(crate) fn dispatch_batch_with_hasher<R, F>(app: &AppHandle<R>, batch: OpenFileBatch, hasher: F)
where
    R: Runtime,
    F: FnMut(&std::path::Path) -> synapse_core::CoreResult<String> + Send + 'static,
{
    if batch.paths.is_empty() {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let payload = access::register_dropped_paths_with_seq_and_hasher(
            &app,
            &batch.paths,
            Some(batch.batch_seq),
            hasher,
        );
        let _ = tauri::Emitter::emit(&app, access::DOCUMENTS_DROPPED_EVENT, &payload);
    });
}

/// Marks the frontend ready to receive `synapse://documents-dropped` events and
/// dispatches every batch buffered during cold launch (#215).
#[tauri::command]
pub fn flush_pending_open_files<R: Runtime>(
    app: AppHandle<R>,
    pending: State<'_, PendingOpenFiles>,
) -> IpcResult<()> {
    for batch in pending.mark_ready_and_take() {
        dispatch_batch(&app, batch);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn buffers_batches_with_sequences_until_ready_then_dispatches_immediately() {
        let queue = PendingOpenFiles::default();
        let first = OpenFileBatch {
            batch_seq: 10,
            paths: vec![PathBuf::from("/tmp/book.epub")],
        };
        let second = OpenFileBatch {
            batch_seq: 11,
            paths: vec![PathBuf::from("/tmp/notes.md")],
        };
        let third = OpenFileBatch {
            batch_seq: 12,
            paths: vec![PathBuf::from("/tmp/paper.pdf")],
        };
        let empty = OpenFileBatch {
            batch_seq: 9,
            paths: vec![],
        };

        assert_eq!(queue.enqueue_or_take(empty.clone()), None);
        assert_eq!(queue.enqueue_or_take(first.clone()), None);
        assert_eq!(queue.enqueue_or_take(second.clone()), None);

        assert_eq!(queue.mark_ready_and_take(), vec![first, second]);
        // Repeated ready signals are idempotent and never replay flushed batches.
        assert!(queue.mark_ready_and_take().is_empty());

        // Once ready, new batches return immediately with their original sequence.
        assert_eq!(queue.enqueue_or_take(third.clone()), Some(third));
        assert_eq!(queue.enqueue_or_take(empty), None);
    }

    #[test]
    fn converts_file_urls_and_ignores_non_file_urls() {
        let dir = tempfile::tempdir().unwrap();
        let epub = dir.path().join("My Book 中文.epub");
        let md = dir.path().join("notes.md");
        let urls = vec![
            Url::from_file_path(&epub).unwrap(),
            Url::parse("https://example.com/paper.pdf").unwrap(),
            Url::parse("mailto:reader@example.com").unwrap(),
            Url::from_file_path(&md).unwrap(),
        ];

        let paths = urls_to_paths(&urls);
        assert_eq!(paths, vec![epub, md]);
    }
}
