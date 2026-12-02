//! Sparse-checkpoint windowed reader and streaming search for multi-GB text files.
//!
//! Files up to [`LARGE_TEXT_THRESHOLD_BYTES`] use the existing streaming `TxtTextModel`
//! path. Larger files are indexed once in Rust with a sparse checkpoint every
//! [`TEXT_WINDOW_CHECKPOINT_STRIDE`] virtual rows (~437 KiB for a 2.1 GiB file),
//! then read and searched in bounded windows without retaining the file in JS memory.
//! All anchors remain source-file byte offsets (`docs/adr/0002-txt-anchor-drift.md`).

use std::collections::HashMap;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use serde::Serialize;
use uuid::Uuid;

use crate::domain::AnchorLocation;
use crate::fs_reader::{
    DEFAULT_CHUNK_BYTES, DecoderRegistry, SourceSpan, TextChunk, stream_text_from_offset,
};
use crate::{CoreError, CoreResult};

/// Files larger than 32 MiB use the sparse-indexed windowed TXT reader.
pub const LARGE_TEXT_THRESHOLD_BYTES: u64 = 32 * 1024 * 1024;
/// Record one byte/line checkpoint every 1,024 virtual rows.
pub const TEXT_WINDOW_CHECKPOINT_STRIDE: u64 = 1024;
/// Must match `MAX_ROW_UNITS` in `apps/desktop/src/features/reader/txt/textModel.ts`.
pub const MAX_ROW_UNITS: usize = 4096;
const INDEX_CHUNK_BYTES: usize = 256 * 1024;
const MAX_HEADINGS: usize = 10_000;
const MAX_HEADING_CHARS: usize = 72;
const MAX_CAPS_HEADING_CHARS: usize = 48;
pub const DEFAULT_MAX_SEARCH_MATCHES: usize = 2_000;
const MAX_READ_SLICE_BYTES: u64 = 64 * 1024;
const SNIPPET_RADIUS_CHARS: usize = 36;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextWindowHeading {
    pub row: u64,
    pub start_byte: u64,
    pub label: String,
    pub level: u8,
    pub joined: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextWindowSessionInfo {
    pub session_id: String,
    pub encoding: String,
    pub total_bytes: u64,
    pub total_rows: u64,
    pub total_lines: u64,
    pub had_replacements: bool,
    pub headings: Vec<TextWindowHeading>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextWindowRow {
    pub row_index: u64,
    pub line_index: u64,
    pub start_byte_offset: u64,
    pub end_byte_offset: u64,
    pub text: String,
    pub had_replacements: bool,
    pub source_spans: Vec<SourceSpan>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextWindowSlice {
    pub start_row: u64,
    pub total_rows: u64,
    pub rows: Vec<TextWindowRow>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedTextPosition {
    pub row_index: u64,
    pub line_index: u64,
    pub start_byte_offset: u64,
    pub end_byte_offset: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextWindowSearchMatch {
    pub id: String,
    pub anchor: AnchorLocation,
    pub row_index: u64,
    pub line_number: u64,
    pub location_label: String,
    pub context_before: String,
    pub match_text: String,
    pub context_after: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TextWindowSearchOptions {
    pub case_sensitive: bool,
    pub whole_word: bool,
    pub max_matches: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextWindowSearchResult {
    pub matches: Vec<TextWindowSearchMatch>,
    pub truncated: bool,
}

#[derive(Debug, Clone, Copy)]
struct RowCheckpoint {
    byte_offset: u64,
    line_index: u64,
}

#[derive(Debug)]
struct IndexedTextSession {
    path: PathBuf,
    requested_encoding: Option<String>,
    total_bytes: u64,
    total_rows: u64,
    checkpoints: Vec<RowCheckpoint>,
}

/// Holds open sparse-indexed large TXT sessions in `AppState`.
#[derive(Debug, Default, Clone)]
pub struct TextWindowSessionRegistry {
    sessions: Arc<Mutex<HashMap<String, Arc<IndexedTextSession>>>>,
}

impl TextWindowSessionRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    /// Indexes `path` if its byte size exceeds `threshold_bytes`; otherwise
    /// returns `Ok(None)` so normal files keep using the streaming `TxtTextModel`.
    pub fn open_session(
        &self,
        path: &Path,
        requested_encoding: Option<&str>,
        decoders: &DecoderRegistry,
        threshold_bytes: u64,
        cancelled: &AtomicBool,
    ) -> CoreResult<Option<TextWindowSessionInfo>> {
        if cancelled.load(Ordering::Acquire) {
            return Err(CoreError::StreamCancelled);
        }
        let meta = std::fs::metadata(path)?;
        let mut head = [0_u8; 4096];
        let head_len = {
            let mut f = File::open(path)?;
            f.read(&mut head)?
        };
        // Always validate the requested encoding even for small files.
        let _ = decoders.resolve(requested_encoding, &head[..head_len])?;

        if meta.len() <= threshold_bytes {
            return Ok(None);
        }

        let indexed = index_text_file(path, requested_encoding, decoders, cancelled)?;
        let session_id = Uuid::new_v4().to_string();
        let info = TextWindowSessionInfo {
            session_id: session_id.clone(),
            encoding: indexed.encoding.clone(),
            total_bytes: indexed.session.total_bytes,
            total_rows: indexed.session.total_rows,
            total_lines: indexed.total_lines,
            had_replacements: indexed.had_replacements,
            headings: indexed.headings,
        };
        let mut guard = self
            .sessions
            .lock()
            .map_err(|_| CoreError::InvalidGraph("text window registry lock poisoned".into()))?;
        guard.insert(session_id, Arc::new(indexed.session));
        Ok(Some(info))
    }

    pub fn close_session(&self, session_id: &str) -> bool {
        self.sessions
            .lock()
            .map(|mut guard| guard.remove(session_id).is_some())
            .unwrap_or(false)
    }

    pub fn active_count(&self) -> usize {
        self.sessions.lock().map(|guard| guard.len()).unwrap_or(0)
    }

    fn get_session(&self, session_id: &str) -> CoreResult<Arc<IndexedTextSession>> {
        let guard = self
            .sessions
            .lock()
            .map_err(|_| CoreError::InvalidGraph("text window registry lock poisoned".into()))?;
        guard
            .get(session_id)
            .cloned()
            .ok_or_else(|| CoreError::NotFound {
                entity: "text_window_session",
                id: session_id.to_owned(),
            })
    }

    pub fn read_window(
        &self,
        session_id: &str,
        decoders: &DecoderRegistry,
        start_row: u64,
        row_count: usize,
    ) -> CoreResult<TextWindowSlice> {
        let session = self.get_session(session_id)?;
        read_session_window(&session, decoders, start_row, row_count)
    }

    pub fn resolve_offset(
        &self,
        session_id: &str,
        decoders: &DecoderRegistry,
        byte_offset: u64,
    ) -> CoreResult<ResolvedTextPosition> {
        let session = self.get_session(session_id)?;
        resolve_session_offset(&session, decoders, byte_offset)
    }

    pub fn read_byte_slice(
        &self,
        session_id: &str,
        decoders: &DecoderRegistry,
        start_byte: u64,
        end_byte: u64,
    ) -> CoreResult<String> {
        let session = self.get_session(session_id)?;
        read_session_byte_slice(&session, decoders, start_byte, end_byte)
    }

    pub fn search(
        &self,
        session_id: &str,
        decoders: &DecoderRegistry,
        query: &str,
        options: TextWindowSearchOptions,
        cancelled: &AtomicBool,
    ) -> CoreResult<TextWindowSearchResult> {
        let session = self.get_session(session_id)?;
        search_session(&session, decoders, query, options, cancelled)
    }
}

struct IndexedOutput {
    session: IndexedTextSession,
    encoding: String,
    total_lines: u64,
    had_replacements: bool,
    headings: Vec<TextWindowHeading>,
}

fn index_text_file(
    path: &Path,
    requested_encoding: Option<&str>,
    decoders: &DecoderRegistry,
    cancelled: &AtomicBool,
) -> CoreResult<IndexedOutput> {
    let file = File::open(path)?;
    let mut checkpoints = vec![RowCheckpoint {
        byte_offset: 0,
        line_index: 0,
    }];
    let mut encoding_label = String::new();
    let mut total_bytes = 0_u64;
    let mut had_replacements = false;
    let mut row_index = 0_u64;
    let mut line_index = 0_u64;
    let mut row_start_byte = 0_u64;
    let mut row_units = 0_usize;
    let mut current_line_is_whole = true;
    let mut heading_buf = String::new();
    let mut heading_overflow = false;
    let mut scanner = HeadingScanner::default();

    let push_checkpoint =
        |checkpoints: &mut Vec<RowCheckpoint>, next_row: u64, next_byte: u64, next_line: u64| {
            if next_row.is_multiple_of(TEXT_WINDOW_CHECKPOINT_STRIDE) {
                checkpoints.push(RowCheckpoint {
                    byte_offset: next_byte,
                    line_index: next_line,
                });
            }
        };

    let finish_row = |checkpoints: &mut Vec<RowCheckpoint>,
                      scanner: &mut HeadingScanner,
                      row_index: &mut u64,
                      line_index: &mut u64,
                      row_start_byte: &mut u64,
                      row_units: &mut usize,
                      current_line_is_whole: &mut bool,
                      heading_buf: &mut String,
                      heading_overflow: &mut bool,
                      next_byte: u64,
                      ended_by_newline: bool| {
        if ended_by_newline {
            let candidate = if *current_line_is_whole && !*heading_overflow {
                heading_buf.strip_suffix('\r').unwrap_or(heading_buf)
            } else {
                ""
            };
            scanner.push(
                *row_index,
                *row_start_byte,
                candidate,
                *current_line_is_whole,
            );
            *row_index += 1;
            *line_index += 1;
            *row_start_byte = next_byte;
            *row_units = 0;
            *current_line_is_whole = true;
            heading_buf.clear();
            *heading_overflow = false;
            push_checkpoint(checkpoints, *row_index, *row_start_byte, *line_index);
        } else {
            scanner.push(*row_index, *row_start_byte, "", false);
            *row_index += 1;
            *row_start_byte = next_byte;
            *row_units = 0;
            *current_line_is_whole = false;
            heading_buf.clear();
            *heading_overflow = true;
            push_checkpoint(checkpoints, *row_index, *row_start_byte, *line_index);
        }
    };

    stream_text_from_offset(
        file,
        requested_encoding,
        decoders,
        INDEX_CHUNK_BYTES,
        0,
        0,
        true,
        cancelled,
        |chunk| {
            if encoding_label.is_empty() {
                encoding_label = chunk.encoding.to_owned();
            }
            total_bytes = chunk.end_byte_offset;
            had_replacements |= chunk.had_replacements;

            if chunk.source_spans.is_empty() && chunk.text.is_ascii() {
                let bytes = chunk.text.as_bytes();
                let mut pos = 0_usize;
                while pos < bytes.len() {
                    let next_nl = bytes[pos..].iter().position(|&b| b == b'\n');
                    let seg_end = match next_nl {
                        Some(rel) => pos + rel,
                        None => bytes.len(),
                    };
                    let seg_len = seg_end - pos;
                    if row_units + seg_len <= MAX_ROW_UNITS {
                        if !heading_overflow {
                            if heading_buf.len() + seg_len <= 160 {
                                heading_buf.push_str(&chunk.text[pos..seg_end]);
                            } else {
                                heading_overflow = true;
                                heading_buf.clear();
                            }
                        }
                        row_units += seg_len;
                        if next_nl.is_some() {
                            let next_byte = chunk.start_byte_offset + (seg_end as u64) + 1;
                            finish_row(
                                &mut checkpoints,
                                &mut scanner,
                                &mut row_index,
                                &mut line_index,
                                &mut row_start_byte,
                                &mut row_units,
                                &mut current_line_is_whole,
                                &mut heading_buf,
                                &mut heading_overflow,
                                next_byte,
                                true,
                            );
                            pos = seg_end + 1;
                        } else {
                            pos = seg_end;
                        }
                    } else {
                        let take = MAX_ROW_UNITS - row_units;
                        let split_byte = chunk.start_byte_offset + (pos + take) as u64;
                        finish_row(
                            &mut checkpoints,
                            &mut scanner,
                            &mut row_index,
                            &mut line_index,
                            &mut row_start_byte,
                            &mut row_units,
                            &mut current_line_is_whole,
                            &mut heading_buf,
                            &mut heading_overflow,
                            split_byte,
                            false,
                        );
                        pos += take;
                    }
                }
            } else {
                let mut cursor = SpanCursor::new(&chunk);
                for (utf8_off, ch) in chunk.text.char_indices() {
                    let ch_byte = cursor.source_offset_before(utf8_off);
                    if ch == '\n' {
                        let next_byte = cursor.source_offset_after(utf8_off, ch.len_utf8());
                        finish_row(
                            &mut checkpoints,
                            &mut scanner,
                            &mut row_index,
                            &mut line_index,
                            &mut row_start_byte,
                            &mut row_units,
                            &mut current_line_is_whole,
                            &mut heading_buf,
                            &mut heading_overflow,
                            next_byte,
                            true,
                        );
                        continue;
                    }
                    let ch_units = ch.len_utf16();
                    if row_units + ch_units > MAX_ROW_UNITS {
                        finish_row(
                            &mut checkpoints,
                            &mut scanner,
                            &mut row_index,
                            &mut line_index,
                            &mut row_start_byte,
                            &mut row_units,
                            &mut current_line_is_whole,
                            &mut heading_buf,
                            &mut heading_overflow,
                            ch_byte,
                            false,
                        );
                    }
                    if !heading_overflow {
                        if heading_buf.len() + ch.len_utf8() <= 256 {
                            heading_buf.push(ch);
                        } else {
                            heading_overflow = true;
                            heading_buf.clear();
                        }
                    }
                    row_units += ch_units;
                }
            }

            if chunk.is_last {
                let candidate = if current_line_is_whole && !heading_overflow {
                    heading_buf.strip_suffix('\r').unwrap_or(&heading_buf)
                } else {
                    ""
                };
                scanner.push(row_index, row_start_byte, candidate, current_line_is_whole);
            }
            Ok(())
        },
    )?;

    if cancelled.load(Ordering::Acquire) {
        return Err(CoreError::StreamCancelled);
    }

    scanner.finish();
    let total_rows = row_index + 1;
    let total_lines = line_index + 1;

    Ok(IndexedOutput {
        session: IndexedTextSession {
            path: path.to_path_buf(),
            requested_encoding: requested_encoding.map(str::to_owned),
            total_bytes,
            total_rows,
            checkpoints,
        },
        encoding: if encoding_label.is_empty() {
            "utf-8".to_owned()
        } else {
            encoding_label
        },
        total_lines,
        had_replacements,
        headings: scanner.into_headings(),
    })
}

fn read_session_window(
    session: &IndexedTextSession,
    decoders: &DecoderRegistry,
    start_row: u64,
    row_count: usize,
) -> CoreResult<TextWindowSlice> {
    if session.total_rows == 0 || row_count == 0 || start_row >= session.total_rows {
        return Ok(TextWindowSlice {
            start_row,
            total_rows: session.total_rows,
            rows: Vec::new(),
        });
    }

    let cp_idx = (start_row / TEXT_WINDOW_CHECKPOINT_STRIDE) as usize;
    let cp = session
        .checkpoints
        .get(cp_idx)
        .copied()
        .unwrap_or(RowCheckpoint {
            byte_offset: 0,
            line_index: 0,
        });
    let mut file = File::open(&session.path)?;
    file.seek(SeekFrom::Start(cp.byte_offset))?;

    let target_end_row = start_row
        .saturating_add(row_count as u64)
        .min(session.total_rows);
    let mut rows = Vec::with_capacity((target_end_row - start_row) as usize);
    let never_cancelled = AtomicBool::new(false);

    let mut cur_row_index = (cp_idx as u64) * TEXT_WINDOW_CHECKPOINT_STRIDE;
    let mut cur_line_index = cp.line_index;
    let mut row_start_byte = cp.byte_offset;
    let mut row_text = String::new();
    let mut row_units = 0_usize;
    let mut row_spans: Vec<SourceSpan> = Vec::new();
    let mut row_had_replacements = false;
    let mut bom_pending = cp.byte_offset == 0;

    stream_text_from_offset(
        file,
        session.requested_encoding.as_deref(),
        decoders,
        DEFAULT_CHUNK_BYTES,
        cp.byte_offset,
        cp.line_index,
        cp.byte_offset == 0,
        &never_cancelled,
        |chunk| {
            let mut cursor = SpanCursor::new(&chunk);
            if bom_pending {
                bom_pending = false;
                if let Some(span) = cursor.take_zero_len_span_at(0)
                    && cur_row_index >= start_row
                {
                    row_spans.push(span);
                }
            }

            for (utf8_off, ch) in chunk.text.char_indices() {
                let ch_byte = cursor.source_offset_before(utf8_off);
                if ch == '\n' {
                    let next_byte = cursor.source_offset_after(utf8_off, ch.len_utf8());
                    if cur_row_index >= start_row && cur_row_index < target_end_row {
                        if row_text.ends_with('\r') {
                            row_text.pop();
                        }
                        rows.push(TextWindowRow {
                            row_index: cur_row_index,
                            line_index: cur_line_index,
                            start_byte_offset: row_start_byte,
                            end_byte_offset: next_byte,
                            text: std::mem::take(&mut row_text),
                            had_replacements: row_had_replacements,
                            source_spans: std::mem::take(&mut row_spans),
                        });
                    } else {
                        row_text.clear();
                        row_spans.clear();
                    }
                    cur_row_index += 1;
                    cur_line_index += 1;
                    row_start_byte = next_byte;
                    row_units = 0;
                    row_had_replacements = false;
                    if cur_row_index >= target_end_row {
                        return Err(CoreError::StreamCancelled);
                    }
                    continue;
                }

                let ch_units = ch.len_utf16();
                if row_units + ch_units > MAX_ROW_UNITS {
                    if cur_row_index >= start_row && cur_row_index < target_end_row {
                        rows.push(TextWindowRow {
                            row_index: cur_row_index,
                            line_index: cur_line_index,
                            start_byte_offset: row_start_byte,
                            end_byte_offset: ch_byte,
                            text: std::mem::take(&mut row_text),
                            had_replacements: row_had_replacements,
                            source_spans: std::mem::take(&mut row_spans),
                        });
                    } else {
                        row_text.clear();
                        row_spans.clear();
                    }
                    cur_row_index += 1;
                    row_start_byte = ch_byte;
                    row_units = 0;
                    row_had_replacements = false;
                    if cur_row_index >= target_end_row {
                        return Err(CoreError::StreamCancelled);
                    }
                }

                let keep = cur_row_index >= start_row && cur_row_index < target_end_row;
                if let Some(span) = cursor.take_span_at(utf8_off)
                    && keep
                {
                    row_spans.push(SourceSpan {
                        text_offset: row_text.len(),
                        text_len: span.text_len,
                        source_len: span.source_len,
                    });
                    row_had_replacements = true;
                }
                if keep {
                    row_text.push(ch);
                }
                row_units += ch_units;
            }

            if chunk.is_last && cur_row_index >= start_row && cur_row_index < target_end_row {
                if row_text.ends_with('\r') {
                    row_text.pop();
                }
                rows.push(TextWindowRow {
                    row_index: cur_row_index,
                    line_index: cur_line_index,
                    start_byte_offset: row_start_byte,
                    end_byte_offset: chunk.end_byte_offset,
                    text: std::mem::take(&mut row_text),
                    had_replacements: row_had_replacements,
                    source_spans: std::mem::take(&mut row_spans),
                });
            }
            Ok(())
        },
    )?;

    Ok(TextWindowSlice {
        start_row,
        total_rows: session.total_rows,
        rows,
    })
}

fn resolve_session_offset(
    session: &IndexedTextSession,
    decoders: &DecoderRegistry,
    byte_offset: u64,
) -> CoreResult<ResolvedTextPosition> {
    let clamped = byte_offset.min(session.total_bytes);
    let cp_idx = session
        .checkpoints
        .partition_point(|cp| cp.byte_offset <= clamped)
        .saturating_sub(1);
    let cp = session
        .checkpoints
        .get(cp_idx)
        .copied()
        .unwrap_or(RowCheckpoint {
            byte_offset: 0,
            line_index: 0,
        });
    let start_row = (cp_idx as u64) * TEXT_WINDOW_CHECKPOINT_STRIDE;
    let slice = read_session_window(
        session,
        decoders,
        start_row,
        (TEXT_WINDOW_CHECKPOINT_STRIDE as usize) + 2,
    )?;
    for row in &slice.rows {
        if clamped < row.end_byte_offset {
            return Ok(ResolvedTextPosition {
                row_index: row.row_index,
                line_index: row.line_index,
                start_byte_offset: row.start_byte_offset,
                end_byte_offset: row.end_byte_offset,
            });
        }
    }
    if let Some(last) = slice.rows.last() {
        return Ok(ResolvedTextPosition {
            row_index: last.row_index,
            line_index: last.line_index,
            start_byte_offset: last.start_byte_offset,
            end_byte_offset: last.end_byte_offset,
        });
    }
    Ok(ResolvedTextPosition {
        row_index: start_row,
        line_index: cp.line_index,
        start_byte_offset: cp.byte_offset,
        end_byte_offset: cp.byte_offset,
    })
}

fn read_session_byte_slice(
    session: &IndexedTextSession,
    decoders: &DecoderRegistry,
    start_byte: u64,
    end_byte: u64,
) -> CoreResult<String> {
    let start = start_byte.min(session.total_bytes);
    let end = end_byte.min(session.total_bytes);
    if end <= start {
        return Ok(String::new());
    }
    let pos = resolve_session_offset(session, decoders, start)?;
    let read_start = pos.start_byte_offset;
    let max_end = end.min(read_start.saturating_add(MAX_READ_SLICE_BYTES));
    let mut file = File::open(&session.path)?;
    file.seek(SeekFrom::Start(read_start))?;
    let mut raw = vec![0_u8; (max_end - read_start) as usize];
    let n = file.read(&mut raw)?;
    raw.truncate(n);

    let service = decoders.resolve(session.requested_encoding.as_deref(), &raw)?;
    let mut decoder = service.new_stream();
    let mut decoded = decoder.decode(&raw, true);
    let mut skip_bytes = (start - read_start) as usize;
    if read_start == 0 && service.label() == "utf-8" && raw.starts_with(crate::fs_reader::UTF8_BOM)
    {
        let bom_len = "\u{FEFF}".len();
        if decoded.text.len() >= bom_len {
            decoded.text.drain(..bom_len);
        }
        skip_bytes = skip_bytes.saturating_sub(3);
    }
    // Map byte offset from `read_start` within decoded UTF-8.
    let start_in_text = utf8_char_floor(&decoded.text, skip_bytes);
    Ok(decoded.text[start_in_text..].to_owned())
}

fn utf8_char_floor(text: &str, byte_index: usize) -> usize {
    let mut idx = byte_index.min(text.len());
    while idx > 0 && !text.is_char_boundary(idx) {
        idx -= 1;
    }
    idx
}

fn search_session(
    session: &IndexedTextSession,
    decoders: &DecoderRegistry,
    query: &str,
    options: TextWindowSearchOptions,
    cancelled: &AtomicBool,
) -> CoreResult<TextWindowSearchResult> {
    let TextWindowSearchOptions {
        case_sensitive,
        whole_word,
        max_matches,
    } = options;
    let trimmed = query.trim();
    if trimmed.is_empty() || max_matches == 0 {
        return Ok(TextWindowSearchResult {
            matches: Vec::new(),
            truncated: false,
        });
    }
    if cancelled.load(Ordering::Acquire) {
        return Err(CoreError::StreamCancelled);
    }

    let needle_owned = if case_sensitive {
        trimmed.to_owned()
    } else {
        trimmed.to_lowercase()
    };
    let ascii_needle = needle_owned.is_ascii();
    let needle_bytes = needle_owned.as_bytes();

    let file = File::open(&session.path)?;
    let mut matches = Vec::new();
    let mut truncated = false;

    let mut row_index = 0_u64;
    let mut line_index = 0_u64;
    let mut row_start_byte = 0_u64;
    let mut row_text = String::new();
    let mut row_units = 0_usize;
    let mut row_spans: Vec<SourceSpan> = Vec::new();
    let mut bom_pending = true;

    let search_row = |matches: &mut Vec<TextWindowSearchMatch>,
                      truncated: &mut bool,
                      row_idx: u64,
                      line_idx: u64,
                      row_start: u64,
                      text: &str,
                      spans: &[SourceSpan]| {
        if *truncated {
            return;
        }
        let found_ranges = find_in_row(
            text,
            &needle_owned,
            needle_bytes,
            ascii_needle,
            case_sensitive,
            whole_word,
        );
        for (start_off, end_off) in found_ranges {
            if matches.len() >= max_matches {
                *truncated = true;
                return;
            }
            let start_byte = row_start + source_byte_in_row(spans, start_off);
            let end_byte = row_start + source_byte_in_row(spans, end_off);
            let (context_before, match_text, context_after) =
                build_snippet(text, start_off, end_off);
            let line_number = line_idx + 1;
            let idx = matches.len();
            matches.push(TextWindowSearchMatch {
                id: format!("txt-{start_byte}-{end_byte}-{idx}"),
                anchor: AnchorLocation::Txt {
                    start_byte_offset: start_byte,
                    end_byte_offset: end_byte,
                    line_index: line_idx,
                },
                row_index: row_idx,
                line_number,
                location_label: format!("Line {line_number}"),
                context_before,
                match_text,
                context_after,
            });
        }
    };

    stream_text_from_offset(
        file,
        session.requested_encoding.as_deref(),
        decoders,
        INDEX_CHUNK_BYTES,
        0,
        0,
        true,
        cancelled,
        |chunk| {
            if truncated {
                return Err(CoreError::StreamCancelled);
            }
            // Fast path: pure ASCII chunk with no spans and a single-row line buffer.
            if !bom_pending
                && chunk.source_spans.is_empty()
                && chunk.text.is_ascii()
                && row_spans.is_empty()
            {
                let bytes = chunk.text.as_bytes();
                let mut pos = 0_usize;
                while pos < bytes.len() {
                    let next_nl = bytes[pos..].iter().position(|&b| b == b'\n');
                    let seg_end = match next_nl {
                        Some(rel) => pos + rel,
                        None => bytes.len(),
                    };
                    let seg_len = seg_end - pos;
                    if row_units + seg_len <= MAX_ROW_UNITS {
                        row_text.push_str(&chunk.text[pos..seg_end]);
                        row_units += seg_len;
                        if next_nl.is_some() {
                            let clean = row_text.strip_suffix('\r').unwrap_or(&row_text);
                            search_row(
                                &mut matches,
                                &mut truncated,
                                row_index,
                                line_index,
                                row_start_byte,
                                clean,
                                &row_spans,
                            );
                            row_text.clear();
                            row_spans.clear();
                            row_index += 1;
                            line_index += 1;
                            row_start_byte = chunk.start_byte_offset + (seg_end as u64) + 1;
                            row_units = 0;
                            if truncated {
                                return Err(CoreError::StreamCancelled);
                            }
                            pos = seg_end + 1;
                        } else {
                            pos = seg_end;
                        }
                    } else {
                        let take = MAX_ROW_UNITS - row_units;
                        row_text.push_str(&chunk.text[pos..pos + take]);
                        search_row(
                            &mut matches,
                            &mut truncated,
                            row_index,
                            line_index,
                            row_start_byte,
                            &row_text,
                            &row_spans,
                        );
                        row_text.clear();
                        row_spans.clear();
                        row_index += 1;
                        row_start_byte = chunk.start_byte_offset + (pos + take) as u64;
                        row_units = 0;
                        if truncated {
                            return Err(CoreError::StreamCancelled);
                        }
                        pos += take;
                    }
                }
                if chunk.is_last && !truncated {
                    let clean = row_text.strip_suffix('\r').unwrap_or(&row_text);
                    search_row(
                        &mut matches,
                        &mut truncated,
                        row_index,
                        line_index,
                        row_start_byte,
                        clean,
                        &row_spans,
                    );
                }
                return Ok(());
            }

            let mut cursor = SpanCursor::new(&chunk);
            if bom_pending {
                bom_pending = false;
                if let Some(span) = cursor.take_zero_len_span_at(0) {
                    row_spans.push(span);
                }
            }
            for (utf8_off, ch) in chunk.text.char_indices() {
                let ch_byte = cursor.source_offset_before(utf8_off);
                if ch == '\n' {
                    let next_byte = cursor.source_offset_after(utf8_off, ch.len_utf8());
                    let clean = row_text.strip_suffix('\r').unwrap_or(&row_text);
                    search_row(
                        &mut matches,
                        &mut truncated,
                        row_index,
                        line_index,
                        row_start_byte,
                        clean,
                        &row_spans,
                    );
                    row_text.clear();
                    row_spans.clear();
                    row_index += 1;
                    line_index += 1;
                    row_start_byte = next_byte;
                    row_units = 0;
                    if truncated {
                        return Err(CoreError::StreamCancelled);
                    }
                    continue;
                }
                let ch_units = ch.len_utf16();
                if row_units + ch_units > MAX_ROW_UNITS {
                    search_row(
                        &mut matches,
                        &mut truncated,
                        row_index,
                        line_index,
                        row_start_byte,
                        &row_text,
                        &row_spans,
                    );
                    row_text.clear();
                    row_spans.clear();
                    row_index += 1;
                    row_start_byte = ch_byte;
                    row_units = 0;
                    if truncated {
                        return Err(CoreError::StreamCancelled);
                    }
                }
                if let Some(span) = cursor.take_span_at(utf8_off) {
                    row_spans.push(SourceSpan {
                        text_offset: row_text.len(),
                        text_len: span.text_len,
                        source_len: span.source_len,
                    });
                }
                row_text.push(ch);
                row_units += ch_units;
            }
            if chunk.is_last && !truncated {
                let clean = row_text.strip_suffix('\r').unwrap_or(&row_text);
                search_row(
                    &mut matches,
                    &mut truncated,
                    row_index,
                    line_index,
                    row_start_byte,
                    clean,
                    &row_spans,
                );
            }
            Ok(())
        },
    )?;

    if cancelled.load(Ordering::Acquire) {
        return Err(CoreError::StreamCancelled);
    }

    Ok(TextWindowSearchResult { matches, truncated })
}

fn find_in_row(
    text: &str,
    needle: &str,
    needle_bytes: &[u8],
    ascii_needle: bool,
    case_sensitive: bool,
    whole_word: bool,
) -> Vec<(usize, usize)> {
    let mut results = Vec::new();
    if text.is_empty() || needle.is_empty() {
        return results;
    }
    if case_sensitive {
        let mut from = 0;
        while let Some(rel) = text[from..].find(needle) {
            let start = from + rel;
            let end = start + needle.len();
            if !whole_word || is_whole_word_match(text, start, end) {
                results.push((start, end));
            }
            from = start + next_char_len(text, start);
        }
        return results;
    }
    if ascii_needle && text.is_ascii() {
        let hay = text.as_bytes();
        let nlen = needle_bytes.len();
        if hay.len() < nlen {
            return results;
        }
        let mut i = 0;
        while i + nlen <= hay.len() {
            if hay[i..i + nlen].eq_ignore_ascii_case(needle_bytes) {
                let end = i + nlen;
                if !whole_word || is_whole_word_match(text, i, end) {
                    results.push((i, end));
                }
                i += 1;
            } else {
                i += 1;
            }
        }
        return results;
    }
    // General Unicode case-insensitive fallback (map lowered byte offsets back via char indices).
    let mut lowered = String::with_capacity(text.len());
    let mut map: Vec<(usize, usize)> = Vec::new();
    for (orig_start, ch) in text.char_indices() {
        let orig_end = orig_start + ch.len_utf8();
        for lc in ch.to_lowercase() {
            let l_start = lowered.len();
            lowered.push(lc);
            for _ in l_start..lowered.len() {
                map.push((orig_start, orig_end));
            }
        }
    }
    let mut from = 0;
    while let Some(rel) = lowered[from..].find(needle) {
        let l_start = from + rel;
        let l_end = l_start + needle.len();
        if let (Some(&(orig_start, _)), Some(&(_, orig_end))) =
            (map.get(l_start), map.get(l_end.saturating_sub(1)))
            && (!whole_word || is_whole_word_match(text, orig_start, orig_end))
        {
            results.push((orig_start, orig_end));
        }
        from = l_start + next_char_len(&lowered, l_start);
    }
    results
}

fn next_char_len(text: &str, idx: usize) -> usize {
    text[idx..].chars().next().map_or(1, char::len_utf8)
}

fn is_whole_word_match(text: &str, start: usize, end: usize) -> bool {
    let before_ok = text[..start]
        .chars()
        .next_back()
        .is_none_or(|ch| !ch.is_alphanumeric());
    let after_ok = text[end..]
        .chars()
        .next()
        .is_none_or(|ch| !ch.is_alphanumeric());
    before_ok && after_ok
}

fn source_byte_in_row(spans: &[SourceSpan], decoded_utf8_offset: usize) -> u64 {
    let mut adj = 0_i64;
    for span in spans {
        if span.text_offset + span.text_len > decoded_utf8_offset {
            break;
        }
        adj += span.source_len as i64 - span.text_len as i64;
    }
    (decoded_utf8_offset as i64 + adj).max(0) as u64
}

fn build_snippet(text: &str, start: usize, end: usize) -> (String, String, String) {
    let before_chars: Vec<char> = text[..start].chars().collect();
    let skip_before = before_chars.len().saturating_sub(SNIPPET_RADIUS_CHARS);
    let raw_before: String = before_chars[skip_before..].iter().collect();
    let trimmed_before = raw_before.trim_start();

    let after_chars: Vec<char> = text[end..].chars().collect();
    let take_after = after_chars.len().min(SNIPPET_RADIUS_CHARS);
    let raw_after: String = after_chars[..take_after].iter().collect();
    let trimmed_after = raw_after.trim_end();

    (
        format!(
            "{}{}",
            if skip_before > 0 { "…" } else { "" },
            trimmed_before
        ),
        text[start..end].to_owned(),
        format!(
            "{}{}",
            trimmed_after,
            if take_after < after_chars.len() {
                "…"
            } else {
                ""
            }
        ),
    )
}

struct SpanCursor<'a> {
    chunk_start_byte: u64,
    spans: &'a [SourceSpan],
    idx: usize,
    applied_adj: i64,
}

impl<'a> SpanCursor<'a> {
    fn new(chunk: &'a TextChunk) -> Self {
        Self {
            chunk_start_byte: chunk.start_byte_offset,
            spans: &chunk.source_spans,
            idx: 0,
            applied_adj: 0,
        }
    }

    fn advance_to(&mut self, utf8_offset: usize) {
        while let Some(span) = self.spans.get(self.idx) {
            if span.text_offset + span.text_len <= utf8_offset {
                self.applied_adj += span.source_len as i64 - span.text_len as i64;
                self.idx += 1;
            } else {
                break;
            }
        }
    }

    fn take_zero_len_span_at(&mut self, utf8_offset: usize) -> Option<SourceSpan> {
        let span = self.spans.get(self.idx).copied()?;
        if span.text_offset == utf8_offset && span.text_len == 0 {
            self.applied_adj += span.source_len as i64;
            self.idx += 1;
            Some(span)
        } else {
            None
        }
    }

    fn take_span_at(&mut self, utf8_offset: usize) -> Option<SourceSpan> {
        self.advance_to(utf8_offset);
        let span = self.spans.get(self.idx).copied()?;
        if span.text_offset == utf8_offset && span.text_len > 0 {
            Some(span)
        } else {
            None
        }
    }

    fn source_offset_before(&mut self, utf8_offset: usize) -> u64 {
        self.advance_to(utf8_offset);
        (self.chunk_start_byte as i64 + utf8_offset as i64 + self.applied_adj) as u64
    }

    fn source_offset_after(&mut self, utf8_offset: usize, ch_len_utf8: usize) -> u64 {
        self.advance_to(utf8_offset + ch_len_utf8);
        (self.chunk_start_byte as i64 + (utf8_offset + ch_len_utf8) as i64 + self.applied_adj)
            as u64
    }
}

/// Lightweight heading scanner for large indexed TXT files.
#[derive(Debug, Default)]
struct HeadingScanner {
    headings: Vec<HeadingCandidate>,
    pending_run: Vec<HeadingCandidate>,
    saw_prose: bool,
    had_blank_since_prose: bool,
    pending_caps: Option<(u64, u64, String)>,
}

#[derive(Debug, Clone)]
struct HeadingCandidate {
    row: u64,
    start_byte: u64,
    label: String,
    level: u8,
    numbered: bool,
    titled: bool,
    joined: bool,
}

impl HeadingScanner {
    fn push(&mut self, row: u64, start_byte: u64, text: &str, whole_line: bool) {
        let trimmed = text.trim();
        if trimmed.is_empty() {
            if let Some((c_row, c_byte, c_label)) = self.pending_caps.take() {
                self.push_candidate(HeadingCandidate {
                    row: c_row,
                    start_byte: c_byte,
                    label: c_label,
                    level: 1,
                    numbered: false,
                    titled: false,
                    joined: false,
                });
            }
            self.had_blank_since_prose = true;
            return;
        }

        if let Some((c_row, c_byte, c_label)) = self.pending_caps.take() {
            if whole_line {
                let _ = (c_row, c_byte, c_label);
            }
            self.saw_prose = true;
            self.had_blank_since_prose = false;
        }

        if !whole_line || trimmed.chars().count() > MAX_HEADING_CHARS {
            self.flush_run();
            self.saw_prose = true;
            self.had_blank_since_prose = false;
            return;
        }

        if let Some((level, label, numbered)) = match_heading_line(trimmed) {
            self.push_candidate(HeadingCandidate {
                row,
                start_byte,
                label,
                level,
                numbered,
                titled: false,
                joined: false,
            });
            return;
        }

        if let Some(last) = self.pending_run.last_mut()
            && last.numbered
            && !last.titled
            && is_all_caps_title(trimmed)
        {
            let tidy = collapse_spaces(trimmed);
            last.label = format!("{} — {}", last.label, tidy);
            last.titled = true;
            self.saw_prose = false;
            return;
        }

        if self.had_blank_since_prose && is_all_caps_title(trimmed) {
            self.pending_caps = Some((row, start_byte, collapse_spaces(trimmed)));
            self.had_blank_since_prose = false;
            return;
        }

        self.flush_run();
        self.saw_prose = true;
        self.had_blank_since_prose = false;
    }

    fn push_candidate(&mut self, mut candidate: HeadingCandidate) {
        if self.headings.len() + self.pending_run.len() >= MAX_HEADINGS {
            return;
        }
        if let Some(prev) = self.pending_run.last()
            && !self.saw_prose
        {
            candidate.joined = true;
            let _ = prev;
        }
        self.pending_run.push(candidate);
        self.saw_prose = false;
        self.had_blank_since_prose = false;
    }

    fn flush_run(&mut self) {
        if self.pending_run.is_empty() {
            return;
        }
        // A block of >= 3 consecutive non-joined headings with no prose is likely a TOC.
        if self.pending_run.len() >= 3 && self.pending_run.iter().skip(1).all(|h| !h.joined) {
            self.pending_run.clear();
            return;
        }
        for item in self.pending_run.drain(..) {
            if self.headings.len() < MAX_HEADINGS {
                self.headings.push(item);
            }
        }
    }

    fn finish(&mut self) {
        if let Some((c_row, c_byte, c_label)) = self.pending_caps.take() {
            self.push_candidate(HeadingCandidate {
                row: c_row,
                start_byte: c_byte,
                label: c_label,
                level: 1,
                numbered: false,
                titled: false,
                joined: false,
            });
        }
        self.flush_run();
    }

    fn into_headings(self) -> Vec<TextWindowHeading> {
        self.headings
            .into_iter()
            .map(|h| TextWindowHeading {
                row: h.row,
                start_byte: h.start_byte,
                label: h.label,
                level: h.level,
                joined: h.joined,
            })
            .collect()
    }
}

fn collapse_spaces(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn is_all_caps_title(line: &str) -> bool {
    let char_count = line.chars().count();
    if char_count == 0 || char_count > MAX_CAPS_HEADING_CHARS {
        return false;
    }
    if line.ends_with([',', ';', '!', '?', '…', '，', '；', '！', '？', '。', '、']) {
        return false;
    }
    let mut has_upper = false;
    for ch in line.chars() {
        if ch.is_lowercase() {
            return false;
        }
        if ch.is_uppercase() {
            has_upper = true;
        }
    }
    has_upper
}

fn match_heading_line(line: &str) -> Option<(u8, String, bool)> {
    if line.ends_with([',', ';', '，', '；', '。']) {
        return None;
    }
    // Chinese numbered: 第...章/回/节/節/卷/部/篇/集
    if let Some(rest) = line.strip_prefix('第') {
        let rest_trimmed = rest.trim_start();
        let mut idx = 0;
        let mut saw_num = false;
        for (off, ch) in rest_trimmed.char_indices() {
            if is_chinese_or_digit(ch) {
                saw_num = true;
                idx = off + ch.len_utf8();
            } else {
                break;
            }
        }
        if saw_num {
            let after_num = rest_trimmed[idx..].trim_start();
            if let Some(marker) = after_num.chars().next()
                && matches!(
                    marker,
                    '章' | '回' | '节' | '節' | '卷' | '部' | '篇' | '集'
                )
            {
                let level = if matches!(marker, '卷' | '部' | '篇' | '集') {
                    0
                } else {
                    1
                };
                return Some((level, collapse_spaces(line), true));
            }
        }
    }

    // Chinese named headings
    const CH_NAMED: &[&str] = &[
        "序章", "序言", "序", "楔子", "引子", "引言", "前言", "尾声", "尾聲", "后记", "後記",
        "番外",
    ];
    for prefix in CH_NAMED {
        if let Some(tail) = line.strip_prefix(prefix) {
            let t = tail.trim_start();
            if t.is_empty()
                || t.starts_with([':', '：', '、', '·', '—', '-', '－'])
                || tail.starts_with(char::is_whitespace)
            {
                return Some((1, collapse_spaces(line), false));
            }
        }
    }

    // English numbered: Part / Book / Volume / Vol. / Chapter / Chap.
    let lower = line.to_ascii_lowercase();
    let (level, after_kind) = if let Some(rest) = strip_word_prefix(&lower, "part")
        .or_else(|| strip_word_prefix(&lower, "book"))
        .or_else(|| strip_word_prefix(&lower, "volume"))
        .or_else(|| strip_word_prefix(&lower, "vol."))
    {
        (0_u8, rest)
    } else if let Some(rest) =
        strip_word_prefix(&lower, "chapter").or_else(|| strip_word_prefix(&lower, "chap."))
    {
        (1_u8, rest)
    } else {
        let named = [
            "prologue",
            "epilogue",
            "preface",
            "foreword",
            "introduction",
            "afterword",
            "interlude",
            "appendix",
        ];
        for word in named {
            if let Some(rest) = lower.strip_prefix(word)
                && (rest.is_empty()
                    || rest.starts_with([':', '.', '-', '–', '—'])
                    || (word == "appendix" && rest.starts_with(char::is_whitespace)))
            {
                return Some((1, collapse_spaces(line), false));
            }
        }
        return None;
    };

    let after_num_ws = after_kind.trim_start();
    let num_token = after_num_ws.split_whitespace().next()?;
    if num_token.is_empty() {
        return None;
    }
    let clean_num = num_token.trim_end_matches(['.', ':', '-', '–', '—', ')']);
    if is_heading_numeral(clean_num) {
        return Some((level, collapse_spaces(line), true));
    }
    None
}

fn strip_word_prefix<'a>(text: &'a str, word: &str) -> Option<&'a str> {
    let rest = text.strip_prefix(word)?;
    if rest.starts_with(char::is_whitespace) {
        Some(rest)
    } else {
        None
    }
}

fn is_heading_numeral(token: &str) -> bool {
    if token.is_empty() {
        return false;
    }
    if token.chars().all(|c| c.is_ascii_digit()) && token.len() <= 4 {
        return true;
    }
    if token
        .chars()
        .all(|c| matches!(c, 'i' | 'v' | 'x' | 'l' | 'c' | 'd' | 'm'))
    {
        return true;
    }
    matches!(
        token,
        "one"
            | "two"
            | "three"
            | "four"
            | "five"
            | "six"
            | "seven"
            | "eight"
            | "nine"
            | "ten"
            | "eleven"
            | "twelve"
            | "thirteen"
            | "fourteen"
            | "fifteen"
            | "sixteen"
            | "seventeen"
            | "eighteen"
            | "nineteen"
            | "twenty"
            | "thirty"
            | "forty"
            | "fifty"
            | "first"
            | "second"
            | "third"
            | "fourth"
            | "fifth"
            | "last"
            | "final"
    )
}

fn is_chinese_or_digit(ch: char) -> bool {
    ch.is_ascii_digit()
        || ('０'..='９').contains(&ch)
        || matches!(
            ch,
            '零' | '〇'
                | '一'
                | '二'
                | '两'
                | '三'
                | '四'
                | '五'
                | '六'
                | '七'
                | '八'
                | '九'
                | '十'
                | '百'
                | '千'
                | '万'
                | '壹'
                | '贰'
                | '叁'
                | '肆'
                | '伍'
                | '陆'
                | '柒'
                | '捌'
                | '玖'
                | '拾'
                | '佰'
                | '仟'
        )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn small_file_returns_none_and_large_file_indexes_checkpoints_and_headings() {
        let dir = tempfile::tempdir().unwrap();
        let small = dir.path().join("small.txt");
        std::fs::write(&small, "hello\nworld\n").unwrap();
        let registry = TextWindowSessionRegistry::new();
        let decoders = DecoderRegistry::default();
        let never = AtomicBool::new(false);

        assert!(
            registry
                .open_session(&small, None, &decoders, 1024, &never)
                .unwrap()
                .is_none()
        );

        let mut body = String::from("\u{FEFF}Chapter 1: Opening\n");
        for i in 1..=2500 {
            body.push_str(&format!("Line {i}: sample prose content\n"));
        }
        body.push_str("Chapter 2: Climax\nfinal line with needle-marker\n");
        let large = dir.path().join("large.txt");
        std::fs::write(&large, body.as_bytes()).unwrap();

        let info = registry
            .open_session(&large, None, &decoders, 100, &never)
            .unwrap()
            .expect("above threshold opens session");
        assert_eq!(info.encoding, "utf-8");
        assert_eq!(info.total_bytes, body.len() as u64);
        assert_eq!(info.total_rows, 2504);
        assert_eq!(info.headings.len(), 2);
        assert_eq!(info.headings[0].label, "Chapter 1: Opening");
        assert_eq!(info.headings[1].label, "Chapter 2: Climax");

        // Row 0 keeps BOM as a zero-length SourceSpan at offset 0.
        let head = registry
            .read_window(&info.session_id, &decoders, 0, 3)
            .unwrap();
        assert_eq!(head.rows.len(), 3);
        assert_eq!(head.rows[0].text, "Chapter 1: Opening");
        assert_eq!(head.rows[0].start_byte_offset, 0);
        assert_eq!(
            head.rows[0].source_spans,
            vec![SourceSpan {
                text_offset: 0,
                text_len: 0,
                source_len: 3
            }]
        );

        // Window past checkpoint boundary (> 1024).
        let mid = registry
            .read_window(&info.session_id, &decoders, 1500, 5)
            .unwrap();
        assert_eq!(mid.rows.len(), 5);
        assert_eq!(mid.rows[0].row_index, 1500);
        assert_eq!(mid.rows[0].text, "Line 1500: sample prose content");

        // Resolve offset back to exact row.
        let resolved = registry
            .resolve_offset(
                &info.session_id,
                &decoders,
                mid.rows[2].start_byte_offset + 5,
            )
            .unwrap();
        assert_eq!(resolved.row_index, 1502);

        // Search across the indexed file.
        let search = registry
            .search(
                &info.session_id,
                &decoders,
                "NEEDLE-MARKER",
                TextWindowSearchOptions {
                    case_sensitive: false,
                    whole_word: true,
                    max_matches: 10,
                },
                &never,
            )
            .unwrap();
        assert!(!search.truncated);
        assert_eq!(search.matches.len(), 1);
        assert_eq!(search.matches[0].row_index, 2502);
        assert_eq!(search.matches[0].match_text, "needle-marker");

        assert!(registry.close_session(&info.session_id));
        assert_eq!(registry.active_count(), 0);
    }

    #[test]
    fn preserves_invalid_utf8_spans_and_long_line_splitting_across_checkpoints() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("tricky.txt");
        let mut bytes = Vec::new();
        bytes.extend_from_slice(&vec![b'a'; 5000]); // Splits into 4096 + 904
        bytes.push(b'\n');
        for _ in 0..1030 {
            bytes.extend_from_slice(b"ok \xFF end\n");
        }
        std::fs::write(&path, &bytes).unwrap();

        let registry = TextWindowSessionRegistry::new();
        let decoders = DecoderRegistry::default();
        let never = AtomicBool::new(false);
        let info = registry
            .open_session(&path, None, &decoders, 10, &never)
            .unwrap()
            .unwrap();

        assert!(info.had_replacements);
        assert_eq!(info.total_rows, 2 + 1031);

        let first_two = registry
            .read_window(&info.session_id, &decoders, 0, 2)
            .unwrap();
        assert_eq!(first_two.rows[0].text.len(), 4096);
        assert_eq!(first_two.rows[0].line_index, 0);
        assert_eq!(first_two.rows[1].text.len(), 904);
        assert_eq!(first_two.rows[1].line_index, 0);

        let past_cp = registry
            .read_window(&info.session_id, &decoders, 1025, 2)
            .unwrap();
        assert_eq!(past_cp.rows[0].text, "ok \u{FFFD} end");
        assert!(past_cp.rows[0].had_replacements);
        assert_eq!(
            past_cp.rows[0].source_spans,
            vec![SourceSpan {
                text_offset: 3,
                text_len: 3,
                source_len: 1
            }]
        );
    }
}
