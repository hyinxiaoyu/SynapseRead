//! Routes OS file-open events (macOS Finder Open With / Dock icon drops, and
//! future Windows launch / single-instance arguments) through the same native
//! registration and asset-scope pipeline as window drag-and-drop (#215).
//!
//! Paths that arrive during a cold launch before the webview registers its
//! `synapse://documents-dropped` listener are buffered here and flushed once
//! the frontend signals readiness via [`flush_pending_open_files`]. No file
//! path ever crosses IPC from the webview (ADR 0001).

use std::path::PathBuf;
use std::sync::Mutex;

use tauri::{AppHandle, Manager, Runtime, State, Url};

use crate::access;
use crate::error::IpcResult;

#[derive(Default)]
struct Inner {
    ready: bool,
    pending: Vec<PathBuf>,
}

/// Buffers OS file-open paths until the webview is listening for
/// `synapse://documents-dropped`.
#[derive(Default)]
pub struct PendingOpenFiles {
    state: Mutex<Inner>,
}

impl PendingOpenFiles {
    /// Queues `paths` during cold launch, or returns them immediately once the
    /// frontend has signalled readiness.
    pub fn enqueue_or_take(&self, paths: Vec<PathBuf>) -> Option<Vec<PathBuf>> {
        if paths.is_empty() {
            return None;
        }
        let mut inner = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if inner.ready {
            Some(paths)
        } else {
            inner.pending.extend(paths);
            None
        }
    }

    /// Marks the frontend ready for live OS open events and drains any paths
    /// queued before readiness.
    pub fn mark_ready_and_take(&self) -> Vec<PathBuf> {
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
    let Some(ready_paths) = app.state::<PendingOpenFiles>().enqueue_or_take(paths) else {
        return;
    };
    dispatch_paths(app, ready_paths);
}

/// Registers `paths` on a blocking worker and emits `DOCUMENTS_DROPPED_EVENT`,
/// assigning a strictly increasing `batch_seq` before background hashing runs.
pub fn dispatch_paths<R: Runtime>(app: &AppHandle<R>, paths: Vec<PathBuf>) {
    if paths.is_empty() {
        return;
    }
    let app = app.clone();
    let batch_seq = access::next_drop_batch_seq();
    tauri::async_runtime::spawn_blocking(move || {
        let payload = access::register_dropped_paths_with_seq(&app, &paths, Some(batch_seq));
        let _ = tauri::Emitter::emit(&app, access::DOCUMENTS_DROPPED_EVENT, &payload);
    });
}

/// Marks the frontend ready to receive `synapse://documents-dropped` events and
/// dispatches any paths buffered during cold launch (#215).
#[tauri::command]
pub fn flush_pending_open_files<R: Runtime>(
    app: AppHandle<R>,
    pending: State<'_, PendingOpenFiles>,
) -> IpcResult<()> {
    let paths = pending.mark_ready_and_take();
    dispatch_paths(&app, paths);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn buffers_paths_until_ready_then_dispatches_immediately() {
        let queue = PendingOpenFiles::default();
        let first = PathBuf::from("/tmp/book.epub");
        let second = PathBuf::from("/tmp/notes.md");
        let third = PathBuf::from("/tmp/paper.pdf");

        assert_eq!(queue.enqueue_or_take(vec![]), None);
        assert_eq!(queue.enqueue_or_take(vec![first.clone()]), None);
        assert_eq!(queue.enqueue_or_take(vec![second.clone()]), None);

        assert_eq!(queue.mark_ready_and_take(), vec![first, second]);
        // Repeated ready signals are idempotent and never replay flushed paths.
        assert!(queue.mark_ready_and_take().is_empty());

        // Once ready, new paths return immediately for live dispatch.
        assert_eq!(
            queue.enqueue_or_take(vec![third.clone()]),
            Some(vec![third])
        );
        assert_eq!(queue.enqueue_or_take(vec![]), None);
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
