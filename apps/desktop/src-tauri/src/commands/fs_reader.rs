//! Text streaming and windowed large-TXT commands.

use std::sync::Arc;

use synapse_core::CoreError;
use synapse_core::fs_reader::{TextChunk, stream_text_file_with_cancel};
use synapse_core::text_window::{
    DEFAULT_MAX_SEARCH_MATCHES, LARGE_TEXT_THRESHOLD_BYTES, ResolvedTextPosition,
    TextWindowOpenVerification, TextWindowSearchOptions, TextWindowSearchResult,
    TextWindowSessionInfo, TextWindowSlice,
};
use tauri::State;
use tauri::ipc::Channel;

use crate::error::{IpcError, IpcResult};
use crate::state::AppState;

/// Streams a registered document to the frontend as UTF-8 chunks, resolving to the number
/// of chunks delivered. `encoding` of `None` means auto-detect, which in V1
/// always selects UTF-8 with lossy fallback.
///
/// Runs on a blocking thread so a huge file never stalls the async runtime.
/// Closing the reader tab cancels the stream via [`cancel_text_stream`] or a
/// closed channel without an error.
#[tauri::command]
pub async fn read_text_stream(
    document_id: String,
    encoding: Option<String>,
    stream_id: Option<String>,
    on_chunk: Channel<TextChunk>,
    state: State<'_, AppState>,
) -> IpcResult<u64> {
    let decoders = Arc::clone(&state.decoders);
    let ticket = state.streams.register(stream_id.as_deref());
    let path = state.database()?.document_path(&document_id)?;
    let delivered = tauri::async_runtime::spawn_blocking(move || {
        stream_text_file_with_cancel(
            &path,
            encoding.as_deref(),
            &decoders,
            ticket.flag(),
            |chunk| on_chunk.send(chunk).map_err(|_| CoreError::StreamCancelled),
        )
    })
    .await
    .map_err(|error| IpcError::internal(error.to_string()))??;
    Ok(delivered)
}

/// Cancels an active or pending text stream or windowed-TXT index/search operation.
#[tauri::command]
pub fn cancel_text_stream(stream_id: String, state: State<'_, AppState>) -> bool {
    state.streams.cancel(&stream_id)
}

/// Indexes a large registered TXT file (> 32 MiB) for bounded-memory windowed reading.
/// Returns `None` for files within `LARGE_TEXT_THRESHOLD_BYTES` so callers keep streaming.
#[tauri::command]
pub async fn open_text_window_session(
    document_id: String,
    encoding: Option<String>,
    stream_id: Option<String>,
    state: State<'_, AppState>,
) -> IpcResult<Option<TextWindowSessionInfo>> {
    let decoders = Arc::clone(&state.decoders);
    let sessions = Arc::clone(&state.text_windows);
    let verifications = Arc::clone(&state.source_verifications);
    let ticket = state.streams.register(stream_id.as_deref());
    let (path, expected_hash) = {
        let db = state.database()?;
        let path = db.document_path(&document_id)?;
        let doc = db.get_document(&document_id)?;
        (path, doc.file_hash)
    };
    let info = tauri::async_runtime::spawn_blocking(move || {
        sessions.open_session_verified(
            &path,
            encoding.as_deref(),
            TextWindowOpenVerification {
                document_id: &document_id,
                expected_file_hash: &expected_hash,
                cache: &verifications,
            },
            &decoders,
            LARGE_TEXT_THRESHOLD_BYTES,
            ticket.flag(),
        )
    })
    .await
    .map_err(|error| IpcError::internal(error.to_string()))??;
    Ok(info)
}

#[tauri::command]
pub async fn read_text_window(
    session_id: String,
    start_row: u64,
    row_count: usize,
    state: State<'_, AppState>,
) -> IpcResult<TextWindowSlice> {
    let decoders = Arc::clone(&state.decoders);
    let sessions = Arc::clone(&state.text_windows);
    let slice = tauri::async_runtime::spawn_blocking(move || {
        sessions.read_window(&session_id, &decoders, start_row, row_count)
    })
    .await
    .map_err(|error| IpcError::internal(error.to_string()))??;
    Ok(slice)
}

#[tauri::command]
pub async fn resolve_text_window_offset(
    session_id: String,
    byte_offset: u64,
    state: State<'_, AppState>,
) -> IpcResult<ResolvedTextPosition> {
    let decoders = Arc::clone(&state.decoders);
    let sessions = Arc::clone(&state.text_windows);
    let pos = tauri::async_runtime::spawn_blocking(move || {
        sessions.resolve_offset(&session_id, &decoders, byte_offset)
    })
    .await
    .map_err(|error| IpcError::internal(error.to_string()))??;
    Ok(pos)
}

#[tauri::command]
pub async fn read_text_window_slice(
    session_id: String,
    start_byte: u64,
    end_byte: u64,
    state: State<'_, AppState>,
) -> IpcResult<String> {
    let decoders = Arc::clone(&state.decoders);
    let sessions = Arc::clone(&state.text_windows);
    let slice = tauri::async_runtime::spawn_blocking(move || {
        sessions.read_byte_slice(&session_id, &decoders, start_byte, end_byte)
    })
    .await
    .map_err(|error| IpcError::internal(error.to_string()))??;
    Ok(slice)
}

// Tauri maps each named JS IPC argument separately onto command parameters.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn search_text_window(
    session_id: String,
    query: String,
    case_sensitive: bool,
    whole_word: bool,
    match_diacritics: Option<bool>,
    max_matches: Option<usize>,
    search_id: Option<String>,
    state: State<'_, AppState>,
) -> IpcResult<TextWindowSearchResult> {
    let decoders = Arc::clone(&state.decoders);
    let sessions = Arc::clone(&state.text_windows);
    let ticket = state.streams.register(search_id.as_deref());
    let limit = max_matches
        .unwrap_or(DEFAULT_MAX_SEARCH_MATCHES)
        .min(10_000);
    let result = tauri::async_runtime::spawn_blocking(move || {
        sessions.search(
            &session_id,
            &decoders,
            &query,
            TextWindowSearchOptions {
                case_sensitive,
                whole_word,
                match_diacritics: match_diacritics.unwrap_or(false),
                max_matches: limit,
            },
            ticket.flag(),
        )
    })
    .await
    .map_err(|error| IpcError::internal(error.to_string()))??;
    Ok(result)
}

#[tauri::command]
pub fn close_text_window_session(session_id: String, state: State<'_, AppState>) -> bool {
    state.text_windows.close_session(&session_id)
}
